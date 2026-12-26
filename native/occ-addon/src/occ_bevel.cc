// Bevels: chamfer and fillet.  Whether one broke the body it was made on is
// occ_bevel_check.cc's to say.
#include "occ_core.h"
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

// A chamfer or fillet as wide as a flat face beside its edge takes the whole
// of that face.  The Glow Worm holder's overhangs are 5 mm lips whose
// undersides Fusion chamfers by 5 mm, from the wall to the lip's outer edge,
// so they print without support, and its 4 mm base plate has a 4 mm fillet
// round its top.  MakeChamfer and MakeFillet have to leave some of every face
// and refuse.  Built here instead as the piece between the edge, the face's
// far edge, and the line `d` across the other face -- a triangle for a
// chamfer, a square less a quarter disc for a fillet -- fused on at an inside
// corner and cut away at an outside one.  Each edge's piece runs its whole
// length, so where two meet at a sharp corner the cuts leave the two rounds
// mitred, as Fusion does.  A chamfer's ends are triangles through the edge's
// end points, so they meet the body's end faces only where those contain the
// direction across the other face (a prismatic part's do); a fillet's are
// square to the edge, and it needs the face it takes to end square too.
// A chamfer at an angle is `d` on its edge's reference face and, across the
// other, the third side of the corner's triangle whose angle at d's end is
// `angle` -- AddDA's chamfer; either face may be the one it takes.  One of
// two distances is `d` on the reference face and `other` across the other.
// Straight edges between flat faces, and arcs between a flat face square to
// their axis and the cylinder round it -- the wire guide chamfers the mouth of
// a 1 mm groove round a 20 mm cylinder by 1 mm.  An arc's piece is the same
// section turned about the axis through the arc, so its ends are square to
// the arc, not shaped to the face's ends.  Null for anything else, and the caller reports the original refusal.
// The piece BevelThroughFace adds or cuts along an arc: the corner's section
// -- a triangle, or a square less a quarter disc -- at the arc's start, turned
// about its axis through the arc.  One face must be flat and square to the
// axis, the other the cylinder round it at the arc's radius, and the one the
// bevel takes must lie within its reach of the arc (every vertex on its circle or
// its reach from it).  `reach` is how far the bevel goes across each face; a
// round's two are equal.  Null otherwise.  `inside` is a point inside the piece, to
// tell an inside corner from an outside one: a ring's centre of mass is on
// its axis, outside the ring, and inside the body for a ring round a disc.
static TopoDS_Shape ArcPiece(const BRepAdaptor_Curve& c,
                             const std::vector<TopoDS_Face>& faces,
                             const double (&reach)[2], bool round, double tol, gp_Pnt& inside) {
  const gp_Circ circ = c.Circle();
  const gp_Pnt o = circ.Location();
  const gp_Dir ax = circ.Axis().Direction();
  const double radius = circ.Radius();
  int flat = -1;
  for (int i = 0; i < 2; i++) {
    BRepAdaptor_Surface s(faces[i]);
    if (s.GetType() == GeomAbs_Plane) {
      if (!s.Plane().Axis().Direction().IsParallel(ax, 1e-9)) return {};
      if (flat >= 0) return {};
      flat = i;
    } else if (s.GetType() == GeomAbs_Cylinder) {
      const gp_Cylinder cyl = s.Cylinder();
      if (!cyl.Axis().Direction().IsParallel(ax, 1e-9) ||
          gp_Lin(cyl.Axis()).Distance(o) > tol ||
          std::abs(cyl.Radius() - radius) > tol)
        return {};
    } else
      return {};
  }
  if (flat < 0) return {};
  // How far a point is from the arc's circle, in its half-plane.
  auto offArc = [&](const gp_Pnt& p) {
    const gp_Vec v(o, p);
    const double z = v.Dot(gp_Vec(ax));
    const double r = (v - gp_Vec(ax) * z).Magnitude();
    return std::hypot(r - radius, z);
  };
  int taken = -1;
  for (int i = 0; i < 2 && taken < 0; i++) {
    bool far = false, onlyNearOrFar = true;
    for (TopExp_Explorer v(faces[i], TopAbs_VERTEX); v.More(); v.Next()) {
      const double r = offArc(BRep_Tool::Pnt(TopoDS::Vertex(v.Current())));
      if (std::abs(r - reach[i]) <= tol) far = true;
      else if (r > tol) onlyNearOrFar = false;
    }
    if (far && onlyNearOrFar) taken = i;
  }
  if (taken < 0) return {};
  // Square to the arc, each face runs along the radius (the flat face) or the
  // axis (the cylinder); which way is read off the face at the arc's middle.
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  const gp_Pnt start = c.Value(u0), mid = c.Value(0.5 * (u0 + u1));
  auto outward = [&](const gp_Pnt& p) {
    gp_Vec v(o, p);
    v -= gp_Vec(ax) * v.Dot(gp_Vec(ax));
    return v.Normalized();
  };
  gp_Vec across[2];
  for (int i = 0; i < 2; i++) {
    const gp_Vec atMid = i == flat ? outward(mid) : gp_Vec(ax);
    const gp_Vec atStart = i == flat ? outward(start) : gp_Vec(ax);
    auto inFace = [&](const gp_Vec& w, double s) {
      BRepClass_FaceClassifier fc(faces[i], mid.Translated(w * s), tol);
      return fc.State() != TopAbs_OUT;
    };
    const double d = reach[i];
    const double sign = inFace(atMid, 0.01 * d) ? 1.0 : -1.0;
    // The face has to reach that far, or the piece would leave it.
    if (!inFace(atMid * sign, 0.01 * d) || !inFace(atMid * sign, d * (1 - 1e-3)))
      return {};
    across[i] = atStart * sign;
  }
  const gp_Pnt onTaken = start.Translated(across[taken] * reach[taken]);
  const gp_Pnt onOther =
      start.Translated(across[1 - taken] * reach[1 - taken]);
  TopoDS_Face section;
  if (!round) {
    section = BRepBuilderAPI_MakeFace(
                  BRepBuilderAPI_MakePolygon(start, onTaken, onOther,
                                             Standard_True)
                      .Wire(),
                  Standard_True)
                  .Face();
  } else {
    const double d = reach[0];
    const gp_Pnt centre = onTaken.Translated(across[1 - taken] * d);
    const gp_Pnt arcMid =
        centre.Translated(gp_Vec(centre, start).Normalized() * d);
    Handle(Geom_TrimmedCurve) arc =
        GC_MakeArcOfCircle(onOther, arcMid, onTaken).Value();
    BRepBuilderAPI_MakeWire wire;
    wire.Add(BRepBuilderAPI_MakeEdge(start, onOther).Edge());
    wire.Add(BRepBuilderAPI_MakeEdge(arc).Edge());
    wire.Add(BRepBuilderAPI_MakeEdge(onTaken, start).Edge());
    if (!wire.IsDone()) return {};
    BRepBuilderAPI_MakeFace f(wire.Wire(), Standard_True);
    if (!f.IsDone()) return {};
    section = f.Face();
  }
  BRepPrimAPI_MakeRevol revol(section, circ.Axis(), u1 - u0);
  if (!revol.IsDone()) return {};
  GProp_GProps g;
  BRepGProp::SurfaceProperties(section, g);
  inside = g.CentreOfMass().Rotated(circ.Axis(), 0.5 * (u1 - u0));
  return revol.Shape();
}

TopoDS_Shape BevelThroughFace(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double d, bool round, double angle,
                              double other) {
  if (picked.empty() || !(d > 0)) return TopoDS_Shape();
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const double tol = std::max(1e-6, d * 1e-4);
  TopTools_ListOfShape added, removed;
  // A point inside each piece, and whether the body held it.
  std::vector<std::pair<gp_Pnt, bool>> middles;
  for (const auto& se : picked) {
    BRepAdaptor_Curve c(se.edge);
    const bool isArc = c.GetType() == GeomAbs_Circle;
    if (c.GetType() != GeomAbs_Line && !isArc) return TopoDS_Shape();
    const int k = edgeFaces.FindIndex(se.edge);
    if (k == 0 || edgeFaces(k).Extent() != 2) return TopoDS_Shape();
    std::vector<TopoDS_Face> faces;
    for (const TopoDS_Shape& f : edgeFaces(k)) faces.push_back(TopoDS::Face(f));
    if (isArc) {
      double reach[2] = {d, d};
      if (angle > 0 || other > 0) {
        // The corner is square (ArcPiece), so an angle's other leg is
        // d tan(angle).
        if (se.refFace.IsNull()) return TopoDS_Shape();
        const int ref = faces[0].IsSame(se.refFace) ? 0 : 1;
        reach[1 - ref] = other > 0 ? other : d * std::tan(angle);
      }
      gp_Pnt inside;
      TopoDS_Shape piece = ArcPiece(c, faces, reach, round, tol, inside);
      if (piece.IsNull()) return piece;
      BRepClass3d_SolidClassifier inBody(body, inside, tol);
      middles.push_back({inside, inBody.State() == TopAbs_IN});
      (middles.back().second ? removed : added).Append(piece);
      continue;
    }
    const gp_Pnt a = c.Value(c.FirstParameter());
    const gp_Pnt b = c.Value(c.LastParameter());
    if (a.Distance(b) <= tol) return TopoDS_Shape();
    const gp_Vec t(a, b);
    const gp_Lin line(a, gp_Dir(t));
    for (const auto& f : faces)
      if (BRepAdaptor_Surface(f).GetType() != GeomAbs_Plane)
        return TopoDS_Shape();

    // How far the bevel reaches across each face.
    double reach[2] = {d, d};
    if (angle > 0 || other > 0) {
      const int ref = faces[0].IsSame(se.refFace)   ? 0
                      : faces[1].IsSame(se.refFace) ? 1
                                                    : -1;
      if (ref < 0) return TopoDS_Shape();
      auto outward = [](const TopoDS_Face& f) {
        gp_Dir n = BRepAdaptor_Surface(f).Plane().Axis().Direction();
        return f.Orientation() == TopAbs_REVERSED ? n.Reversed() : n;
      };
      // The corner's angle between the faces, inside an outside corner and
      // outside an inside one: the triangle's angle at the edge.
      const double corner = M_PI - outward(faces[0]).Angle(outward(faces[1]));
      const double third = M_PI - corner - angle;
      if (other <= 0 && !(std::sin(third) > 1e-9)) return TopoDS_Shape();
      reach[ref] = d;
      reach[1 - ref] =
          other > 0 ? other : d * std::sin(angle) / std::sin(third);
    }

    // The face it takes: every vertex on the edge's line or its reach from it.
    int taken = -1;
    for (int i = 0; i < 2 && taken < 0; i++) {
      bool far = false, onlyNearOrFar = true;
      for (TopExp_Explorer v(faces[i], TopAbs_VERTEX); v.More(); v.Next()) {
        const double r =
            line.Distance(BRep_Tool::Pnt(TopoDS::Vertex(v.Current())));
        if (std::abs(r - reach[i]) <= tol) far = true;
        else if (r > tol) onlyNearOrFar = false;
      }
      if (far && onlyNearOrFar) taken = i;
    }
    if (taken < 0) return TopoDS_Shape();
    const TopoDS_Face& taker = faces[taken];
    const TopoDS_Face& across = faces[1 - taken];
    const double dTaken = reach[taken], dAcross = reach[1 - taken];

    // The taken face's far corners, the one nearest each end of the edge.
    auto farCorner = [&](const gp_Pnt& end) {
      gp_Pnt best;
      double bestAlong = RealLast();
      for (TopExp_Explorer v(taker, TopAbs_VERTEX); v.More(); v.Next()) {
        const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
        if (std::abs(line.Distance(p) - dTaken) > tol) continue;
        const double along = std::abs(gp_Vec(end, p).Dot(gp_Vec(line.Direction())));
        if (along < bestAlong) bestAlong = along, best = p;
      }
      return best;
    };
    const gp_Pnt farA = farCorner(a), farB = farCorner(b);
    if (farA.Distance(farB) <= tol) return TopoDS_Shape();

    // Across the other face: square to the edge, in its plane, into it.
    const gp_Dir n = BRepAdaptor_Surface(across).Plane().Axis().Direction();
    gp_Vec u = gp_Vec(n).Crossed(t);
    if (u.Magnitude() <= 1e-12) return TopoDS_Shape();
    u.Normalize();
    const gp_Pnt mid = c.Value(0.5 * (c.FirstParameter() + c.LastParameter()));
    auto onAcross = [&](double s) {
      BRepClass_FaceClassifier fc(across, mid.Translated(u * s), tol);
      return fc.State() != TopAbs_OUT;
    };
    if (!onAcross(0.01 * dAcross)) u.Reverse();
    // The other face has to reach that far across, or the wedge would leave
    // it.
    if (!onAcross(0.01 * dAcross) || !onAcross(dAcross * (1 - 1e-3)))
      return TopoDS_Shape();

    TopoDS_Shape piece;
    if (!round) {
      BRepOffsetAPI_ThruSections loft(Standard_True, Standard_True);
      loft.AddWire(BRepBuilderAPI_MakePolygon(
                       a, farA, a.Translated(u * dAcross), Standard_True)
                       .Wire());
      loft.AddWire(BRepBuilderAPI_MakePolygon(
                       b, farB, b.Translated(u * dAcross), Standard_True)
                       .Wire());
      loft.Build();
      if (!loft.IsDone()) return TopoDS_Shape();
      piece = loft.Shape();
    } else {
      // The quarter circle's centre is the square's corner opposite the edge,
      // and the circle only fits when the face ends square to the edge.
      if (std::abs(a.Distance(farA) - d) > tol ||
          std::abs(b.Distance(farB) - d) > tol)
        return TopoDS_Shape();
      const gp_Pnt onAcross = a.Translated(u * d);
      const gp_Pnt centre = farA.Translated(u * d);
      const gp_Pnt arcMid =
          centre.Translated(gp_Vec(centre, a).Normalized() * d);
      Handle(Geom_TrimmedCurve) arc =
          GC_MakeArcOfCircle(onAcross, arcMid, farA).Value();
      BRepBuilderAPI_MakeWire wire;
      wire.Add(BRepBuilderAPI_MakeEdge(a, onAcross).Edge());
      wire.Add(BRepBuilderAPI_MakeEdge(arc).Edge());
      wire.Add(BRepBuilderAPI_MakeEdge(farA, a).Edge());
      if (!wire.IsDone()) return TopoDS_Shape();
      BRepBuilderAPI_MakeFace section(wire.Wire(), Standard_True);
      if (!section.IsDone()) return TopoDS_Shape();
      piece = BRepPrimAPI_MakePrism(section.Face(), t).Shape();
    }
    GProp_GProps g;
    BRepGProp::VolumeProperties(piece, g);
    BRepClass3d_SolidClassifier inBody(body, g.CentreOfMass(), tol);
    middles.push_back({g.CentreOfMass(), inBody.State() == TopAbs_IN});
    (middles.back().second ? removed : added).Append(piece);
  }

  auto boolean = [&](BRepAlgoAPI_BooleanOperation& op, const TopoDS_Shape& s,
                     const TopTools_ListOfShape& tools) {
    TopTools_ListOfShape args;
    args.Append(s);
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(1.0e-5);
    op.Build(CancelRange());
    if (!op.IsDone() || op.Shape().IsNull()) return TopoDS_Shape();
    return op.Shape();
  };
  TopoDS_Shape result = body;
  if (!removed.IsEmpty()) {
    BRepAlgoAPI_Cut cut;
    result = boolean(cut, result, removed);
    if (result.IsNull()) return result;
  }
  if (!added.IsEmpty()) {
    BRepAlgoAPI_Fuse fuse;
    result = boolean(fuse, result, added);
    if (result.IsNull()) return result;
  }
  // A cut can leave a piece standing without a word: of a tab a tenth of a
  // micron short of its rounds, one edge came out sharp.
  for (const auto& [at, held] : middles)
    if ((BRepClass3d_SolidClassifier(result, at, tol).State() == TopAbs_IN) ==
        held)
      return TopoDS_Shape();
  // The wedge's ends and its face on the other face are coplanar with the
  // body's; merged, the chamfer is one face, as MakeChamfer's would be.
  result = UnifyWithinATurn(result).shape;
  return RequireValidBevel(result, round ? "fillet" : "chamfer", body);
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
        RequireValidBevel(mk.Shape(), "chamfer", shape, true);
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
                     const std::vector<TopoDS_Edge>& edges,
                     double k = 1) -> TopoDS_Shape {
    std::vector<SelectedEdge> selected;
    for (const auto& e : edges) selected.push_back({e, TopoDS_Face()});
    RequireAllPicked(selected, firstLength);
    BRepFilletAPI_MakeFillet mk(s, ChFi3d_Rational);
    for (const auto& e : edges) mk.Add(k * radius, e);
    mk.Build(CancelRange());
    if (!mk.IsDone())
      throw std::runtime_error(
        "fillet computation failed (geometry rejected the operation)");
    return RequireValidBevel(mk.Shape(), "fillet", shape, true);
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
    return mk.IsDone() ? mk.Shape() : TopoDS_Shape();
  };
  const std::vector<BevelWay> ways = {
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        const TopoDS_Shape made = plain(s, es);
        return made.IsNull() ? made
                             : RequireValidBevel(made, "fillet", s, true);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return BevelThroughFace(s, es, radius, true);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return BevelOnBlock(s, es, radius, "fillet", plain);
      },
      [&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        std::vector<TopoDS_Edge> edges;
        for (const auto& se : es) edges.push_back(se.edge);
        const TopoDS_Shape over = FilletOverflow(s, edges, radius);
        return over.IsNull() ? over : RequireValidBevel(over, "fillet", s, true);
      }};
  auto alone = [&](std::vector<BevelWay> way) {
    const TopoDS_Shape s = FirstBevel(way, shape, picked);
    return s.IsNull() ? 0 : StoreShape(s);
  };
  auto inTurn = [&] {
    const TopoDS_Shape s =
        BevelInTurn(shape, picked, radius, {ways[0], ways[1], ways[3]});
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
  // The ways past a refusal, for all the picks together.
  auto past = [&] {
    if (picked.size() > kMostRebuilt) return alone({ways[1], ways[3]});
    if (const int made = alone({ways[0], ways[1], ways[2]})) return made;
    if (const int made = inTurn()) return made;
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
    }});
  };

  try {
    const TopoDS_Shape result = built(pickedEdges);
    if (result.IsNull()) return js.makeNumber(0);
    return js.makeNumber(StoreShape(result));
  } catch (const InvalidBevel& e) {
    if (const int made = past()) return js.makeNumber(made);
    throw std::runtime_error(e.what());
  } catch (const std::exception& e) {
    // Same two causes as chamfer (see ChamferShape): too-large radius for the
    // material, or a set of edges OCC can't roll together — a small radius
    // rules out neither.
    fprintf(stderr, "[occ] fillet failed: %s\n", e.what());
    if (const int made = past()) return js.makeNumber(made);
    throw std::runtime_error(
        "Fillet failed — try a smaller radius, fewer edges, or the whole "
        "face.");
  }
}

}  // namespace occ
