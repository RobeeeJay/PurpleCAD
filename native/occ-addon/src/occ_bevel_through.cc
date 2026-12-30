// A chamfer or fillet that takes a whole face beside its edge, built as the
// piece it cuts away or fills in.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepLProp_SLProps.hxx>
#include <gp_Circ.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Lin.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>

namespace occ {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

// Under a degree the ball rolls on over the next face.  Fusion's rests on an
// edge that turns by 20.
const double kSmooth = 0.02;

// How much a face curves away from the body at the middle of one of its edges,
// going across that; below 0 where it curves out instead.
static double CurvesAway(const TopoDS_Face& face, const TopoDS_Edge& edge) {
  double a, b;
  const Handle(Geom2d_Curve) on = BRep_Tool::CurveOnSurface(edge, face, a, b);
  if (on.IsNull()) return 0;
  const gp_Pnt2d uv = on->Value((a + b) / 2);
  BRepLProp_SLProps at(BRepAdaptor_Surface(face), uv.X(), uv.Y(), 2, 1e-9);
  if (!at.IsCurvatureDefined()) return 0;
  double bend = at.MaxCurvature();
  if (!at.IsUmbilic()) {
    const BRepAdaptor_Curve c(edge);
    gp_Pnt p;
    gp_Vec along;
    c.D1((c.FirstParameter() + c.LastParameter()) / 2, p, along);
    gp_Dir most, least;
    at.CurvatureDirections(most, least);
    const double t = std::cos(most.Angle(gp_Dir(along)));
    // Euler's formula, square to the edge.
    bend = at.MaxCurvature() * (1 - t * t) + at.MinCurvature() * t * t;
  }
  return face.Orientation() == TopAbs_REVERSED ? bend : -bend;
}

// Whether a ball of radius `r` rolls on over an edge of `face` that lies
// `width` from the picked one, by `off`: the body carries on smoothly there and
// curves away less than the ball does.  Over an earlier round no bigger than
// itself it has nothing to roll on, and rests on the line where that begins.
static bool RollsOn(const TopoDS_Face& face, double width, double r, double tol,
                    const EdgeFaces& edgeFaces,
                    const std::function<double(const gp_Pnt&)>& off) {
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    if (BRep_Tool::Degenerated(e) || !edgeFaces.Contains(e)) continue;
    const BRepAdaptor_Curve c(e);
    bool far = true;
    for (const double t : {0.1, 0.5, 0.9})
      far = far && std::abs(off(c.Value(c.FirstParameter() +
                                        t * (c.LastParameter() -
                                             c.FirstParameter()))) -
                            width) <= tol;
    const TopTools_ListOfShape& two = edgeFaces.FindFromKey(e);
    if (!far || two.Extent() != 2) continue;
    gp_Dir a, b;
    if (!NormalAlongEdge(TopoDS::Face(two.First()), e, 0.5, a) ||
        !NormalAlongEdge(TopoDS::Face(two.Last()), e, 0.5, b) ||
        a.Angle(b) > kSmooth)
      continue;
    const TopoDS_Face next =
        TopoDS::Face(two.First().IsSame(face) ? two.Last() : two.First());
    if (CurvesAway(next, e) * r < 1 - 1e-6) return true;
  }
  return false;
}

// How far a face goes from the picked edge.  By its edges, not its corners: a
// disc with a notch in its rim has no others than the notch's, and went for a
// face as wide as that is deep.
static double Farthest(const TopoDS_Face& face,
                       const std::function<double(const gp_Pnt&)>& off) {
  double far = 0;
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    if (BRep_Tool::Degenerated(e)) continue;
    const BRepAdaptor_Curve c(e);
    for (int k = 0; k <= 8; k++)
      far = std::max(far, off(c.Value(c.FirstParameter() +
                                      (c.LastParameter() - c.FirstParameter()) *
                                          k / 8)));
  }
  return far;
}

// Whether a face is `far` wide all along: each edge of it stays by the picked
// one or that far off, or goes from there to there.  A crescent's outer edge
// has both its ends by the picked one and swings out between them.
static bool OneWidth(const TopoDS_Face& face, double far, double tol,
                     const std::function<double(const gp_Pnt&)>& off) {
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    if (BRep_Tool::Degenerated(e)) continue;
    const BRepAdaptor_Curve c(e);
    const double a = off(c.Value(c.FirstParameter())),
                 b = off(c.Value(c.LastParameter()));
    if (std::abs(a - b) > tol) continue;
    for (int k = 1; k < 8; k++)
      if (std::abs(off(c.Value(c.FirstParameter() +
                               (c.LastParameter() - c.FirstParameter()) * k /
                                   8)) -
                   a) > tol)
        return false;
  }
  return true;
}

// Which of the two faces the bevel takes whole: every corner of it lies on the
// edge or that face's `reach` from it, by `off`.  Neither is -1.
// A round also takes a face narrower than its radius.  The ball then rests on
// that face's far edge instead of on the face, and comes less far across the
// other: h down and c across, c^2 = r^2 - (r - h)^2.  Measured in Fusion on
// steps, lips, grooves and thin walls, to four decimals
// (src/three/fusionImport/README.md); `reach` becomes h and c.  Neither, too,
// where the ball rolls on over the next face instead.
static int TakenFace(const std::vector<TopoDS_Face>& faces, double (&reach)[2],
                     bool round, double tol, const EdgeFaces& edgeFaces,
                     const std::function<double(const gp_Pnt&)>& off) {
  int taken = -1;
  double width = 0;
  for (int i = 0; i < 2; i++) {
    const double far = Farthest(faces[i], off);
    if (far <= tol || far > reach[i] + tol || (!round && far < reach[i] - tol))
      continue;
    bool onlyNearOrFar = true;
    for (TopExp_Explorer v(faces[i], TopAbs_VERTEX); v.More(); v.Next()) {
      const double r = off(BRep_Tool::Pnt(TopoDS::Vertex(v.Current())));
      onlyNearOrFar = onlyNearOrFar && (r <= tol || far - r <= tol);
    }
    // Of two that narrow the ball rests on the narrower's edge.
    if (!onlyNearOrFar || (taken >= 0 && far >= width) ||
        !OneWidth(faces[i], far, tol, off))
      continue;
    taken = i;
    width = far;
  }
  if (taken >= 0 && round && width < reach[taken] - tol) {
    const double r = reach[taken];
    if (RollsOn(faces[taken], width, r, tol, edgeFaces, off)) return -1;
    reach[taken] = width;
    reach[1 - taken] = std::sqrt(r * r - (r - width) * (r - width));
  }
  return taken;
}

// The piece BevelThroughFace adds or cuts along an arc: the corner's section
// -- a triangle, or a square less a quarter disc -- at the arc's start, turned
// about its axis through the arc.  One face must be flat and square to the
// axis, the other the cylinder round it at the arc's radius, and the one the
// bevel takes must lie within its reach of the arc (every vertex on its circle or
// its reach from it).  `reach` is how far the bevel goes across each face; a
// round's two are its radius, and it can take a face narrower than that, when
// `contact` is how far across the other face it comes.  Null otherwise.  `inside` is a point inside the piece, to
// tell an inside corner from an outside one: a ring's centre of mass is on
// its axis, outside the ring, and inside the body for a ring round a disc.
static TopoDS_Shape ArcPiece(const BRepAdaptor_Curve& c,
                             const std::vector<TopoDS_Face>& faces,
                             const double (&asked)[2], bool round,
                             double tol,
                             const EdgeFaces& edgeFaces, gp_Pnt& inside,
                             double& contact) {
  double reach[2] = {asked[0], asked[1]};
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
  const int taken =
      TakenFace(faces, reach, round, tol, edgeFaces, offArc);
  if (taken < 0) return {};
  contact = reach[1 - taken];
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
    // And the one taken has to end there: every edge of a disc is near its rim.
    if (i == taken && i == flat && inFace(atMid * sign, d + 5 * tol)) return {};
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
    const double d = asked[0];
    const gp_Pnt centre = onOther.Translated(across[taken] * d);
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

// A round along a straight edge between a flat face narrower than it and a
// cylinder the edge runs along: a hinge clip's lips, 1.13 mm across, whose
// inside edges Fusion rounds by 1.7.  The ball rolls on the cylinder and rests
// on the flat face's far edge, as it does between two flat faces.  The two
// must meet square, and the flat one end square to the edge.  `far` is that
// face's far corner at `a`, `contact` how far round the cylinder it comes.
static TopoDS_Face WallSection(const gp_Pnt& a, const gp_Pnt& b,
                               const TopoDS_Face& flat,
                               const TopoDS_Face& wall, double r, double tol,
                               gp_Pnt& far, double& contact) {
  const gp_Cylinder cyl = BRepAdaptor_Surface(wall).Cylinder();
  const gp_Dir t(gp_Vec(a, b));
  if (!cyl.Axis().Direction().IsParallel(t, 1e-9)) return {};
  const gp_Pnt o = cyl.Location().Translated(
      gp_Vec(t) * gp_Vec(cyl.Location(), a).Dot(gp_Vec(t)));
  const double radius = cyl.Radius();
  if (std::abs(o.Distance(a) - radius) > tol) return {};

  // The flat face is a rectangle: every corner on the edge or `h` across it.
  const gp_Lin line(a, t);
  const double h = Farthest(flat, [&](const gp_Pnt& p) { return line.Distance(p); });
  if (h <= tol) return {};
  bool atA = false, atB = false;
  for (TopExp_Explorer v(flat, TopAbs_VERTEX); v.More(); v.Next()) {
    const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
    const double d = line.Distance(p);
    if (d <= tol) continue;
    if (h - d > tol) return {};
    if (std::abs(p.Distance(a) - h) <= tol) atA = true, far = p;
    atB = atB || std::abs(p.Distance(b) - h) <= tol;
  }
  if (!atA || !atB) return {};
  const gp_Dir w(gp_Vec(a, far)), off(gp_Vec(o, a));
  if (!w.IsParallel(off, 1e-6)) return {};

  // Which way the cylinder runs from the edge.  By distance: the classifier
  // called the air across a hinge clip's opening part of its wall, and two of
  // its four lips were filled instead of rounded.
  gp_Vec along = gp_Vec(t).Crossed(gp_Vec(off));
  const gp_Pnt mid = a.Translated(gp_Vec(a, b) * 0.5);
  auto onWall = [&](double arc) {
    const gp_Ax1 axis(o, gp_Dir(gp_Vec(off).Crossed(along)));
    const gp_Pnt p = mid.Rotated(axis, arc / radius);
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   wall);
    return gap.IsDone() && gap.Value() <= tol;
  };
  if (!onWall(0.01 * r)) along.Reverse();
  if (!onWall(0.01 * r)) return {};

  // The ball's middle: as far from the axis as rolling on the wall puts it,
  // and its radius from the far edge.
  const bool outside = w.Dot(off) > 0;
  const double reach = outside ? radius + r : radius - r;
  if (reach <= tol) return {};
  const double foot = outside ? radius + h : radius - h;
  const double x = (reach * reach - r * r + foot * foot) / (2 * foot);
  const double y2 = reach * reach - x * x;
  // A flat face it can rest on isn't narrow, and is MakeFillet's.
  if (!(y2 > 0) || (outside ? x < foot - tol : x > foot + tol)) return {};
  const gp_Pnt centre =
      o.Translated(gp_Vec(off) * x + along * std::sqrt(y2));
  const gp_Dir toCentre(gp_Vec(o, centre));
  const gp_Pnt onto = o.Translated(gp_Vec(toCentre) * radius);
  contact = radius * off.Angle(toCentre);
  if (!onWall(contact * (1 - 1e-3))) return {};

  const gp_Pnt wallMid = o.Translated(
      (gp_Vec(off) + gp_Vec(toCentre)).Normalized() * radius);
  const gp_Pnt ballMid = centre.Translated(
      (gp_Vec(centre, onto) + gp_Vec(centre, far)).Normalized() * r);
  const Handle(Geom_TrimmedCurve) wallArc =
      GC_MakeArcOfCircle(a, wallMid, onto).Value();
  const Handle(Geom_TrimmedCurve) ballArc =
      GC_MakeArcOfCircle(onto, ballMid, far).Value();
  BRepBuilderAPI_MakeWire wire;
  wire.Add(BRepBuilderAPI_MakeEdge(wallArc).Edge());
  wire.Add(BRepBuilderAPI_MakeEdge(ballArc).Edge());
  wire.Add(BRepBuilderAPI_MakeEdge(far, a).Edge());
  if (!wire.IsDone()) return {};
  BRepBuilderAPI_MakeFace f(wire.Wire(), Standard_True);
  return f.IsDone() ? f.Face() : TopoDS_Face();
}

// One end of a piece: where, which way is out of it along the edge, which way
// the face it takes runs from the edge, and its section there (null for an
// arc's piece, and for one that doesn't end square).
struct PieceEnd {
  gp_Pnt at;
  gp_Vec out, down;
  TopoDS_Face section;
};

// What two pieces miss between them where their edges meet.  Each stops at its
// edge's end, so at an outline's inside corner they left a nub of the body
// standing, and round a post's foot a gap; OCC's bevels, and Fusion's, run on
// until they meet, which is where the two pieces run on cross.  `nub` stays
// null where nothing is missed.  False when it is and can't be made.
static bool Between(const TopoDS_Shape& body, const PieceEnd& a,
                    const PieceEnd& b, bool removes, double size,
                    TopoDS_Shape& nub) {
  if (a.at.Distance(b.at) > 1e-7) return true;
  const double turn = a.out.Angle(b.out);
  if (turn > M_PI - 0.01) return true;  // one runs smoothly on into the other
  // Past both ends there is still body to take off, or room to fill.
  bool missed = false;
  for (const auto* e : {&a, &b}) {
    const gp_Pnt past =
        a.at.Translated((a.out + b.out).Normalized() * (0.02 * size) +
                        e->down * (0.002 * size));
    const bool held = BRepClass3d_SolidClassifier(body, past, 1e-7).State() ==
                      TopAbs_IN;
    missed = missed || held == removes;
  }
  if (!missed) return true;
  if (a.section.IsNull() || b.section.IsNull() || std::sin(turn) < 0.17)
    return false;
  const double on = 2.5 * size / std::sin(turn);
  BRepAlgoAPI_Common both(BRepPrimAPI_MakePrism(a.section, a.out * on).Shape(),
                          BRepPrimAPI_MakePrism(b.section, b.out * on).Shape(),
                          CancelRange());
  if (!both.IsDone() || both.Shape().IsNull()) return false;
  nub = both.Shape();
  return AdaptiveVolume(nub, 1e-6) > 0;
}

// Where a bevel's line across a face stops at the corner `end` of its edge: on
// the face's own next edge there, or square across, `u`, when that one is
// picked too, curved, or ends sooner.
static gp_Pnt AcrossEnd(const TopoDS_Face& across, const TopoDS_Edge& edge,
                        const std::vector<SelectedEdge>& picked,
                        const gp_Pnt& end, const gp_Vec& u, double reach) {
  const gp_Pnt square = end.Translated(u * reach);
  for (TopExp_Explorer ex(across, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge next = TopoDS::Edge(ex.Current());
    if (next.IsSame(edge) || BRep_Tool::Degenerated(next)) continue;
    const BRepAdaptor_Curve c(next);
    const gp_Pnt p = c.Value(c.FirstParameter()),
                 q = c.Value(c.LastParameter());
    if (std::min(p.Distance(end), q.Distance(end)) > 1e-7) continue;
    if (c.GetType() != GeomAbs_Line ||
        std::any_of(picked.begin(), picked.end(), [&](const SelectedEdge& se) {
          return se.edge.IsSame(next);
        }))
      return square;
    const gp_Vec w(end, p.Distance(end) > q.Distance(end) ? p : q);
    if (w.Dot(u) < reach * (1 - 1e-6)) return square;
    return end.Translated(w * (reach / w.Dot(u)));
  }
  return square;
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
// mitred, as Fusion does.  A chamfer's ends lie along the ends of the two faces
// (AcrossEnd): square across the other one, it left a wedge of a sloping end
// standing.  A fillet's are square to the edge, and it needs both faces to end
// square too.
// A chamfer at an angle is `d` on its edge's reference face and, across the
// other, the third side of the corner's triangle whose angle at d's end is
// `angle` -- AddDA's chamfer; either face may be the one it takes.  One of
// two distances is `d` on the reference face and `other` across the other.
// Straight edges between flat faces, and arcs between a flat face square to
// their axis and the cylinder round it -- the wire guide chamfers the mouth of
// a 1 mm groove round a 20 mm cylinder by 1 mm.  An arc's piece is the same
// section turned about the axis through the arc, so its ends are square to
// the arc, not shaped to the face's ends.  Null for anything else, and the caller reports the original refusal.
TopoDS_Shape BevelThroughFace(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double d, bool round, double angle,
                              double other) {
  if (picked.empty() || !(d > 0)) return TopoDS_Shape();
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const double tol = std::max(1e-6, d * 1e-4);
  TopTools_ListOfShape added, removed;
  // The pieces' ends, two to a piece, and whether each piece is taken off.
  std::vector<std::pair<PieceEnd, bool>> ends;
  // A point inside each piece, and whether the body held it.
  std::vector<std::pair<gp_Pnt, bool>> middles;
  // How far the bevel comes across the faces it leaves, at most.
  double widest = 0;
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
      double contact = 0;
      TopoDS_Shape piece =
          ArcPiece(c, faces, reach, round, tol, edgeFaces, inside,
                   contact);
      if (piece.IsNull()) return piece;
      widest = std::max(widest, contact);
      BRepClass3d_SolidClassifier inBody(body, inside, tol);
      middles.push_back({inside, inBody.State() == TopAbs_IN});
      (middles.back().second ? removed : added).Append(piece);
      for (const bool last : {false, true}) {
        PieceEnd end;
        c.D1(last ? c.LastParameter() : c.FirstParameter(), end.at, end.out);
        end.out.Normalize();
        if (!last) end.out.Reverse();
        end.down = gp_Vec(end.at, inside);
        end.down.Normalize();
        ends.push_back({end, middles.back().second});
      }
      continue;
    }
    const gp_Pnt a = c.Value(c.FirstParameter());
    const gp_Pnt b = c.Value(c.LastParameter());
    if (a.Distance(b) <= tol) return TopoDS_Shape();
    const gp_Vec t(a, b);
    const gp_Lin line(a, gp_Dir(t));
    const bool flat[2] = {
        BRepAdaptor_Surface(faces[0]).GetType() == GeomAbs_Plane,
        BRepAdaptor_Surface(faces[1]).GetType() == GeomAbs_Plane};
    if (round && flat[0] != flat[1]) {
      const TopoDS_Face& wall = faces[flat[0] ? 1 : 0];
      if (BRepAdaptor_Surface(wall).GetType() != GeomAbs_Cylinder)
        return TopoDS_Shape();
      gp_Pnt far;
      double contact = 0;
      const TopoDS_Face section = WallSection(a, b, faces[flat[0] ? 0 : 1],
                                              wall, d, tol, far, contact);
      if (section.IsNull()) return TopoDS_Shape();
      if (RollsOn(faces[flat[0] ? 0 : 1], a.Distance(far), d, tol, edgeFaces,
                  [&](const gp_Pnt& p) { return line.Distance(p); }))
        return TopoDS_Shape();
      widest = std::max(widest, contact);
      BRepPrimAPI_MakePrism along(section, t);
      GProp_GProps g;
      BRepGProp::SurfaceProperties(section, g);
      const gp_Pnt middle = g.CentreOfMass().Translated(t * 0.5);
      BRepClass3d_SolidClassifier inBody(body, middle, tol);
      middles.push_back({middle, inBody.State() == TopAbs_IN});
      const bool removes = middles.back().second;
      (removes ? removed : added).Append(along.Shape());
      const gp_Vec down = gp_Vec(a, far).Normalized();
      const gp_Vec out = gp_Vec(line.Direction());
      ends.push_back({{a, -out, down, section}, removes});
      ends.push_back(
          {{b, out, down, TopoDS::Face(along.LastShape())}, removes});
      continue;
    }
    if (!flat[0] || !flat[1]) return TopoDS_Shape();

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

    const int taken =
        TakenFace(faces, reach, round, tol, edgeFaces,
                  [&](const gp_Pnt& p) { return line.Distance(p); });
    if (taken < 0) return TopoDS_Shape();
    const TopoDS_Face& taker = faces[taken];
    const TopoDS_Face& across = faces[1 - taken];
    const double dTaken = reach[taken], dAcross = reach[1 - taken];
    widest = std::max(widest, dAcross);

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
    TopoDS_Face sections[2];
    if (!round) {
      BRepOffsetAPI_ThruSections loft(Standard_True, Standard_True);
      for (const bool last : {false, true}) {
        const gp_Pnt &end = last ? b : a, &far = last ? farB : farA;
        auto outline = [&](const gp_Pnt& onAcross) {
          return BRepBuilderAPI_MakePolygon(end, far, onAcross, Standard_True)
              .Wire();
        };
        loft.AddWire(
            outline(AcrossEnd(across, se.edge, picked, end, u, dAcross)));
        if (std::abs(gp_Vec(end, far).Dot(gp_Vec(line.Direction()))) <= tol)
          sections[last] =
              BRepBuilderAPI_MakeFace(outline(end.Translated(u * dAcross)),
                                      Standard_True)
                  .Face();
      }
      loft.Build();
      if (!loft.IsDone()) return TopoDS_Shape();
      piece = loft.Shape();
    } else {
      // The section is the same all along only when both faces end square to
      // the edge, and worked out for faces square to each other.
      auto square = [&](const gp_Pnt& end) {
        return AcrossEnd(across, se.edge, picked, end, u, dAcross)
                   .Distance(end.Translated(u * dAcross)) <= tol;
      };
      if (std::abs(a.Distance(farA) - dTaken) > tol ||
          std::abs(b.Distance(farB) - dTaken) > tol ||
          std::abs(gp_Vec(a, farA).Dot(u)) > tol || !square(a) || !square(b))
        return TopoDS_Shape();
      const gp_Pnt onAcross = a.Translated(u * dAcross);
      const gp_Pnt centre =
          onAcross.Translated(gp_Vec(a, farA).Normalized() * d);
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
      BRepPrimAPI_MakePrism along(section.Face(), t);
      piece = along.Shape();
      sections[0] = section.Face();
      sections[1] = TopoDS::Face(along.LastShape());
    }
    GProp_GProps g;
    BRepGProp::VolumeProperties(piece, g);
    BRepClass3d_SolidClassifier inBody(body, g.CentreOfMass(), tol);
    middles.push_back({g.CentreOfMass(), inBody.State() == TopAbs_IN});
    (middles.back().second ? removed : added).Append(piece);
    for (const bool last : {false, true}) {
      gp_Vec down(last ? b : a, last ? farB : farA);
      down.Normalize();
      ends.push_back({{last ? b : a,
                       gp_Vec(line.Direction()) * (last ? 1.0 : -1.0), down,
                       sections[last]},
                      middles.back().second});
    }
  }

  // Two ends of one piece follow each other.
  for (size_t i = 2; i < ends.size(); i++)
    for (size_t j = 0; j < i - i % 2; j++) {
      if (ends[i].second != ends[j].second) continue;
      TopoDS_Shape nub;
      if (!Between(body, ends[i].first, ends[j].first, ends[i].second, widest,
                   nub))
        return TopoDS_Shape();
      if (!nub.IsNull()) (ends[i].second ? removed : added).Append(nub);
    }

  // Two rounds that run into each other on one face can't both be made on the
  // body as it is: one rests on what the other left (FilletThinWall).
  if (round)
    for (size_t i = 1; i < picked.size(); i++)
      for (size_t j = 0; j < i; j++) {
        TopoDS_Vertex v;
        if (!TopExp::CommonVertex(picked[i].edge, picked[j].edge, v) &&
            RunTogether(body, {picked[i]}, {picked[j]}, widest))
          return TopoDS_Shape();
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
  return RequireMergedBevel(result, round ? "fillet" : "chamfer", body);
}

}  // namespace occ
