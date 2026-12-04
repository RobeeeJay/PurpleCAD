// Bevels: chamfer, fillet and the full round, and the check that a bevel
// didn't break the body it was made on.  Split out of occ_modify.cc, which
// keeps the other ops that change an existing body.
#include "occ_core.h"
#include <ShapeUpgrade_ShapeDivideClosed.hxx>
#include <ShapeFix_Shape.hxx>
#include <ShapeAnalysis_FreeBounds.hxx>
#include <TopTools_HSequenceOfShape.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <BRepOffsetAPI_MakeOffset.hxx>

namespace occ {

// A chamfer or fillet bigger than the material it runs into -- two bevels
// meeting across a tooth tip narrower than twice the distance, say -- can come
// back from MakeChamfer / MakeFillet as IsDone() with a solid whose faces
// overlap and whose surface isn't closed.  Tessellated, that shows as
// triangles spanning the air between features.  Treat it as the failure it is,
// so the next attempt runs and, failing all, the user gets the "try a smaller
// distance" error instead of a broken solid.
//
// Its own type so the retries below are skipped: they exist for sliver faces
// and hairline seams that make OCC refuse, and cannot shrink a distance that
// is simply too big -- on a many-edged rim each retry is another full bevel,
// and the refusal took 48 s with them.
struct InvalidBevel : std::runtime_error {
  using std::runtime_error::runtime_error;
};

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
static TopoDS_Shape RequireValidBevel(const TopoDS_Shape& result,
                                      const char* what,
                                      const TopoDS_Shape& source,
                                      bool repair = false) {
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
  auto attempt = [&](const TopoDS_Shape& s) -> TopoDS_Shape {
    BRepFilletAPI_MakeChamfer mk(s);
    auto selected = SelectSubGeoEdges(s, spec, &rec.faces, &rec.edges);
    if (selected.empty()) return TopoDS_Shape();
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
        ShapeUpgrade_UnifySameDomain u(shape, Standard_True, Standard_True,
                                       Standard_True);
        u.Build();
        unified = u.Shape();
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

  // Null return = no edges matched (sentinel); throw = computation failure.
  auto attempt = [&](const TopoDS_Shape& s) -> TopoDS_Shape {
    BRepFilletAPI_MakeFillet mk(s, ChFi3d_Rational);
    auto selected = SelectSubGeoEdges(s, spec, &rec.faces, &rec.edges);
    if (selected.empty()) return TopoDS_Shape();
    for (const auto& se : selected) mk.Add(radius, se.edge);
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "fillet computation failed (geometry rejected the operation)");
    return RequireValidBevel(mk.Shape(), "fillet", shape, true);
  };

  try {
    TopoDS_Shape result;
    try {
      result = attempt(shape);
    } catch (const InvalidBevel&) {
      throw;
    } catch (const std::exception&) {
      // Retry on a same-domain-unified copy — see ChamferShape.  Sliver
      // coplanar faces / hairline seams left by booleans, shell or timeline
      // regeneration make MakeFillet reject an otherwise-valid radius.
      TopoDS_Shape unified = shape;
      try {
        ShapeUpgrade_UnifySameDomain u(shape, Standard_True, Standard_True,
                                       Standard_True);
        u.Build();
        unified = u.Shape();
      } catch (...) { /* keep the original if unify throws */ }
      try {
        result = attempt(unified);
      } catch (const InvalidBevel&) {
        throw;
      } catch (const std::exception&) {
        // Then on a copy with its closed faces split in two.  A union that
        // merges two coaxial walls into one periodic face can leave its
        // parameter range wider than a full turn (a medal's rim: 0 to 7.67
        // rad), and MakeFillet's walk along an edge of it failed
        // (StripeStatus WalkingFailure) at any radius.  Split, the medal's
        // fillet builds.  It is NOT a general cure: a hook built to the same
        // pattern failed the same way with and without the split, so the
        // cause is not fully understood.  ShapeFix_Shape and a faces-only
        // unify didn't help either.  RequireValidBevel still judges the
        // result, so the retry can only turn a refusal into a valid body.
        ShapeUpgrade_ShapeDivideClosed divide(shape);
        divide.SetNbSplitPoints(1);
        divide.Perform();
        result = attempt(divide.Result());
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

// fullRoundFaces(id, subGeo, radius) → newShapeId
// A full-round fillet: the selected faces are a strip of constant width (the
// top of a wall), and the strip is replaced by a half-round of radius
// width / 2 that meets both side walls tangentially and leaves no face of the
// strip behind.  MakeFillet can't make it: two fillets of half the width meet
// in the middle, and it has to leave some of every face.
//
// Built by one cut: a box over the strip with the half-round bitten out of
// its underside, swept along the round's axis -- one side rail offset inward
// by r, sunk r under the face.  The offset is exact (lines stay lines, arcs
// arcs), so the round is too, and the sweep keeps a fixed binormal (the face
// normal), so the profile can't twist.
//
// For now the strip must be flat, facing one way, and go all the way round
// (its side rails two closed loops): a wall top seen from above.  A strip
// that bends out of its plane needs the profile turned with the face at
// every point; a plain sweep twisted on the coaster holder's slotted wall
// and the auxiliary-spine sweep failed ("No geometry").
//
// `radius` > 0 must agree with the measured half-width (a Fusion import says
// what it expects); 0 takes the half-width.
Val FullRoundFaces(Js& js) {
  int id = js.int32(js[0]);
  Val sg = js[1];
  double wanted = js.num(js[2], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec = ParseSubGeo(js, sg);
  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  if (faces.empty()) return js.makeNumber(0);

  const FaceNormal n0 = ComputeFaceNormal(faces[0]);
  for (const auto& f : faces) {
    FaceNormal n = ComputeFaceNormal(f);
    if (BRepAdaptor_Surface(f, false).GetType() != GeomAbs_Plane ||
        !n.valid || !n0.valid ||
        std::abs(n.x - n0.x) + std::abs(n.y - n0.y) + std::abs(n.z - n0.z) >
            1e-6)
      throw std::runtime_error(
          "Full round only works on a flat wall top for now: these faces "
          "aren't all flat and facing one way.");
  }
  const gp_Dir up(n0.x, n0.y, n0.z);

  TopTools_IndexedMapOfShape strip;
  for (const auto& f : faces) strip.Add(f);
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);

  // Rails: the strip's edges that border a face outside it.
  Handle(TopTools_HSequenceOfShape) rails = new TopTools_HSequenceOfShape;
  TopTools_IndexedMapOfShape seen;
  for (const auto& f : faces)
    for (TopExp_Explorer ex(f, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge& e = TopoDS::Edge(ex.Current());
      if (BRep_Tool::Degenerated(e) || seen.Contains(e)) continue;
      seen.Add(e);
      for (const auto& af : edgeFaces.FindFromKey(e))
        if (!strip.Contains(af)) {
          rails->Append(e);
          break;
        }
    }
  Handle(TopTools_HSequenceOfShape) wires;
  ShapeAnalysis_FreeBounds::ConnectEdgesToWires(rails, 1e-6, Standard_True,
                                                wires);
  if (wires.IsNull() || wires->Length() != 2 ||
      !BRep_Tool::IsClosed(wires->Value(1)) ||
      !BRep_Tool::IsClosed(wires->Value(2)))
    throw std::runtime_error(
        "Full round needs faces that go all the way round a wall, with one "
        "closed edge loop each side.");
  const TopoDS_Wire railA = TopoDS::Wire(wires->Value(1));
  const TopoDS_Wire railB = TopoDS::Wire(wires->Value(2));

  // The width, measured from points along one rail to the other.
  double sumW = 0, minW = 1e300, maxW = 0;
  int count = 0;
  for (TopExp_Explorer ex(railA, TopAbs_EDGE); ex.More(); ex.Next()) {
    BRepAdaptor_Curve c(TopoDS::Edge(ex.Current()));
    for (int k = 0; k < 12; ++k) {
      gp_Pnt p = c.Value(c.FirstParameter() +
                         (k + 0.5) / 12 * (c.LastParameter() -
                                           c.FirstParameter()));
      BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   railB);
      if (!d.IsDone() || d.NbSolution() < 1) continue;
      double w = d.Value();
      sumW += w;
      minW = std::min(minW, w);
      maxW = std::max(maxW, w);
      ++count;
    }
  }
  if (!count) throw std::runtime_error("Full round couldn't measure these faces.");
  const double r = sumW / count / 2;
  // One width all round, to a hundredth of the radius: a strip that narrows
  // would need a radius that changes along it.
  if ((maxW - minW) / 2 > 0.01 * r) {
    char msg[200];
    snprintf(msg, sizeof msg,
             "Full round needs faces of one width all the way; these run "
             "from %.4g to %.4g mm.",
             minW * 10, maxW * 10);
    throw std::runtime_error(msg);
  }
  if (wanted > 0 && std::abs(wanted - r) > 0.01 * r) {
    char msg[200];
    snprintf(msg, sizeof msg,
             "A full round of these faces has radius %.4g mm (half their "
             "width), not %.4g mm.",
             r * 10, wanted * 10);
    throw std::runtime_error(msg);
  }

  // MakeOffset reads an edge's curve without the edge's placement: on an
  // extrude's top, where the edges are placed by a location, it offset the
  // right circle a whole wall height away.  So offset a copy of rail A whose
  // curves have their placement built in.
  BRepBuilderAPI_MakeWire bareWire;
  for (BRepTools_WireExplorer we(railA); we.More(); we.Next()) {
    double f, l;
    Handle(Geom_Curve) c = BRep_Tool::Curve(we.Current(), f, l);
    TopoDS_Edge e = BRepBuilderAPI_MakeEdge(c, f, l).Edge();
    e.Orientation(we.Current().Orientation());
    bareWire.Add(e);
  }
  if (!bareWire.IsDone())
    throw std::runtime_error("Full round couldn't follow the edge of these faces.");
  const TopoDS_Wire bareRail = bareWire.Wire();

  // The centre line: rail A offset by r towards rail B.  Which sign that is
  // depends on the wire's direction, so take the one r from both rails.
  TopoDS_Wire centre;
  for (double sign : {1.0, -1.0}) {
    try {
      BRepOffsetAPI_MakeOffset off(bareRail, GeomAbs_Arc);
      off.Perform(sign * r);
      if (!off.IsDone()) continue;
      TopExp_Explorer w(off.Shape(), TopAbs_WIRE);
      if (!w.More()) continue;
      TopoDS_Wire cand = TopoDS::Wire(w.Current());
      BRepExtrema_DistShapeShape d(cand, railB);
      if (d.IsDone() && std::abs(d.Value() - r) < 0.01 * r) {
        centre = cand;
        break;
      }
    } catch (const Standard_Failure&) {
    }
  }
  if (centre.IsNull())
    throw std::runtime_error("Full round couldn't find the middle of these faces.");
  gp_Trsf sink;
  sink.SetTranslation(-gp_Vec(up) * r);
  const TopoDS_Wire spine =
      TopoDS::Wire(BRepBuilderAPI_Transform(centre, sink, true).Shape());

  // Two sweeps along the axis, square to it at the spine's start (h up the
  // face normal, b across the strip): a box over the strip down to the axis,
  // cut away, and the half-round, fused back.  One cut by a box with the
  // round bitten out of it was tried first: its round is tangent to both
  // side walls along their whole length, and on a ring OCC's boolean left
  // the inner (concave) wall's corner uncut -- 11.8 mm3 removed of 21.6, no
  // warning, a valid solid.  Split like this, nothing touches tangentially:
  // the half-round's base lies on the cut floor and meets the walls only
  // along their top edges.
  BRepTools_WireExplorer first(spine);
  BRepAdaptor_Curve c0(first.Current());
  const bool rev = first.Current().Orientation() == TopAbs_REVERSED;
  gp_Pnt o;
  gp_Vec t;
  c0.D1(rev ? c0.LastParameter() : c0.FirstParameter(), o, t);
  if (rev) t.Reverse();
  const gp_Dir B(t.Crossed(gp_Vec(up)));
  const double over = 0.25 * r;
  auto at = [&](double h, double b) {
    return gp_Pnt(o.XYZ() + up.XYZ() * h + B.XYZ() * b);
  };
  auto line = [](gp_Pnt a, gp_Pnt b) {
    return BRepBuilderAPI_MakeEdge(a, b).Edge();
  };
  BRepBuilderAPI_MakeWire box;
  box.Add(line(at(0, -r - over), at(0, r + over)));
  box.Add(line(at(0, r + over), at(r + over, r + over)));
  box.Add(line(at(r + over, r + over), at(r + over, -r - over)));
  box.Add(line(at(r + over, -r - over), at(0, -r - over)));
  BRepBuilderAPI_MakeWire half;
  half.Add(BRepBuilderAPI_MakeEdge(
               GC_MakeArcOfCircle(at(0, -r), at(r, 0), at(0, r)).Value())
               .Edge());
  half.Add(line(at(0, r), at(0, -r)));

  auto sweep = [&](const TopoDS_Wire& section) {
    BRepOffsetAPI_MakePipeShell pipe(spine);
    pipe.SetMode(up);
    // The sweep approximates its surfaces; at the default 1e-4 a 9 mm ring
    // came out 0.15% off its exact volume, at 1e-6 to the sixth figure.
    pipe.SetTolerance(1e-6);
    pipe.Add(section, Standard_False, Standard_False);
    pipe.Build(CancelRange());
    if (!pipe.IsDone() || !pipe.MakeSolid())
      throw std::runtime_error("Full round couldn't sweep along these faces.");
    TopoDS_Shape solid = pipe.Shape();
    GProp_GProps g;
    BRepGProp::VolumeProperties(solid, g);
    if (g.Mass() < 0) solid.Reverse();
    return solid;
  };
  auto boolean = [&](BRepAlgoAPI_BooleanOperation& op, const TopoDS_Shape& a,
                     const TopoDS_Shape& b) {
    TopTools_ListOfShape args, tools;
    args.Append(a);
    tools.Append(b);
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(1.0e-5);
    op.Build(CancelRange());
    if (!op.IsDone() || op.Shape().IsNull())
      throw std::runtime_error("Full round failed: the cut was refused.");
    return op.Shape();
  };
  BRepAlgoAPI_Cut cut;
  BRepAlgoAPI_Fuse fuse;
  TopoDS_Shape result =
      boolean(fuse, boolean(cut, shape, sweep(box.Wire())), sweep(half.Wire()));
  try {
    ShapeUpgrade_UnifySameDomain u(result, Standard_True, Standard_True,
                                   Standard_True);
    u.Build();
    result = u.Shape();
  } catch (const Standard_Failure&) {
  }
  try {
    result = RequireValidBevel(result, "fillet", shape, true);
  } catch (const InvalidBevel&) {
    throw std::runtime_error(
        "Full round failed: the rounded body came out broken.");
  }
  return js.makeNumber(StoreShape(result));
}

}  // namespace occ
