// Bevels: chamfer and fillet, and the check that a bevel didn't break the
// body it was made on (the full round, occ_round.cc, uses it too).  Split out of occ_modify.cc, which
// keeps the other ops that change an existing body.
#include "occ_core.h"
#include <ShapeFix_Shape.hxx>
#include <ShapeBuild_ReShape.hxx>
#include <ShapeUpgrade_ShapeDivideAngle.hxx>
#include <BRepTools_History.hxx>

namespace occ {

// A chamfer or fillet bigger than the material it runs into -- two bevels
// meeting across a tooth tip narrower than twice the distance, say -- can come
// back from MakeChamfer / MakeFillet as IsDone() with a solid whose faces
// overlap and whose surface isn't closed.  Tessellated, that shows as
// triangles spanning the air between features.  Treat it as the failure it is,
// so the next attempt runs and, failing all, the user gets the "try a smaller
// distance" error instead of a broken solid.
//
// InvalidBevel (occ_core.h) is its own type so the retries below are
// skipped: they exist for sliver faces and hairline seams that make OCC
// refuse, and cannot shrink a distance that is simply too big -- on a
// many-edged rim each retry is another full bevel, and the refusal took 48 s
// with them.

// Did the bevel break the body?  Judged against the user's body as it was,
// not against an ideal: an imported mesh can arrive already failing BRepCheck
// or with a sliver gap in its surface (MultiSystem2's base has 3 open edges,
// from degenerate triangles a Split left in its mesh), and holding the result
// to a standard its source never met refused EVERY chamfer on it, at any size.
// Nor against the merged copy a retry bevels: merging can itself open the
// mesh (3 open edges to 7 on that base).  A bevel that makes the body worse --
// the broken bevels this check exists for open hundreds of edges -- is still
// refused.
static bool BevelBrokeBody(const TopoDS_Shape& result,
                           const TopoDS_Shape& source) {
  const bool valid = BRepCheck_Analyzer(result).IsValid();
  const long open = OpenEdgeCount(result, 0.01);
  if (valid && open == 0) return false;
  if (open < 0) return true;
  if (!valid && BRepCheck_Analyzer(source).IsValid()) return true;
  const long sourceOpen = OpenEdgeCount(source, 0.01);
  return sourceOpen < 0 || open > sourceOpen;
}
// OCC's fillet can come back closed and geometrically sound yet failing
// BRepCheck, its new faces flagged unorientable: the last vertical corner of
// "Base" in the Pi 3 case, at every radius, while a fillet on any other corner
// passed and a chamfer on that one did too.  ShapeFix_Shape repairs the flags
// (36 faces in, 37 out, valid and closed).  Only such a result is repaired:
// already closed, valid after the repair, and the same volume -- the broken
// bevels this check exists for open hundreds of mesh edges and stay refused.
static TopoDS_Shape RepairedBevel(const TopoDS_Shape& result,
                                  const TopoDS_Shape& source) {
  if (OpenEdgeCount(result, 0.01) != 0) return TopoDS_Shape();
  ShapeFix_Shape fix(result);
  fix.Perform();
  const TopoDS_Shape fixed = fix.Shape();
  if (fixed.IsNull() || BevelBrokeBody(fixed, source)) return TopoDS_Shape();
  GProp_GProps was, now;
  BRepGProp::VolumeProperties(result, was);
  BRepGProp::VolumeProperties(fixed, now);
  const double v = std::abs(was.Mass());
  if (!(v > 0) || std::abs(now.Mass() - was.Mass()) > 1e-6 * v)
    return TopoDS_Shape();
  return fixed;
}

// `repair` only where the caller uses the shape returned: the chamfer carries
// face names through its builder's history, which a repaired copy loses.
TopoDS_Shape RequireValidBevel(const TopoDS_Shape& result, const char* what,
                               const TopoDS_Shape& source, bool repair) {
  if (BevelBrokeBody(result, source))
  {
    const TopoDS_Shape repaired =
        repair ? RepairedBevel(result, source) : TopoDS_Shape();
    if (!repaired.IsNull()) return repaired;
    const std::string size =
        std::string(what) == "fillet" ? "radius" : "distance";
    throw InvalidBevel("The " + std::string(what) + " doesn't fit here — try "
                       "a smaller " + size + ".");
  }
  return result;
}

// A retry bevels a changed copy of the body (unified, or its faces split),
// where a picked edge can fail to carry across or to re-match: split, an arc
// no longer passes through both of its stored points.  Bevelling what is left would quietly drop it -- the Fusion medal's
// bottom rim came out sharp that way, 6.1 mm3 too heavy, with no error -- so a
// retry has to take at least the length of edge the first try picked.
// `first` < 0 records the first try's length.
static void RequireAllPicked(const std::vector<SelectedEdge>& selected,
                             double& first) {
  double length = 0;
  for (const auto& se : selected) {
    GProp_GProps g;
    BRepGProp::LinearProperties(se.edge, g);
    length += g.Mass();
  }
  if (first < 0)
    first = length;
  else if (length < first * (1 - 1e-6))
    throw std::runtime_error("a retry lost some of the picked edges");
}

// ════════════════════════════════════════════════════════════════════════
// Exported functions — chamfer / fillet
// ════════════════════════════════════════════════════════════════════════

// chamferShape(id, subGeo, amount, angleRad) → newShapeId
// subGeo: { edges?: [{ax,ay,az,bx,by,bz}], faces?: [{nx,ny,nz,cx?,cy?,cz?}] }
// Mirrors chamferShapeBy() from operations.js exactly.
Val ChamferShape(Js& js) {
  int id          = js.int32(js[0]);
  Val sg = js[1];
  double amount   = js.num(js[2], 0.05);
  bool useAngle   = !js.isNull(js[3]) && !js.isUndefined(js[3]) &&
                    js.isNumber(js[3]) && std::isfinite(js.num(js[3]));
  double angleRad = useAngle ? js.num(js[3]) : 0.0;

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  if (spec.edges.empty() && spec.faces.empty()) {
    // Nothing to do — return the same shape
    return js.makeNumber(StoreShape(shape));
  }

  // Build the chamfer on a given shape.  A null return means no edges
  // matched (sentinel); a throw means a genuine computation failure.
  std::map<std::string, TopoDS_Shape> resultFaces;
  double firstLength = -1;
  auto attempt = [&](const TopoDS_Shape& s) -> TopoDS_Shape {
    BRepFilletAPI_MakeChamfer mk(s);
    auto selected = SelectSubGeoEdges(s, spec, &rec.faces, &rec.edges);
    if (selected.empty()) return TopoDS_Shape();
    RequireAllPicked(selected, firstLength);
    for (const auto& se : selected) {
      if (useAngle && !se.refFace.IsNull())
        mk.AddDA(amount, angleRad, se.edge, se.refFace);
      else
        mk.Add(amount, se.edge);
    }
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "chamfer computation failed (geometry rejected the operation)");
    RequireValidBevel(mk.Shape(), "chamfer", shape);
    // Carry names forward from the original faces — only valid on the primary
    // attempt (chamfering `shape` itself).  A unified-copy retry loses subshape
    // identity, so names don't propagate there and the result falls back to
    // coordinate selection.
    resultFaces = s.IsSame(shape)
                      ? PropagateFaceNames(mk, mk.Shape(), rec.faces)
                      : std::map<std::string, TopoDS_Shape>{};
    return mk.Shape();
  };

  // Fallback: chamfer the boundary of the FACE the selected edges bound.
  // A rim whose individual edges OCC rejects (a thin ring at coarse preview
  // tessellation) usually succeeds as the face's rim — and yields a clean
  // solid, so a downstream emboss builds fast instead of on a slow mesh-sew.
  // ONLY the wire(s) the selection actually lies on: a holed face (a ring's
  // top cap) has separate inner and outer boundary wires, and feeding ALL the
  // face's edges bevelled the never-selected inner rim too (the "high-res
  // chamfers both rings" bug).
  auto attemptFaceRim = [&](const TopoDS_Shape& s) -> TopoDS_Shape {
    auto selected = SelectSubGeoEdges(s, spec, &rec.faces, &rec.edges);
    if (selected.empty()) return TopoDS_Shape();
    RequireAllPicked(selected, firstLength);
    TopoDS_Face face = MostCommonAdjacentFace(s, selected);
    if (face.IsNull()) return TopoDS_Shape();
    BRepFilletAPI_MakeChamfer mk(s);
    int n = 0;
    TopTools_IndexedMapOfShape added;
    for (TopExp_Explorer w(face, TopAbs_WIRE); w.More(); w.Next()) {
      bool wireSelected = false;
      for (TopExp_Explorer e(w.Current(), TopAbs_EDGE);
           e.More() && !wireSelected; e.Next())
        for (const auto& se : selected)
          if (e.Current().IsSame(se.edge)) {
            wireSelected = true;
            break;
          }
      if (!wireSelected) continue;
      for (TopExp_Explorer e(w.Current(), TopAbs_EDGE); e.More(); e.Next()) {
        if (added.Contains(e.Current())) continue; // seam edges appear twice
        added.Add(e.Current());
        mk.Add(amount, TopoDS::Edge(e.Current()));
        ++n;
      }
    }
    if (n == 0) return TopoDS_Shape();
    mk.Build(CancelRange());
    if (!mk.IsDone()) return TopoDS_Shape();
    // An invalid rim bevel is no better a fallback than none.
    if (BevelBrokeBody(mk.Shape(), shape)) return TopoDS_Shape();
    resultFaces = s.IsSame(shape)
                      ? PropagateFaceNames(mk, mk.Shape(), rec.faces)
                      : std::map<std::string, TopoDS_Shape>{};
    return mk.Shape();
  };

  try {
    TopoDS_Shape result;
    try {
      result = attempt(shape);
    } catch (const InvalidBevel&) {
      throw;
    } catch (const std::exception&) {
      // Retry on a same-domain-unified copy.  Booleans / shell / timeline
      // regeneration can leave sliver coplanar faces and hairline seams that
      // MakeChamfer rejects even when the distance is small — the very
      // artefacts the union path unifies away up front.  Merging them into
      // clean single faces lets the chamfer run; if it still fails it's a
      // real limit and the outer catch reports it.
      TopoDS_Shape unified = shape;
      try {
        unified = UnifyWithinATurn(shape).shape;
      } catch (...) { /* keep the original if unify throws */ }
      try {
        result = attempt(unified);
      } catch (const InvalidBevel&) {
        throw;
      } catch (const std::exception&) {
        // Last resort: the face-rim fallback (see above).  Null → the outer
        // catch reports the original rejection.
        result = attemptFaceRim(shape);
        if (result.IsNull()) result = attemptFaceRim(unified);
        if (result.IsNull())
          throw std::runtime_error(
              "chamfer computation failed (geometry rejected the operation)");
      }
    }
    // 0 = sentinel "no edges matched" — the bridge throws a descriptive error.
    if (result.IsNull()) return js.makeNumber(0);
    return js.makeNumber(StoreNamedSolid(result, resultFaces));
  } catch (const InvalidBevel& e) {
    // The cause is known and already says what to do -- no wrapper.
    throw std::runtime_error(e.what());
  } catch (const std::exception& e) {
    // Two common causes, and the distance being small rules out neither:
    //  - the distance exceeds the material the chamfer runs into (e.g. wider
    //    than a hollow body's wall), or
    //  - the selected edges meet in a way OCC can't bevel together (adjacent
    //    edges around a tight ring, a seam, or a near-tangent join).
    // The user sees one short line under the dialog; OCC's own reason goes
    // to the log for whoever debugs it.
    fprintf(stderr, "[occ] chamfer failed: %s\n", e.what());
    throw std::runtime_error(
        "Chamfer failed — try a smaller distance, fewer edges, or the whole "
        "face.");
  }
}

// filletShape(id, subGeo, radius) → newShapeId
// Mirrors filletShapeBy() from operations.js.
Val FilletShape(Js& js) {
  int id        = js.int32(js[0]);
  Val sg = js[1];
  double radius = js.num(js[2], 0.05);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  if (spec.edges.empty() && spec.faces.empty()) {
    return js.makeNumber(StoreShape(shape));
  }

  // The picks are matched once, on the body itself, and carried into each
  // retry's copy by what that copy did to them (OCC's history of the unify,
  // the split's reshape record).  Matched afresh on a copy, they could miss:
  // split, an arc no longer passes through both of its stored points, and the
  // retry filleted the rest without it (RequireAllPicked).
  const auto picked = SelectSubGeoEdges(shape, spec, &rec.faces, &rec.edges);
  if (picked.empty()) return js.makeNumber(0);
  std::vector<TopoDS_Edge> pickedEdges;
  for (const auto& se : picked) pickedEdges.push_back(se.edge);

  double firstLength = -1;
  auto attempt = [&](const TopoDS_Shape& s,
                     const std::vector<TopoDS_Edge>& edges) -> TopoDS_Shape {
    std::vector<SelectedEdge> selected;
    for (const auto& e : edges) selected.push_back({e, TopoDS_Face()});
    RequireAllPicked(selected, firstLength);
    BRepFilletAPI_MakeFillet mk(s, ChFi3d_Rational);
    for (const auto& e : edges) mk.Add(radius, e);
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "fillet computation failed (geometry rejected the operation)");
    return RequireValidBevel(mk.Shape(), "fillet", shape, true);
  };
  // The picks as edges of a changed copy: each one's replacement, or itself
  // when the copy left it alone; an edge that was removed is lost (and
  // RequireAllPicked refuses the retry).
  auto carried = [&](auto replacementsOf) {
    std::vector<TopoDS_Edge> out;
    TopTools_IndexedMapOfShape seen;
    for (const auto& e : pickedEdges)
      for (const TopoDS_Shape& r : replacementsOf(e))
        for (TopExp_Explorer ex(r, TopAbs_EDGE); ex.More(); ex.Next())
          if (seen.Add(ex.Current()) > (int)out.size())
            out.push_back(TopoDS::Edge(ex.Current()));
    return out;
  };

  try {
    TopoDS_Shape result;
    try {
      result = attempt(shape, pickedEdges);
    } catch (const InvalidBevel&) {
      throw;
    } catch (const std::exception&) {
      // Retry on a same-domain-unified copy — see ChamferShape.  Sliver
      // coplanar faces / hairline seams left by booleans, shell or timeline
      // regeneration make MakeFillet reject an otherwise-valid radius.
      try {
        const Unified u = UnifyWithinATurn(shape);
        const Handle(BRepTools_History) h = u.history;
        result = attempt(u.shape, carried([&](const TopoDS_Edge& e) {
          TopTools_ListOfShape r;
          if (h->IsRemoved(e)) return r;
          r = h->Modified(e);
          if (r.IsEmpty()) r.Append(e);
          return r;
        }));
      } catch (const InvalidBevel&) {
        throw;
      } catch (const std::exception&) {
        // Then on a copy whose faces of revolution are cut into quarter
        // turns.  A face that goes more than a full turn round its surface --
        // which UnifyWithinATurn keeps our unions from making, but an
        // imported body can still bring -- makes MakeFillet's walk along its
        // edges fail (StripeStatus WalkingFailure) at any radius; cut up, the
        // walk succeeds (measured on the Fusion medal's rim face, 0 to 7.67
        // rad).  This used to split only CLOSED faces, and was credited with
        // fixing the medal's fillet: that face isn't closed (it's open at the
        // hook), nothing was split that mattered, and the fillet "worked"
        // because the rim edge failed to re-match on the copy and was
        // silently left out.  The picks are carried across now.
        ShapeUpgrade_ShapeDivideAngle divide(M_PI / 2, shape);
        divide.Perform();
        const Handle(ShapeBuild_ReShape) ctx = divide.GetContext();
        result = attempt(divide.Result(), carried([&](const TopoDS_Edge& e) {
          TopTools_ListOfShape r;
          r.Append(ctx->Apply(e));
          return r;
        }));
      }
    }
    if (result.IsNull()) return js.makeNumber(0);
    return js.makeNumber(StoreShape(result));
  } catch (const InvalidBevel& e) {
    throw std::runtime_error(e.what());
  } catch (const std::exception& e) {
    // Same two causes as chamfer (see ChamferShape): too-large radius for the
    // material, or a set of edges OCC can't roll together — a small radius
    // rules out neither.
    fprintf(stderr, "[occ] fillet failed: %s\n", e.what());
    throw std::runtime_error(
        "Fillet failed — try a smaller radius, fewer edges, or the whole "
        "face.");
  }
}

}  // namespace occ
