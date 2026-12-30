// Bevels: chamfer and fillet.  Whether one broke the body it was made on is
// occ_bevel_check.cc's to say.
#include "occ_core.h"
#include <sstream>
#include <memory>
#include <ShapeBuild_ReShape.hxx>
#include <ShapeUpgrade_ShapeDivideAngle.hxx>
#include <BRepTools_History.hxx>
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <gp_Circ.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Lin.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>

namespace occ {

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

// An edge on the line between two faces of one plane always comes out of
// MakeFillet and MakeChamfer broken, whatever the size (a pocket cut along
// the line where two cuts met); merged into one face, it bevels.  Merging
// is only worth another try when there is something to merge: on a body
// without such faces a too-big bevel would just fail twice.
static int FaceCount(const TopoDS_Shape& s) {
  TopTools_IndexedMapOfShape faces;
  TopExp::MapShapes(s, TopAbs_FACE, faces);
  return faces.Extent();
}

// The most picked edges a refused bevel is built over again for.  Each way past
// a refusal costs about what the bevel did, and nearly always it is refused
// because it is too big: on a cog's rim of 860 edges they made the user wait a
// minute to be told so, where OCC's own refusal took 13 seconds.
static const size_t kMostRebuilt = 100;
// The ways that round some of the edges by themselves took a fillet of a chess
// box's 145 to build, and two minutes to refuse the cog's.
static const size_t kMostInPieces = 300;

// chamferShape(id, subGeo, amount, angleRad, fusionAngle, amount2)
//   → newShapeId
// subGeo: { edges?: [{ax,ay,az,bx,by,bz}], faces?: [{nx,ny,nz,cx?,cy?,cz?}] }
// Mirrors chamferShapeBy() from operations.js exactly.
Val ChamferShape(Js& js) {
  int id          = js.int32(js[0]);
  Val sg = js[1];
  double amount   = js.num(js[2], 0.05);
  bool useAngle   = !js.isNull(js[3]) && !js.isUndefined(js[3]) &&
                    js.isNumber(js[3]) && std::isfinite(js.num(js[3]));
  double angleRad = useAngle ? js.num(js[3]) : 0.0;
  // Fusion's distance-and-angle rule: the chamfer at that angle where it can
  // be built, and where it can't, the two distances d and d tan(angle), the
  // second measured straight from the edge.  Fusion's own results fit it: a
  // Benchy hook's 60 degree chamfer meets its spline side 2.598 mm from the
  // edge, at 53.1 degrees, because no 60 degree chamfer fits there; a blind
  // rail's 75 degree one, which fits, is 75.0 degrees to five digits.
  const bool fusionAngle = useAngle && js.argc() > 4 &&
                           js.isBoolean(js[4]) && js.boolean(js[4]);
  // Two distances: `amount` on the face the pick's direction names, `amount2`
  // on the other.
  const bool twoDistances = js.argc() > 5 && js.isNumber(js[5]) &&
                            std::isfinite(js.num(js[5])) && js.num(js[5]) > 0;
  const double amount2 = twoDistances ? js.num(js[5]) : 0.0;

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  if (spec.edges.empty() && spec.faces.empty()) {
    // Nothing to do — return the same shape
    return js.makeNumber(StoreShape(shape));
  }

  // The picked edges on the body or a merged copy of it, found once for each:
  // on a densely embossed ring that takes five seconds, and a refusal goes
  // through every way there is of making the chamfer.
  std::vector<std::pair<TopoDS_Shape, std::vector<SelectedEdge>>> found;
  auto pickedOn = [&](const TopoDS_Shape& s) {
    for (const auto& f : found)
      if (f.first.IsSame(s)) return f.second;
    found.push_back({s, SelectSubGeoEdges(s, spec, &rec.faces, &rec.edges)});
    return found.back().second;
  };

  auto addTo = [&](BRepFilletAPI_MakeChamfer& mk, const SelectedEdge& se,
                   bool distances, double k) {
    if (twoDistances && se.refFace.IsNull())
      throw std::runtime_error("no face to measure the first distance on");
    if (twoDistances)
      mk.Add(k * amount, k * amount2, se.edge, se.refFace);
    else if (useAngle && !se.refFace.IsNull() && distances)
      mk.Add(k * amount, k * amount * std::tan(angleRad), se.edge,
             se.refFace);
    else if (useAngle && !se.refFace.IsNull())
      mk.AddDA(k * amount, angleRad, se.edge, se.refFace);
    else
      mk.Add(k * amount, se.edge);
  };
  // Build the chamfer on a given shape.  A null return means no edges
  // matched (sentinel); a throw means a genuine computation failure.
  std::map<std::string, TopoDS_Shape> resultFaces;
  double firstLength = -1;
  auto attempt = [&](const TopoDS_Shape& s, bool distances = false,
                     double k = 1) -> TopoDS_Shape {
    AsItWas was(s);
    BRepFilletAPI_MakeChamfer mk(s);
    auto selected = pickedOn(s);
    if (selected.empty()) return TopoDS_Shape();
    RequireAllPicked(selected, firstLength);
    for (const auto& se : selected) addTo(mk, se, distances, k);
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "chamfer computation failed (geometry rejected the operation)");
    const TopoDS_Shape sound =
        was.Made(RequireValidBevel(mk.Shape(), "chamfer", shape, true));
    // One that had to be repaired is another shape than the builder's, whose
    // history the face names come from.
    if (!sound.IsSame(mk.Shape())) {
      resultFaces.clear();
      return sound;
    }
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
    // It bevels the rim equally, so for an angle or two distances it would
    // hand back another chamfer than the one asked for.
    if (useAngle || twoDistances) return TopoDS_Shape();
    auto selected = pickedOn(s);
    if (selected.empty()) return TopoDS_Shape();
    RequireAllPicked(selected, firstLength);
    TopoDS_Face face = MostCommonAdjacentFace(s, selected);
    if (face.IsNull()) return TopoDS_Shape();
    AsItWas was(s);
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
    return was.Made(mk.Shape());
  };
  // The other leg: the second distance, or what the angle makes it at a
  // square corner.
  const double other =
      twoDistances ? amount2 : useAngle ? amount * std::tan(angleRad) : 0;
  auto plain = [&](const TopoDS_Shape& s,
                   const std::vector<SelectedEdge>& edges) {
    BRepFilletAPI_MakeChamfer mk(s);
    for (const auto& se : edges) addTo(mk, se, false, 1);
    mk.Build(CancelRange());
    return mk.IsDone() ? mk.Shape() : TopoDS_Shape();
  };
  // The ways of making it, for picks that hang together: MakeChamfer's own,
  // then those past its refusal.
  const std::vector<BevelWay> ways = {
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        const TopoDS_Shape made = plain(s, es);
        return made.IsNull() ? made
                             : RequireValidBevel(made, "chamfer", s, true);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return BevelThroughFace(s, es, amount, false, useAngle ? angleRad : 0,
                                amount2);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return BevelOnBlock(
            s, es, std::max(amount, other), "chamfer",
            [&](const TopoDS_Shape& block,
                const std::vector<SelectedEdge>& on) {
              // First: past such a corner MakeChamfer hands back a broken
              // solid as done.
              const TopoDS_Shape made = ChamferPastCorners(
                  block, on, amount, other > 0 ? other : amount);
              return made.IsNull() ? plain(block, on) : made;
            });
      }};
  auto unnamed = [&](const TopoDS_Shape& s) {
    return s.IsNull()
               ? 0
               : StoreNamedSolid(s, std::map<std::string, TopoDS_Shape>{});
  };
  auto onBlock = [&] {
    return unnamed(FirstBevel({ways[2]}, shape, pickedOn(shape)));
  };
  // Not on a block: cutting one's piece from a body already bevelled took OCC
  // over four minutes on a stand's splines, and `apart` cuts them from the
  // body as it was.
  auto inTurn = [&] {
    return unnamed(BevelInTurn(shape, pickedOn(shape), std::max(amount, other),
                               {ways[0], ways[1]}));
  };
  auto apart = [&] {
    const auto picked = pickedOn(shape);
    const double size = std::max(amount, other);
    return unnamed(BevelApart(shape, picked, size, "chamfer", ways));
  };
  auto toFaceEnd = [&] {
    const TopoDS_Shape s = BevelToFaceEnd(
        shape, std::max(amount, other), "chamfer",
        [&](double k) {
          try {
            return attempt(shape, false, k);
          } catch (const InvalidBevel&) {
            throw;
          } catch (const std::exception&) {
            return attempt(UnifyWithinATurn(shape).shape, false, k);
          }
        });
    return s.IsNull()
               ? 0
               : StoreNamedSolid(s, std::map<std::string, TopoDS_Shape>{});
  };
  // The ways past a refusal, for all the picks together.
  auto past = [&] {
    if (pickedOn(shape).size() > kMostRebuilt) return 0;
    if (const int made = onBlock()) return made;
    if (const int made = inTurn()) return made;
    if (const int made = toFaceEnd()) return made;
    if (const int made = apart()) return made;
    try {
      return unnamed(BevelPastHollows(shape, pickedOn(shape),
                                      std::max(amount, other), "chamfer", ways));
    } catch (const std::exception&) {
      return 0;
    }
  };

  // MakeChamfer doesn't refuse a hole or a post within reach: it hands back a
  // sound solid with the chamfer up to a third off.  So those come first.
  {
    TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
    TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
    const auto rim = WithSmoothNeighbours(pickedOn(shape), edgeFaces);
    const double reach = std::max(amount, other);
    if (!rim.empty() && rim.size() <= kMostRebuilt &&
        InTheWayOf(shape, rim, reach)) {
      const TopoDS_Shape s = FirstBevel(
          {[&](const TopoDS_Shape& on, const std::vector<SelectedEdge>& es) {
             return BevelPastHollows(on, es, reach, "chamfer", ways, true);
           },
           ways[2]},
          shape, rim);
      if (!s.IsNull()) return js.makeNumber(unnamed(s));
    }
  }

  try {
    TopoDS_Shape result;
    try {
      result = attempt(shape);
    } catch (const InvalidBevel&) {
      const TopoDS_Shape merged = UnifyWithinATurn(shape).shape;
      if (FaceCount(merged) >= FaceCount(shape)) throw;
      result = attempt(merged);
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
    if (const int made = past()) return js.makeNumber(made);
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
    TopoDS_Shape through;
    try {
      through = BevelThroughFace(shape, pickedOn(shape), amount, false,
                                 useAngle ? angleRad : 0, amount2);
    } catch (const std::exception&) { /* report the original refusal */ }
    if (!through.IsNull())
      return js.makeNumber(
          StoreNamedSolid(through, std::map<std::string, TopoDS_Shape>{}));
    if (const int made = past()) return js.makeNumber(made);
    if (fusionAngle) {
      try {
        TopoDS_Shape result = attempt(shape, true);
        if (!result.IsNull())
          return js.makeNumber(StoreNamedSolid(result, resultFaces));
      } catch (const std::exception& e2) {
        fprintf(stderr, "[occ] chamfer by two distances failed: %s\n",
                e2.what());
      }
    }
    throw std::runtime_error(
        "Chamfer failed — try a smaller distance, fewer edges, or the whole "
        "face.");
  }
}

// Whether every face beside the picks is flat or one of the round kinds.
static bool BetweenPlainFaces(const TopoDS_Shape& s,
                              const std::vector<SelectedEdge>& picked) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(s, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& se : picked)
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
      if (BRepAdaptor_Surface(TopoDS::Face(f)).GetType() > GeomAbs_Torus)
        return false;
  return true;
}

static int FilletPicked(const TopoDS_Shape& shape,
                        std::vector<SelectedEdge> picked, double radius,
                        const std::vector<TopoDS_Edge>& smaller = {},
                        bool inParts = true, int deep = 0,
                        bool inTheWay = false) {
  // Some of the ways round a few of the picks, or the same picks on a body
  // with something taken off it, by calling this again.  One that takes off
  // nothing that matters would go on for ever; none that worked went deeper.
  if (deep > 3) return 0;
  // Before MakeFillet, which always gives the wall set back a round of its own.
  {
    const auto pastSteps = [&](const TopoDS_Shape& s,
                               const std::vector<SelectedEdge>& all) {
      return FilletPastSteps(s, all, radius, smaller,
                             [&](const TopoDS_Shape& on,
                                 const std::vector<SelectedEdge>& es) {
                               const int made =
                                   FilletPicked(on, es, radius, {}, inParts, deep + 1);
                               const TopoDS_Shape round = FetchShape(made);
                               ReleaseStored(made);
                               return round;
                             });
    };
    // Before it here too: where a wall curves it does build such a corner, of
    // three patches up to 3.5% of the radius off.
    const auto withRounds = [&](const TopoDS_Shape& s,
                                const std::vector<SelectedEdge>& all) {
      return FilletWithRounds(s, all, radius);
    };
    // And here: its own patch where a rim's round meets a flush corner's is 5%
    // of the radius off.
    const auto flushFoot = [&](const TopoDS_Shape& s,
                               const std::vector<SelectedEdge>& all) {
      return HasFlushFoot(s, all, radius) ? FilletBySides(s, all, radius)
                                  : TopoDS_Shape();
    };
    const TopoDS_Shape s =
        FirstBevel({pastSteps, withRounds, flushFoot}, shape, picked);
    if (!s.IsNull()) return StoreShape(s);
  }

  std::vector<TopoDS_Edge> pickedEdges;
  for (const auto& se : picked) pickedEdges.push_back(se.edge);

  double firstLength = -1;
  auto attempt = [&](const TopoDS_Shape& s,
                     const std::vector<TopoDS_Edge>& edges,
                     double k = 1) -> TopoDS_Shape {
    std::vector<SelectedEdge> selected;
    for (const auto& e : edges) selected.push_back({e, TopoDS_Face()});
    RequireAllPicked(selected, firstLength);
    AsItWas was(s);
    BRepFilletAPI_MakeFillet mk(s, ChFi3d_Rational);
    for (const auto& e : edges) mk.Add(k * radius, e);
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "fillet computation failed (geometry rejected the operation)");
    const TopoDS_Shape made =
        RequireValidBevel(mk.Shape(), "fillet", shape, true);
    const bool ok = GoesOneWay(s, made, RoundedBy(mk), radius);
    if (!ok) throw InvalidBevel("The fillet doesn't fit here — try a smaller radius.");
    return was.Made(made);
  };
  // The picks as edges of a changed copy: each one's replacement, or itself
  // when the copy left it alone; an edge that was removed is lost (and
  // RequireAllPicked refuses the retry).
  using Edges = std::vector<TopoDS_Edge>;
  auto carried = [&](const Edges& from, auto replacementsOf) {
    std::vector<TopoDS_Edge> out;
    TopTools_IndexedMapOfShape seen;
    for (const auto& e : from)
      for (const TopoDS_Shape& r : replacementsOf(e))
        for (TopExp_Explorer ex(r, TopAbs_EDGE); ex.More(); ex.Next())
          if (seen.Add(ex.Current()) > (int)out.size())
            out.push_back(TopoDS::Edge(ex.Current()));
    return out;
  };

  // Made once: a chain tried edge by edge asks for it each time.
  std::unique_ptr<Unified> unified;
  auto merged = [&]() -> const Unified& {
    if (!unified) unified = std::make_unique<Unified>(UnifyWithinATurn(shape));
    return *unified;
  };
  auto onUnified = [&](const Edges& edges, double k) {
    const Unified& u = merged();
    const Handle(BRepTools_History) h = u.history;
    return attempt(u.shape, carried(edges, [&](const TopoDS_Edge& e) {
      TopTools_ListOfShape r;
      if (h->IsRemoved(e)) return r;
      r = h->Modified(e);
      if (r.IsEmpty()) r.Append(e);
      return r;
    }), k);
  };
  // MakeFillet on the body, then on copies mended for it.
  auto built = [&](const Edges& edges) -> TopoDS_Shape {
    try {
      return attempt(shape, edges);
    } catch (const InvalidBevel&) {
      if (FaceCount(merged().shape) >= FaceCount(shape)) throw;
      return onUnified(edges, 1);
    } catch (const std::exception&) {
      // Retry on a same-domain-unified copy — see ChamferShape.  Sliver
      // coplanar faces / hairline seams left by booleans, shell or timeline
      // regeneration make MakeFillet reject an otherwise-valid radius.
      try {
        return onUnified(edges, 1);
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
        return attempt(divide.Result(), carried(edges, [&](const TopoDS_Edge& e) {
          TopTools_ListOfShape r;
          r.Append(ctx->Apply(e));
          return r;
        }));
      }
    }
  };
  auto plain = [&](const TopoDS_Shape& s,
                   const std::vector<SelectedEdge>& edges) {
    BRepFilletAPI_MakeFillet mk(s, ChFi3d_Rational);
    for (const auto& se : edges) mk.Add(radius, se.edge);
    mk.Build(CancelRange());
    return mk.IsDone() && GoesOneWay(s, mk.Shape(), RoundedBy(mk), radius)
               ? mk.Shape()
               : TopoDS_Shape();
  };
  auto sound = [&](const TopoDS_Shape& s,
                   const std::vector<SelectedEdge>& edges) {
    std::vector<TopoDS_Edge> of;
    for (const auto& se : edges) of.push_back(se.edge);
    return RoundPlain(s, of, radius);
  };
  // MakeFillet rounds a whole smooth run of edges from any one of them, and
  // which one it starts from decides whether it can: of the four edges round
  // an arm opener's slot, one gives a sound round and three a broken one.
  auto fromAnyStart = [&](const TopoDS_Shape& s,
                          const std::vector<SelectedEdge>& edges) {
    if (edges.size() > 8 || !BetweenPlainFaces(s, edges)) return TopoDS_Shape();
    BRepFilletAPI_MakeFillet all(s, ChFi3d_Rational);
    for (const auto& se : edges) all.Add(radius, se.edge);
    if (all.NbContours() != 1 || all.NbEdges(1) < 2 || all.NbEdges(1) > 8)
      return TopoDS_Shape();
    // Every pick has to be in the run, or it would be left sharp.
    for (const auto& se : edges)
      if (all.Contour(se.edge) != 1) return TopoDS_Shape();
    std::vector<BevelWay> starts;
    for (int k = 1; k <= all.NbEdges(1); k++) {
      const TopoDS_Edge e = all.Edge(1, k);
      starts.push_back([&sound, e](const TopoDS_Shape& on,
                                   const std::vector<SelectedEdge>&) {
        return sound(on, {{e, TopoDS_Face()}});
      });
    }
    return FirstBevel(starts, s, edges);
  };
  const std::vector<BevelWay> ways = {
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return FirstBevel({sound, fromAnyStart}, s, es);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return BevelThroughFace(s, es, radius, true);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        // The block ends square where the pick does.
        if (GoesOnPast(s, es, picked, radius)) return TopoDS_Shape();
        return BevelOnBlock(s, es, radius, "fillet", plain);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        std::vector<TopoDS_Edge> edges;
        for (const auto& se : es) edges.push_back(se.edge);
        const TopoDS_Shape over = FilletOverflow(s, edges, radius);
        return over.IsNull() || !GoesOneWay(s, over, edges, radius)
                   ? TopoDS_Shape()
                   : RequireValidBevel(over, "fillet", s, true);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return FilletWithRounds(s, es, radius);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return FilletAlong(s, es, radius, false);
      }};
  auto alone = [&](std::vector<BevelWay> way) {
    const TopoDS_Shape s = FirstBevel(way, shape, picked);
    return s.IsNull() ? 0 : StoreShape(s);
  };
  auto inTurn = [&] {
    const TopoDS_Shape s =
        BevelInTurn(shape, picked, radius, {ways[0], ways[4], ways[1], ways[3]});
    return s.IsNull() ? 0 : StoreShape(s);
  };
  auto apart = [&] {
    const TopoDS_Shape s = BevelApart(shape, picked, radius, "fillet", ways);
    return s.IsNull() ? 0 : StoreShape(s);
  };
  auto toFaceEnd = [&] {
    const TopoDS_Shape s =
        BevelToFaceEnd(shape, radius, "fillet", [&](double k) {
          try {
            return attempt(shape, pickedEdges, k);
          } catch (const InvalidBevel&) {
            throw;
          } catch (const std::exception&) {
            return onUnified(pickedEdges, k);
          }
        });
    return s.IsNull() ? 0 : StoreShape(s);
  };
  // The odd edge out at each corner first, where inside and outside ones meet.
  // The picks in two goes, each by whatever way takes it.
  const BevelWay either = [&](const TopoDS_Shape& on,
                              const std::vector<SelectedEdge>& some) {
    TopoDS_Shape round;
    try {
      const int made =
          FilletPicked(on, some, radius, {}, inParts, deep + 1);
      if (made) round = FetchShape(made), ReleaseStored(made);
    } catch (const std::exception&) {
    }
    return round;
  };
  auto oddFirst = [&](const TopoDS_Shape& s,
                      const std::vector<SelectedEdge>& es) {
    return FilletOddFirst(s, es, either);
  };
  auto pastPosts = [&](const TopoDS_Shape& s,
                       const std::vector<SelectedEdge>& es) {
    return FilletPastPosts(s, es, radius, either);
  };
  auto wallsApart = [&](const TopoDS_Shape& s,
                        const std::vector<SelectedEdge>& es) {
    return FilletWallsApart(s, es, radius, either);
  };
  auto postsFirst = [&](const TopoDS_Shape& s,
                        const std::vector<SelectedEdge>& es) {
    return FilletPostsFirst(s, es, radius, either);
  };
  // Each place that stops it by itself, with all of these ways, and the rest
  // in one go.
  auto ofPart = [&](bool inTheWay) -> BevelWay {
    return [&, inTheWay](const TopoDS_Shape& on,
                         const std::vector<SelectedEdge>& some) {
      TopoDS_Shape round;
      try {
        const int made = FilletPicked(on, some, radius, {}, false, deep + 1,
                                      inTheWay);
        if (made) round = FetchShape(made), ReleaseStored(made);
      } catch (const std::exception&) {
      }
      return round;
    };
  };
  auto parts = [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es,
                   bool around = false) {
    if (!inParts) return TopoDS_Shape();
    return FilletInParts(s, es, radius, ofPart(false),
                         around ? ofPart(true) : BevelWay());
  };
  // Over a notch the ball would fall into, the rounds either side end on its
  // sides as one going on over it would: for where MakeFillet can't.
  auto overNotches = [&](bool any) -> BevelWay {
    return [&, any](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
      return es.size() > kMostRebuilt
                 ? TopoDS_Shape()
                 : FilletOverNotches(s, es, radius, any, either);
    };
  };
  auto onLedge = [&](const TopoDS_Shape& s,
                     const std::vector<SelectedEdge>& es) {
    return FilletOnLedge(s, es, radius);
  };
  auto bySides = [&](const TopoDS_Shape& s,
                     const std::vector<SelectedEdge>& es) {
    return FilletBySides(s, es, radius);
  };
  // The ways past a refusal, for all the picks together.
  auto past = [&] {
    if (picked.size() > kMostInPieces) return alone({ways[1], ways[3]});
    if (const int made = alone({overNotches(true), oddFirst, postsFirst,
                                pastPosts, wallsApart}))
      return made;
    if (picked.size() > kMostRebuilt) return alone({ways[1], ways[3], parts});
    // MakeFillet takes the whole smooth run of each pick by itself; these ways
    // round only what they are given, and one piece of a spline's run stops
    // where its neighbours carry on.
    TopTools_IndexedMapOfShape run;
    const auto given = picked;
    auto whole = picked;
    for (const auto& se : whole) run.Add(se.edge);
    try {
      OCC_CATCH_SIGNALS
      BRepFilletAPI_MakeFillet takes(shape, ChFi3d_Rational);
      for (const auto& se : picked) takes.Add(radius, se.edge);
      for (int i = 1; i <= takes.NbContours(); i++)
        for (int k = 1; k <= takes.NbEdges(i); k++) {
          const TopoDS_Edge e = takes.Edge(i, k);
          if (run.Contains(e)) continue;
          run.Add(e);
          whole.push_back({e, TopoDS_Face()});
        }
    } catch (const Standard_Failure&) {
      // It won't look at a corner where an edge has four faces.
      whole = picked;
    }
    if (whole.size() > picked.size() && whole.size() <= kMostRebuilt) {
      picked = std::move(whole);
      pickedEdges.clear();
      for (const auto& se : picked) pickedEdges.push_back(se.edge);
      firstLength = -1;
    }
    if (const int made = alone({[&](const TopoDS_Shape& s,
                                    const std::vector<SelectedEdge>& es) {
          const TopoDS_Shape over = FilletOverStrip(s, es, radius, ways);
          return over.IsNull() ? FilletThinWall(s, es, radius, ways) : over;
        }}))
      return made;
    if (const int made = alone({ways[0], ways[1], ways[2], ways[5]})) return made;
    if (const int made = alone({onLedge, bySides})) return made;
    if (const int made = inTurn()) return made;
    if (!inParts)
      if (const int made = alone({[&](const TopoDS_Shape& s,
                                      const std::vector<SelectedEdge>& es) {
            return FilletRunsInTurn(s, es, radius, either);
          }}))
        return made;
    if (const int made = toFaceEnd()) return made;
    if (const int made = apart()) return made;
    if (const int made = alone({ways[3]})) return made;
    return alone({[&](const TopoDS_Shape& s,
                      const std::vector<SelectedEdge>& es) {
      // Splines take seconds an edge, and none has been seen to work alone
      // after failing in its chain.
      if (!BetweenPlainFaces(s, es)) return TopoDS_Shape();
      std::vector<BevelWay> each = ways;
      each.insert(each.begin(), [&](const TopoDS_Shape&,
                                    const std::vector<SelectedEdge>& one) {
        firstLength = -1;
        return built({one[0].edge});
      });
      return BevelApart(s, es, radius, "fillet", each, true);
    }, [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
      return BevelPastHollows(s, es, radius, "fillet", ways);
    }, [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>&) {
      // In parts MakeFillet still rounds most of it, and goes on by itself;
      // given the whole run, an arch was cut into 28 pieces instead of 2.
      return parts(s, given);
    }, [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
      // It does have to be the whole run where one pick goes round a rim with
      // more than one thing in the way.
      return es.size() > given.size() ? parts(s, es) : TopoDS_Shape();
    }});
  };

  // Before MakeFillet, which gets some of these wrong and says nothing.
  if (const int made = alone({[&](const TopoDS_Shape& s,
                                  const std::vector<SelectedEdge>& es) {
        return FilletAlong(s, es, radius);
      }, [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
        TopExp::MapShapesAndAncestors(s, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
        const auto rim = WithSmoothNeighbours(es, edgeFaces);
        return rim.size() <= kMostRebuilt && TouchesBoth(s, rim, radius)
                   ? FilletSwept(s, rim, radius)
                   : TopoDS_Shape();
      }, overNotches(false)}))
    return made;
  // The same along a rim that curves, or round a corner of three edges, where
  // MakeFillet's round went wrong beside a hole or a post.  No further out than
  // the round goes: on a thin body that is its other side.
  {
    TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
    TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
    const auto rim = WithSmoothNeighbours(picked, edgeFaces);
    if (rim.size() <= kMostRebuilt &&
        InTheWayOf(shape, rim, radius) && TouchesBoth(shape, rim, radius)) {
      const TopoDS_Shape s = FirstBevel(
          {[&](const TopoDS_Shape& on, const std::vector<SelectedEdge>& es) {
             std::vector<BevelWay> all = ways;
             all.push_back(either);
             return BevelPastHollows(on, es, radius, "fillet", all, true);
           },
           ways[2],
           [&](const TopoDS_Shape& on, const std::vector<SelectedEdge>& es) {
             return parts(on, es, true);
           }},
          shape, rim);
      if (!s.IsNull()) return StoreShape(s);
    }
  }
  // At a hole or a post MakeFillet's word isn't taken: past the far edge of a
  // strip narrower than the round it left a ledge.
  if (inTheWay)
    return alone({overNotches(true), oddFirst, postsFirst, pastPosts,
                  wallsApart, ways[1], ways[5], onLedge, bySides});
  try {
    const TopoDS_Shape result = built(pickedEdges);
    if (result.IsNull()) return 0;
    return StoreShape(result);
  } catch (const InvalidBevel& e) {
    if (const int made = past()) return made;
    throw std::runtime_error(e.what());
  } catch (const std::exception& e) {
    // Same two causes as chamfer (see ChamferShape): too-large radius for the
    // material, or a set of edges OCC can't roll together — a small radius
    // rules out neither.
    fprintf(stderr, "[occ] fillet failed: %s\n", e.what());
    if (const int made = past()) return made;
    throw std::runtime_error(
        "Fillet failed — try a smaller radius, fewer edges, or the whole "
        "face.");
  }
}

// filletShape(id, subGeo, radius) → newShapeId
// Mirrors filletShapeBy() from operations.js.
static int FilletOne(const ShapeRecord& rec, const EdgeFaceSpec& spec,
                     double radius,
                     const std::vector<TopoDS_Edge>& smaller = {}) {
  if (spec.edges.empty() && spec.faces.empty()) return StoreShape(rec.shape);
  // The picks are matched once, on the body itself, and carried into each
  // retry's copy by what that copy did to them (OCC's history of the unify,
  // the split's reshape record).  Matched afresh on a copy, they could miss:
  // split, an arc no longer passes through both of its stored points, and the
  // retry filleted the rest without it (RequireAllPicked).
  const auto picked =
      SelectSubGeoEdges(rec.shape, spec, &rec.faces, &rec.edges);
  return picked.empty() ? 0 : FilletPicked(rec.shape, picked, radius, smaller);
}

Val FilletShape(Js& js) {
  const ShapeRecord rec = FetchRecord(js.int32(js[0]));
  AsItWas was(rec.shape);
  std::vector<std::pair<EdgeFaceSpec, double>> sets = {
      {ParseSubGeo(js, js[1]), js.num(js[2], 0.05)}};
  const Val more = js[3];
  if (js.isArray(more))
    for (uint32_t i = 0; i < js.length(more); i++) {
      const Val set = js.at(more, i);
      sets.push_back({ParseSubGeo(js, js.get(set, "subGeo")),
                      js.num(js.get(set, "amount"), 0.05)});
    }
  if (sets.size() == 1) {
    const int made = FilletOne(rec, sets[0].first, sets[0].second);
    if (made) was.Made(FetchShape(made));
    return js.makeNumber(made);
  }

  // The radii and the edges each is for, to remember a slow one by.
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(rec.shape, TopAbs_EDGE, edges);
  std::ostringstream what;
  what << std::hexfloat << "fillet";
  for (const auto& [spec, radius] : sets) {
    const auto picked =
        SelectSubGeoEdges(rec.shape, spec, &rec.faces, &rec.edges);
    if (picked.empty()) return js.makeNumber(0);
    what << "|" << radius;
    for (const auto& se : picked) what << "," << edges.FindIndex(se.edge);
  }
  return js.makeNumber(StoreShape(was.Made(
      RememberedOr(DigestOf(what.str(), {rec.shape}), [&] {
        // Each radius on the body as it was, then all of them together.
        std::vector<TopoDS_Shape> each;
        for (const auto& [spec, radius] : sets) {
          std::vector<TopoDS_Edge> smaller;
          for (const auto& [other, r] : sets)
            if (r < radius)
              for (const auto& se : SelectSubGeoEdges(rec.shape, other,
                                                      &rec.faces, &rec.edges))
                smaller.push_back(se.edge);
          const int made = FilletOne(rec, spec, radius, smaller);
          each.push_back(FetchShape(made));
          ReleaseStored(made);
        }
        return BevelsTogether(rec.shape, each, "fillet");
      }))));
}

}  // namespace occ
