// Push/pull and Offset Faces: a face swept off itself as a prism, or the
// faces offset together, and the cases where a prism (with columns along some
// edges) or a ring cut is the offset.  Split out of occ_modify.cc, which keeps
// the other ops that change an existing body.
#include "occ_core.h"
#include <GeomLib_IsPlanarSurface.hxx>
#include <TopTools_MapOfShape.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepOffset_Analyse.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <Geom_BSplineSurface.hxx>
#include <Geom_RectangularTrimmedSurface.hxx>
#include <memory>

namespace occ {

// The circle every edge of `edges` lies on, if they all lie on one: a loop
// round a hole is one edge or several arcs, wherever the seams of the faces
// beside it happen to fall.
static bool OnOneCircle(const TopoDS_Shape& edges, gp_Circ* circ) {
  bool any = false;
  for (TopExp_Explorer e(edges, TopAbs_EDGE); e.More(); e.Next()) {
    BRepAdaptor_Curve c(TopoDS::Edge(e.Current()));
    if (c.GetType() != GeomAbs_Circle) return false;
    const gp_Circ ci = c.Circle();
    if (any &&
        (ci.Location().Distance(circ->Location()) > 1e-7 ||
         std::abs(ci.Radius() - circ->Radius()) > 1e-7 ||
         std::abs(ci.Axis().Direction().Dot(circ->Axis().Direction())) <
             1 - 1e-12))
      return false;
    *circ = ci;
    any = true;
  }
  return any;
}

// A chamfer round a loop of `face` that is a circle: the cone `g` beside
// `edge`, one of the loop's edges, runs on an axis along the face's outward
// normal `out` to a second circle, where a cylinder on the same axis carries
// on.  Down into the body, that is a countersunk hole's bore or the side of a
// chamfered round end; up out of a hole in the face, a peg standing on it
// with its foot chamfered (`above`).
struct RoundChamfer {
  gp_Pnt top;   // centre of the circle on the face
  double r0;    // its radius
  double rb;    // the cylinder's
  double h;     // how far from the face the cone meets the cylinder
  bool above;   // the cone is on the face's outward side
};

static bool ChamferAroundCircle(
    const TopoDS_Face& face, const TopoDS_Edge& edge, const TopoDS_Face& g,
    const gp_Dir& out,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
    RoundChamfer* ch) {
  BRepAdaptor_Surface gs(g, false);
  if (gs.GetType() != GeomAbs_Cone) return false;
  TopoDS_Shape loop;
  for (TopExp_Explorer w(face, TopAbs_WIRE); w.More() && loop.IsNull();
       w.Next())
    for (TopExp_Explorer e(w.Current(), TopAbs_EDGE); e.More(); e.Next())
      if (e.Current().IsSame(edge)) loop = w.Current();
  gp_Circ top;
  if (loop.IsNull() || !OnOneCircle(loop, &top)) return false;
  const bool hole = !loop.IsSame(BRepTools::OuterWire(face));
  const gp_Ax1 axis = gs.Cone().Axis();
  if (std::abs(axis.Direction().Dot(out)) < 1 - 1e-12) return false;
  if (gp_Lin(axis).Distance(top.Location()) > 1e-7) return false;
  // The cone's other edges, bar its seam, and the cylinder across each.
  TopTools_IndexedMapOfShape onLoop;
  TopExp::MapShapes(loop, TopAbs_EDGE, onLoop);
  BRep_Builder builder;
  TopoDS_Compound far;
  builder.MakeCompound(far);
  double rb = -1;
  for (TopExp_Explorer e(g, TopAbs_EDGE); e.More(); e.Next()) {
    const TopoDS_Edge ge = TopoDS::Edge(e.Current());
    if (onLoop.Contains(ge) || BRep_Tool::IsClosed(ge, g)) continue;
    builder.Add(far, ge);
    const int k = edgeFaces.FindIndex(ge);
    if (k == 0) return false;
    bool wall = false;
    for (const auto& w : edgeFaces(k)) {
      if (w.IsSame(g)) continue;
      BRepAdaptor_Surface ws(TopoDS::Face(w), false);
      if (ws.GetType() != GeomAbs_Cylinder) return false;
      const gp_Cylinder cyl = ws.Cylinder();
      if (std::abs(cyl.Axis().Direction().Dot(out)) < 1 - 1e-12 ||
          gp_Lin(axis).Distance(cyl.Location()) > 1e-7 ||
          (rb >= 0 && std::abs(cyl.Radius() - rb) > 1e-7))
        return false;
      rb = cyl.Radius();
      wall = true;
    }
    if (!wall) return false;
  }
  gp_Circ bottom;
  if (!OnOneCircle(far, &bottom)) return false;
  const double h = gp_Vec(bottom.Location(), top.Location()).Dot(out);
  const bool above = h < 0;
  if (std::abs(h) < 1e-9 || (above && !hole) ||
      gp_Lin(axis).Distance(bottom.Location()) > 1e-7 ||
      std::abs(bottom.Radius() - rb) > 1e-7)
    return false;
  // A countersink narrows into its bore, and a peg's foot up to the peg; a
  // round end's chamfer widens out to its side.
  if (hole ? bottom.Radius() >= top.Radius() : bottom.Radius() <= top.Radius())
    return false;
  *ch = {top.Location(), top.Radius(), bottom.Radius(), std::abs(h), above};
  return true;
}

// Whether offsetting `faces` by `distance` is the same solid as sweeping each
// into a prism: every face flat, and every face beside one either square to
// it, a cylinder along its normal or a chamfer round one of its circles, so
// the side the offset would extend or trim runs along the prism's wall -- or,
// pushing in, leaning over the face at an outside edge sharper than square,
// so the material it bounds stays inside the prism.  Two moving faces that
// meet square overlap in the corner as the offset's do when pushed in at an
// outside edge or pulled out at an inside one; any other pair needs the
// offset to close the corner.  The prism is the sturdier of the two: four
// pocket ceilings pulled down flush with a base's bottom came back from
// BRepOffset as an invalid solid, and as prisms they are filled and unified
// into one bottom face, as Fusion shows it.  And a lid's corner tab, its two
// square legs pushed in under a 45-degree side, came back with the edge
// between that side and the ceiling beside the tab missing, the gap papered
// over by a vertex tolerance of 0.02: it passed BRepCheck and measured
// MORE volume than before the push.
//
// Two more cases take the prisms plus a column along an edge (`columns`: the
// edge swept along `a`, then `b`), fused on pulling and cut pushing.  Two
// moving faces meeting square the other way round leave the d-by-d corner
// between their prisms, which the offset fills (or empties).  And pushing in
// past an unmoved neighbour that leans AWAY from the face, a bore beside a
// keyway's wall, the offset trims the material beyond the edge along the
// neighbour extended, where a prism stops at the edge and leaves a lip; a
// thin column beyond the edge takes that sliver, since all it holds of the
// body is what lies on the neighbour's material side.  A Ryobi bit adapter's
// cross-shaped keyway, cut part way down its bore, needed both: BRepOffset
// widened its 12 walls and, at each wall's top where the bore above the arm
// meets the bore beside it, left out a 0.1 mm step, covered by a 52 um
// vertex tolerance.
// That passed BRepCheck, came apart at the next copy of its geometry (a
// recentring translation), and failed the offset after it.  Either column is
// refused where another face at the edge's end reaches back past it, or a
// third moving face meets there (that corner wants a d-cube).
struct EdgeColumn {
  TopoDS_Edge edge;
  gp_Vec a, b;
};

// The outward normal of `face` at fraction `t` along `edge`, read through the
// edge's curve on the face.
static bool NormalAlongEdge(const TopoDS_Face& face, const TopoDS_Edge& edge,
                            double t, gp_Dir& out) {
  double f, l;
  Handle(Geom2d_Curve) pc = BRep_Tool::CurveOnSurface(edge, face, f, l);
  if (pc.IsNull()) return false;
  const gp_Pnt2d uv = pc->Value(f + (l - f) * t);
  BRepAdaptor_Surface s(face, false);
  gp_Pnt p;
  gp_Vec du, dv;
  s.D1(uv.X(), uv.Y(), p, du, dv);
  gp_Vec n = du.Crossed(dv);
  if (n.Magnitude() < 1e-12) return false;
  if (face.Orientation() == TopAbs_REVERSED) n.Reverse();
  out = gp_Dir(n);
  return true;
}

static bool PrismMatchesOffset(const TopoDS_Shape& shape,
                               const std::vector<TopoDS_Face>& faces,
                               double distance,
                               std::vector<EdgeColumn>* columns) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedDataMapOfShapeListOfShape vertexFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_VERTEX, TopAbs_FACE,
                                vertexFaces);
  TopTools_MapOfShape cornered;
  auto moving = [&](const TopoDS_Shape& f) {
    for (const auto& m : faces)
      if (m.IsSame(f)) return true;
    return false;
  };
  const bool push = distance < 0;
  std::unique_ptr<BRepOffset_Analyse> edges;
  auto edgeIs = [&](const TopoDS_Shape& e, ChFiDS_TypeOfConcavity want) {
    if (!edges) edges = std::make_unique<BRepOffset_Analyse>(shape, 1.0e-4);
    const auto& spans = edges->Type(TopoDS::Edge(e));
    if (spans.IsEmpty()) return false;
    for (const auto& span : spans)
      if (span.Type() != want) return false;
    return true;
  };
  // A column along a straight `edge` between `face` and `g` stops square at
  // the edge's ends; nothing else there may reach back past that, and no
  // third moving face may meet there.
  auto clearEnds = [&](const TopoDS_Edge& edge, const TopoDS_Shape& face,
                       const TopoDS_Shape& g) {
    TopoDS_Vertex v1, v2;
    TopExp::Vertices(edge, v1, v2);
    const gp_Pnt p1 = BRep_Tool::Pnt(v1), p2 = BRep_Tool::Pnt(v2);
    if (p1.Distance(p2) < 1e-9) return false;
    for (int end = 0; end < 2; end++) {
      const TopoDS_Vertex& v = end == 0 ? v1 : v2;
      const gp_Pnt p = end == 0 ? p1 : p2;
      const gp_Dir away(end == 0 ? gp_Vec(p2, p1) : gp_Vec(p1, p2));
      const int k = vertexFaces.FindIndex(v);
      if (k == 0) return false;
      for (const auto& h : vertexFaces(k)) {
        if (h.IsSame(face) || h.IsSame(g)) continue;
        if (moving(h)) return false;
        Bnd_Box box;
        BRepBndLib::Add(h, box, false);
        double x0, y0, z0, x1, y1, z1;
        box.Get(x0, y0, z0, x1, y1, z1);
        for (const double x : {x0, x1})
          for (const double y : {y0, y1})
            for (const double z : {z0, z1})
              if (gp_Vec(p, gp_Pnt(x, y, z)).Dot(gp_Vec(away)) < -1e-6)
                return false;
      }
    }
    return true;
  };
  // Pushing in past an unmoved `g` that leans away from the face: the
  // offset takes the material beyond the edge up to `g` extended, a sliver
  // c/sqrt(1-c2) times the depth wide.  The column is a depth wider again,
  // for g's curvature.  A neighbour nearly parallel to the face is left to
  // the offset.
  auto sliver = [&](const TopoDS_Face& face, const gp_Dir& out,
                    const TopoDS_Edge& edge, const TopoDS_Face& g) {
    if (!push || !edgeIs(edge, ChFiDS_Convex)) return false;
    if (BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line) return false;
    double cMax = -1;
    gp_Dir mid;
    for (const double t : {0.0, 0.5, 1.0}) {
      gp_Dir gn;
      if (!NormalAlongEdge(g, edge, t, gn)) return false;
      cMax = std::max(cMax, gn.Dot(out));
      if (t == 0.5) mid = gn;
      if (gn.Dot(out) <= 1e-9) return false;
    }
    if (cMax > 0.9 || !clearEnds(edge, face, g)) return false;
    const gp_Vec beyond = gp_Vec(mid) - gp_Vec(out) * mid.Dot(out);
    if (beyond.Magnitude() < 1e-9) return false;
    const double w =
        std::abs(distance) * (cMax / std::sqrt(1 - cMax * cMax) + 1);
    columns->push_back({edge, gp_Vec(out) * distance,
                        beyond.Normalized() * w});
    return true;
  };
  for (const auto& face : faces) {
    BRepAdaptor_Surface s(face, false);
    if (s.GetType() != GeomAbs_Plane) return false;
    const gp_Dir n = s.Plane().Axis().Direction();
    const FaceNormal out = ComputeFaceNormal(face);
    if (!out.valid) return false;
    const gp_Dir outDir(out.x, out.y, out.z);
    for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
      const int k = edgeFaces.FindIndex(edge);
      if (k == 0) return false;
      for (const auto& g : edgeFaces(k)) {
        if (g.IsSame(face)) continue;
        BRepAdaptor_Surface gs(TopoDS::Face(g), false);
        if (gs.GetType() == GeomAbs_Plane) {
          const FaceNormal gout = ComputeFaceNormal(TopoDS::Face(g));
          if (!gout.valid) return false;
          const double c =
              out.x * gout.x + out.y * gout.y + out.z * gout.z;
          const bool square = std::abs(c) <= 1e-9;
          if (moving(g)) {
            if (!square) return false;
            if (edgeIs(edge, push ? ChFiDS_Convex : ChFiDS_Concave)) continue;
            if (!edgeIs(edge, push ? ChFiDS_Concave : ChFiDS_Convex) ||
                !clearEnds(edge, face, g))
              return false;
            if (cornered.Add(edge))
              columns->push_back(
                  {edge, gp_Vec(outDir) * distance,
                   gp_Vec(gp_Dir(gout.x, gout.y, gout.z)) * distance});
          } else if (!square &&
                     !(push && c < 0 && edgeIs(edge, ChFiDS_Convex)) &&
                     !sliver(face, outDir, edge, TopoDS::Face(g))) {
            return false;
          }
        } else if (moving(g)) {
          return false;
        } else if (gs.GetType() == GeomAbs_Cylinder &&
                   std::abs(gs.Cylinder().Axis().Direction().Dot(n)) >=
                       1 - 1e-12) {
          continue;
        } else {
          RoundChamfer ch;
          if (!ChamferAroundCircle(face, edge, TopoDS::Face(g), outDir,
                                   edgeFaces, &ch) &&
              !sliver(face, outDir, edge, TopoDS::Face(g)))
            return false;
        }
      }
    }
  }
  return true;
}

// What offsetting `face` by `vec` adds (outward) or takes away (inward): the
// face swept along `vec`, with every chamfer round one of its circles moved
// along with it as a chamfer of the same size -- filled back to the corner
// it was cut from, and cut again where the face ends up.  That is what Fusion
// does: a chess board base's countersinks, its bottom offset down 1 mm, came
// out 1 mm lower and no wider, the bores run on down to meet them.  Widened
// instead, as BRepOffset extends a cone, the base came out 0.068 cm3 short,
// and one countersink broke into a slot beside it, after which BRepOffset
// returned no solid at all.  A peg's chamfered foot goes the same way: a
// Pac-Man tape dispenser's hinge peg, its face offset 0.2 mm towards the
// tip, kept its 1.5 mm chamfer whole in Fusion and lost 0.2 mm of the plain
// peg above it; BRepOffset made two faces elsewhere on the body unorientable.
static TopoDS_Shape OffsetColumn(
    const TopoDS_Face& face, const gp_Vec& vec, const gp_Dir& out,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  BRepPrimAPI_MakePrism prismMk(face, vec, Standard_False, Standard_True);
  prismMk.Build(CancelRange());
  if (!prismMk.IsDone()) throw std::runtime_error("the face would not sweep");
  const TopoDS_Shape prism = prismMk.Shape();
  const gp_Dir dir(vec);
  const double len = vec.Magnitude();
  // What lies between a chamfer's cone and the corner it replaced, with its
  // circle on the face at `top`: air under the face, material over it.
  auto between = [&](const RoundChamfer& ch, const gp_Pnt& top) {
    const gp_Ax2 up(ch.above ? top : top.Translated(gp_Vec(out) * -ch.h), out);
    const TopoDS_Shape cone =
        ch.above ? BRepPrimAPI_MakeCone(up, ch.r0, ch.rb, ch.h).Shape()
                 : BRepPrimAPI_MakeCone(up, ch.rb, ch.r0, ch.h).Shape();
    const TopoDS_Shape cyl = BRepPrimAPI_MakeCylinder(up, ch.rb, ch.h).Shape();
    return ch.rb < ch.r0 ? BRepAlgoAPI_Cut(cone, cyl).Shape()
                         : BRepAlgoAPI_Cut(cyl, cone).Shape();
  };
  // Carried with a pulled face, a chamfer's air is filled where it was and
  // opened where it goes; so is a peg foot's material carried with a pushed
  // one, which the column cuts away.  The other way round, the moved chamfer
  // is simply added to the column: none of the old one lies outside it.
  const bool pull = vec.Dot(gp_Vec(out)) > 0;
  TopTools_ListOfShape fill, minus, plus;
  for (TopExp_Explorer w(face, TopAbs_WIRE); w.More(); w.Next()) {
    TopExp_Explorer e(w.Current(), TopAbs_EDGE);
    if (!e.More()) continue;
    const TopoDS_Edge edge = TopoDS::Edge(e.Current());
    const int k = edgeFaces.FindIndex(edge);
    if (k == 0) continue;
    for (const auto& g : edgeFaces(k)) {
      if (g.IsSame(face)) continue;
      RoundChamfer ch;
      if (!ChamferAroundCircle(face, edge, TopoDS::Face(g), out, edgeFaces,
                               &ch))
        continue;
      // The ring between the circle and the cylinder, swept with the face.
      const gp_Ax2 along(ch.top, dir);
      const TopoDS_Shape wide = BRepPrimAPI_MakeCylinder(
          along, std::max(ch.r0, ch.rb), len).Shape();
      const TopoDS_Shape narrow = BRepPrimAPI_MakeCylinder(
          along, std::min(ch.r0, ch.rb), len).Shape();
      fill.Append(BRepAlgoAPI_Cut(wide, narrow).Shape());
      if (pull != ch.above) {
        fill.Append(between(ch, ch.top));
        minus.Append(between(ch, ch.top.Translated(vec)));
      } else {
        plus.Append(between(ch, ch.top.Translated(vec)));
      }
    }
  }
  if (fill.IsEmpty()) return prism;
  auto run = [](BRepAlgoAPI_BooleanOperation& op, const TopoDS_Shape& a,
                const TopTools_ListOfShape& tools) {
    TopTools_ListOfShape args;
    args.Append(a);
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(1.0e-5);
    op.Build(CancelRange());
    if (!op.IsDone()) throw std::runtime_error("the chamfer would not move");
    return op.Shape();
  };
  // Taking a moved chamfer out of the column takes nothing else: none of
  // it lies in the body as it was (air) or outside it (a peg's foot).
  BRepAlgoAPI_Fuse grow;
  TopoDS_Shape column = run(grow, prism, fill);
  if (!minus.IsEmpty()) {
    BRepAlgoAPI_Cut open;
    column = run(open, column, minus);
  }
  if (!plus.IsEmpty()) {
    BRepAlgoAPI_Fuse add;
    column = run(add, column, plus);
  }
  return column;
}

// BRepOffset rebuilds every face of the body, not only the moved ones, and
// where it meets two spline sides again it can leave a vertex a hair further
// from the new edge than the tolerance it gave it: a Fusion label cog came
// back with two vertices 0.84 and 0.11 um off, BRepCheck called the solid
// invalid, and the offset was refused although it matched Fusion's volume to
// 2e-7.  Widening tolerances to their gaps mends exactly that and nothing
// else -- a missing edge stays invalid -- but it would cover a gap of any
// width, and a lid's 0.28 mm gap was a real defect (PrismMatchesOffset), so a
// mend needing more than 10 um is refused.  Null when it can't be mended.
static TopoDS_Shape WithTolerancesMended(const TopoDS_Shape& shape) {
  // On a copy: the offset may share faces with the stored body it came from.
  TopoDS_Shape s = BRepBuilderAPI_Copy(shape).Shape();
  BRepLib::UpdateTolerances(s, true);
  if (!BRepCheck_Analyzer(s).IsValid()) return TopoDS_Shape();
  const double kMaxGap = 1.0e-3;  // scene units (cm): 10 um
  for (TopExp_Explorer ex(s, TopAbs_VERTEX); ex.More(); ex.Next())
    if (BRep_Tool::Tolerance(TopoDS::Vertex(ex.Current())) > kMaxGap)
      return TopoDS_Shape();
  for (TopExp_Explorer ex(s, TopAbs_EDGE); ex.More(); ex.Next())
    if (BRep_Tool::Tolerance(TopoDS::Edge(ex.Current())) > kMaxGap)
      return TopoDS_Shape();
  return s;
}

// Pushing in a cylinder face that goes all the way round -- a bore widened,
// a boss thinned -- is cutting a ring from the body: r to r + d for a bore,
// r - d to r for a boss, along the face's length.  BRepOffset can't offset
// such a face: a Ryobi bit adapter's bore, one face once the offset of its
// keyway had unified it, failed "could not be offset together".  The ring is
// the offset when every edge of the face is a circle beside a plane square to
// the axis, or a line along the axis beside a face leaning away from it (the
// keyway's walls) that reaches past the ring, so the ring meets only air
// there.  And what it took must be the face's own band, A d (1 + d/2r), plus
// at most a sliver along each line.  The body with the ring cut, or null.
static TopoDS_Shape RingMatchingOffset(const TopoDS_Shape& shape,
                                       const std::vector<TopoDS_Face>& faces,
                                       double distance) {
  if (distance >= 0 || faces.size() != 1) return TopoDS_Shape();
  const TopoDS_Face& face = faces[0];
  BRepAdaptor_Surface s(face, false);
  if (s.GetType() != GeomAbs_Cylinder) return TopoDS_Shape();
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  if (u1 - u0 < 2 * M_PI - 1e-9) return TopoDS_Shape();
  const gp_Ax1 axis = s.Cylinder().Axis();
  const gp_Vec along(axis.Direction());
  const double r = s.Cylinder().Radius(), d = -distance;
  auto radial = [&](const gp_Pnt& p) {
    const gp_Vec rel(axis.Location(), p);
    return rel - along * rel.Dot(along);
  };
  gp_Pnt p;
  gp_Vec du, dv;
  s.D1((u0 + u1) / 2, (v0 + v1) / 2, p, du, dv);
  gp_Vec out = du.Crossed(dv);
  if (face.Orientation() == TopAbs_REVERSED) out.Reverse();
  const bool bore = out.Dot(radial(p)) < 0;
  const double inner = bore ? r : r - d, outer = bore ? r + d : r;
  if (inner < 1e-9) return TopoDS_Shape();

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  std::unique_ptr<BRepOffset_Analyse> analyse;
  double lo = 1e100, hi = -1e100, lines = 0, slope = 0;
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
    if (BRep_Tool::IsClosed(edge, face)) continue;  // the seam
    BRepAdaptor_Curve c(edge);
    for (const double t : {c.FirstParameter(), c.LastParameter()}) {
      const double a = gp_Vec(axis.Location(), c.Value(t)).Dot(along);
      lo = std::min(lo, a);
      hi = std::max(hi, a);
    }
    const int k = edgeFaces.FindIndex(edge);
    if (k == 0) return TopoDS_Shape();
    for (const auto& g : edgeFaces(k)) {
      if (g.IsSame(face)) continue;
      BRepAdaptor_Surface gs(TopoDS::Face(g), false);
      if (c.GetType() == GeomAbs_Circle) {
        if (std::abs(c.Circle().Axis().Direction().Dot(axis.Direction())) <
                1 - 1e-12 ||
            gs.GetType() != GeomAbs_Plane ||
            std::abs(gs.Plane().Axis().Direction().Dot(axis.Direction())) <
                1 - 1e-12)
          return TopoDS_Shape();
      } else if (c.GetType() == GeomAbs_Line &&
                 std::abs(c.Line().Direction().Dot(axis.Direction())) >=
                     1 - 1e-12) {
        if (!analyse)
          analyse = std::make_unique<BRepOffset_Analyse>(shape, 1.0e-4);
        const auto& spans = analyse->Type(edge);
        if (spans.IsEmpty()) return TopoDS_Shape();
        for (const auto& span : spans)
          if (span.Type() != ChFiDS_Convex) return TopoDS_Shape();
        double cMax = 0;
        for (const double t : {0.0, 0.5, 1.0}) {
          gp_Dir fn, gn;
          if (!NormalAlongEdge(face, edge, t, fn) ||
              !NormalAlongEdge(TopoDS::Face(g), edge, t, gn))
            return TopoDS_Shape();
          const double cos = fn.Dot(gn);
          if (cos <= 1e-9 || cos > 0.9) return TopoDS_Shape();
          cMax = std::max(cMax, cos);
        }
        bool reaches = false;
        for (TopExp_Explorer vx(g, TopAbs_VERTEX); vx.More(); vx.Next()) {
          const double rv =
              radial(BRep_Tool::Pnt(TopoDS::Vertex(vx.Current()))).Magnitude();
          if (bore ? rv >= outer + d : rv <= inner - d) reaches = true;
        }
        if (!reaches) return TopoDS_Shape();
        lines += c.LastParameter() - c.FirstParameter();
        slope = std::max(slope, cMax / std::sqrt(1 - cMax * cMax));
      } else {
        return TopoDS_Shape();
      }
    }
  }
  if (hi - lo < 1e-9) return TopoDS_Shape();
  const gp_Ax2 base(axis.Location().Translated(along * lo), axis.Direction());
  const TopoDS_Shape ring =
      BRepAlgoAPI_Cut(BRepPrimAPI_MakeCylinder(base, outer, hi - lo).Shape(),
                      BRepPrimAPI_MakeCylinder(base, inner, hi - lo).Shape())
          .Shape();
  BRepAlgoAPI_Cut cut(shape, ring);
  cut.SetFuzzyValue(1.0e-5);
  cut.Build(CancelRange());
  if (!cut.IsDone()) return TopoDS_Shape();
  GProp_GProps before, after, area;
  BRepGProp::VolumeProperties(shape, before);
  BRepGProp::VolumeProperties(cut.Shape(), after);
  BRepGProp::SurfaceProperties(face, area);
  const double band = area.Mass() * d * (bore ? 1 + d / (2 * r) : 1 - d / (2 * r));
  const double taken = before.Mass() - after.Mass();
  if (taken < band * (1 - 1e-6) ||
      taken > band * (1 + 1e-6) + lines * d * d * (slope + 1))
    return TopoDS_Shape();
  return cut.Shape();
}

// Offsetting faces that aren't flat when every face beside them stands
// square to them and runs straight on along their normals -- a pocket's
// floor on a curved wall, its sides flat or ruled straight out from it (an
// exact emboss leaves such pockets, occ_wrap.cc): what the offset takes away
// or adds is each face thickened by the distance, walls ruled between its
// edges and their offsets (BRepOffset's simple offset).  BRepOffset_MakeOffset
// has to extend the ruled sides itself, and refused the Pac-Man tape
// dispenser's pockets ("could not be offset together", and a broken solid).
// The thickened faces, or none when the neighbours don't allow it.
static std::vector<TopoDS_Shape> FaceSweeps(
    const TopoDS_Shape& shape, const std::vector<TopoDS_Face>& faces,
    double distance) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto moving = [&](const TopoDS_Shape& f) {
    for (const auto& m : faces)
      if (m.IsSame(f)) return true;
    return false;
  };
  // A neighbour runs on along the normal `n` at fraction t of the edge: a
  // plane does whenever it is square, a cylinder or extrusion along n, and
  // a ruled B-spline when its rulings go along n there.
  auto runsOn = [&](const TopoDS_Face& g, const TopoDS_Edge& e, double t,
                    const gp_Dir& n) {
    BRepAdaptor_Surface gs(g, false);
    if (gs.GetType() == GeomAbs_Plane) return true;
    if (gs.GetType() == GeomAbs_Cylinder)
      return gs.Cylinder().Axis().Direction().IsParallel(n, 1e-7);
    if (gs.GetType() == GeomAbs_SurfaceOfExtrusion)
      return gs.Direction().IsParallel(n, 1e-7);
    if (gs.GetType() != GeomAbs_BSplineSurface) return false;
    Handle(Geom_Surface) surf = BRep_Tool::Surface(g);
    Handle(Geom_RectangularTrimmedSurface) trimmed =
        Handle(Geom_RectangularTrimmedSurface)::DownCast(surf);
    if (!trimmed.IsNull()) surf = trimmed->BasisSurface();
    Handle(Geom_BSplineSurface) bs = Handle(Geom_BSplineSurface)::DownCast(surf);
    if (bs.IsNull()) return false;
    double f, l;
    Handle(Geom2d_Curve) pc = BRep_Tool::CurveOnSurface(e, g, f, l);
    if (pc.IsNull()) return false;
    const gp_Pnt2d uv = pc->Value(f + (l - f) * t);
    gp_Pnt p;
    gp_Vec du, dv;
    gs.D1(uv.X(), uv.Y(), p, du, dv);
    for (const auto& [degree, d] :
         {std::pair{bs->UDegree(), du}, std::pair{bs->VDegree(), dv}}) {
      if (degree != 1 || d.Magnitude() < 1e-12) continue;
      if (d.Crossed(gp_Vec(n)).Magnitude() <= 1e-6 * d.Magnitude())
        return true;
    }
    return false;
  };
  std::vector<TopoDS_Shape> out;
  for (const auto& face : faces) {
    for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
      if (BRep_Tool::Degenerated(edge)) continue;
      const int k = edgeFaces.FindIndex(edge);
      if (k == 0) return {};
      for (const auto& g : edgeFaces(k)) {
        if (g.IsSame(face)) continue;
        if (moving(g)) return {};
        for (const double t : {0.0, 0.25, 0.5, 0.75, 1.0}) {
          gp_Dir nf, ng;
          if (!NormalAlongEdge(face, edge, t, nf) ||
              !NormalAlongEdge(TopoDS::Face(g), edge, t, ng) ||
              std::abs(nf.Dot(ng)) > 1e-7 ||
              !runsOn(TopoDS::Face(g), edge, t, nf))
            return {};
        }
      }
    }
    // Which way the simple offset thickens is the face's own normal; the
    // sweep must hold the point the distance takes the face's middle to.
    double u0, u1, v0, v1;
    BRepTools::UVBounds(face, u0, u1, v0, v1);
    BRepAdaptor_Surface fs(face, false);
    gp_Pnt mid;
    gp_Vec du, dv;
    fs.D1((u0 + u1) / 2, (v0 + v1) / 2, mid, du, dv);
    gp_Vec n = du.Crossed(dv);
    if (n.Magnitude() < 1e-12) return {};
    if (face.Orientation() == TopAbs_REVERSED) n.Reverse();
    const gp_Pnt probe = mid.Translated(n.Normalized() * (distance / 2));
    TopoDS_Shape sweep;
    for (const double d : {distance, -distance}) {
      BRepOffsetAPI_MakeThickSolid mk;
      mk.MakeThickSolidBySimple(face, d);
      if (!mk.IsDone()) continue;
      // The simple offset can hand its solid back inside out.
      TopoDS_Shape made = mk.Shape();
      GProp_GProps g;
      BRepGProp::VolumeProperties(made, g, 1e-7);
      if (g.Mass() < 0) made.Reverse();
      BRepClass3d_SolidClassifier inside(made, probe, 1e-7);
      if (inside.State() == TopAbs_IN) {
        sweep = made;
        break;
      }
    }
    if (sweep.IsNull()) return {};
    out.push_back(sweep);
  }
  return out;
}

// One solid's faces offset together by BRepOffset; throws with the reason.
static TopoDS_Shape OffsetSolid(const TopoDS_Shape& shape,
                                const std::vector<TopoDS_Face>& faces,
                                double distance) {
  BRepOffset_MakeOffset offset;
  offset.Initialize(shape, 0.0, 1.0e-5, BRepOffset_Skin, false, false,
                    GeomAbs_Intersection);
  for (const auto& face : faces) offset.SetOffsetOnFace(face, distance);
  offset.MakeOffsetShape(CancelRange());
  if (!offset.IsDone() || offset.Shape().IsNull())
    throw std::runtime_error("the faces could not be offset together");
  TopoDS_Shape moved = offset.Shape();
  // Skin offset of a solid hands back a solid inside a compound, or a
  // shell; push/pull returns a solid like the prism path.
  TopoDS_Shape solid;
  for (TopExp_Explorer ex(moved, TopAbs_SOLID); ex.More(); ex.Next()) {
    solid = ex.Current();
    break;
  }
  // A body with a hole through it comes back as a closed SHELL and no
  // solid.  Stored as it was, it drew and measured like a solid, and every
  // boolean after it refused it (BOPAlgo_AlertBOPNotAllowed: a shell can't
  // be fused with a solid), so the step after it failed instead.
  if (solid.IsNull()) {
    for (TopExp_Explorer ex(moved, TopAbs_SHELL); ex.More(); ex.Next()) {
      if (!BRep_Tool::IsClosed(ex.Current())) continue;
      BRepBuilderAPI_MakeSolid mk(TopoDS::Shell(ex.Current()));
      if (!mk.IsDone()) continue;
      TopoDS_Solid made = mk.Solid();
      BRepLib::OrientClosedSolid(made);
      solid = made;
      break;
    }
  }
  if (solid.IsNull())
    throw std::runtime_error("the offset didn't close into a solid");
  moved = solid;
  // An invalid result looks fine drawn and breaks every boolean after
  // it, which then reads as that later step failing.
  if (!BRepCheck_Analyzer(moved).IsValid()) {
    moved = WithTolerancesMended(moved);
    if (moved.IsNull())
      throw std::runtime_error("the offset came out as a broken solid");
  }
  return moved;
}

// pushPullFaces(id, subGeo, distance[, offset]) → newShapeId
// Moves each selected planar face along its OUTWARD normal by `distance`
// (signed: +pull grows the solid, -push shrinks it).  Each face is swept into
// a feature prism that is fused (pull) or cut (push) from the solid; a final
// ShapeUpgrade_UnifySameDomain welds the resulting coplanar side-wall seams so
// the body stays a clean single solid — the same fuzzy-fuse + unify recipe the
// union path uses to keep abutting geometry valid.
//
// subGeo: { faces?: [{nx,ny,nz,cx?,cy?,cz?}] }.  Edges are ignored — push/pull
// operates on faces only.  `offset` (4th argument) offsets the faces however
// they lie, as Offset Faces does: the faces around them are extended or
// trimmed to meet them, where a prism would stand square off the face.
Val PushPullFaces(Js& js) {
  int id          = js.int32(js[0]);
  Val sg = js[1];
  double distance = js.num(js[2], 0.0);
  const bool asOffset =
      js.argc() > 3 && js.isBoolean(js[3]) && js.boolean(js[3]);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  // No faces, or a zero move — nothing to do; hand back the input unchanged.
  if (spec.faces.empty() || std::abs(distance) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  // 0 = sentinel "no faces matched" — the JS bridge turns this into a
  // descriptive error (same convention as chamfer/fillet).
  if (faces.empty()) return js.makeNumber(0);

  // Faces that don't all face one way -- a bore's wall, a curved region taken
  // whole by curve detection -- can't each be swept along their own normal:
  // pushed, neighbouring prisms diverge and leave wedges of uncut material
  // between them; pulled, they overlap at every seam.  Offset them together
  // instead, so neighbouring faces are extended or trimmed to meet
  // (GeomAbs_Intersection), as a single face's prism does for its sides.
  std::vector<EdgeColumn> columns;
  bool oneWay =
      !asOffset || PrismMatchesOffset(shape, faces, distance, &columns);
  if (oneWay && !asOffset) {
    FaceNormal n0 = ComputeFaceNormal(faces[0]);
    // A stretched body's flat faces are planar B-splines (a per-axis scale is
    // a general transform), and sent to the offset they failed wherever a
    // neighbour was a stretched curve, as a bore's wall is.
    for (const auto& face : faces) {
      BRepAdaptor_Surface s(face, false);
      FaceNormal n = ComputeFaceNormal(face);
      if ((s.GetType() != GeomAbs_Plane &&
           !GeomLib_IsPlanarSurface(BRep_Tool::Surface(face)).IsPlanar()) ||
          !n.valid || !n0.valid ||
          std::abs(n.x - n0.x) + std::abs(n.y - n0.y) + std::abs(n.z - n0.z) >
              1e-6) {
        oneWay = false;
        break;
      }
    }
  }
  const TopoDS_Shape ringCut =
      oneWay ? TopoDS_Shape() : RingMatchingOffset(shape, faces, distance);
  auto offsetTogether = [&]() -> Val {
    try {
      // A body of several solids -- the lumps a cut left, which Fusion names
      // apart -- can't be offset as one: BRepOffset refuses shells that
      // aren't connected (BRepOffset_NotConnectedShell).  Each solid holding
      // a picked face is offset on its own and the others are kept as they
      // are, as MakeShell hollows each solid.
      std::vector<TopoDS_Shape> solids;
      for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next())
        solids.push_back(ex.Current());
      if (solids.size() < 2)
        return js.makeNumber(
            StoreShape(OffsetSolid(shape, faces, distance)));
      BRep_Builder bb;
      TopoDS_Compound out;
      bb.MakeCompound(out);
      for (const auto& solid : solids) {
        TopTools_IndexedMapOfShape own;
        TopExp::MapShapes(solid, TopAbs_FACE, own);
        std::vector<TopoDS_Face> mine;
        for (const auto& face : faces)
          if (own.Contains(face)) mine.push_back(face);
        bb.Add(out, mine.empty() ? solid : OffsetSolid(solid, mine, distance));
      }
      return js.makeNumber(StoreShape(out));
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Push/pull failed — try a smaller distance (") +
          e.what() + ")");
    }
  };
  const std::vector<TopoDS_Shape> sweeps =
      !oneWay && ringCut.IsNull() && asOffset
          ? FaceSweeps(shape, faces, distance)
          : std::vector<TopoDS_Shape>();
  if (!oneWay && ringCut.IsNull() && sweeps.empty()) return offsetTogether();

  const bool pull = distance > 0;
  const Standard_Real kFuzzy = 1.0e-5;
  TopoDS_Shape result = ringCut.IsNull() ? shape : ringCut;
  const std::vector<TopoDS_Face> swept = ringCut.IsNull() && sweeps.empty()
                                            ? faces
                                            : std::vector<TopoDS_Face>();
  if (!sweeps.empty()) {
    // All in one boolean, and only when it moved exactly the sweeps'
    // material: a sweep reaching past the body (a neighbour this didn't
    // see) would leave a lip, so that offset goes to BRepOffset after all.
    TopTools_ListOfShape args, tools;
    args.Append(result);
    double sweptVolume = 0;
    for (const auto& sw : sweeps) {
      tools.Append(sw);
      GProp_GProps g;
      BRepGProp::VolumeProperties(sw, g, 1e-7);
      sweptVolume += std::abs(g.Mass());
    }
    std::unique_ptr<BRepAlgoAPI_BooleanOperation> op;
    if (pull)
      op = std::make_unique<BRepAlgoAPI_Fuse>();
    else
      op = std::make_unique<BRepAlgoAPI_Cut>();
    op->SetArguments(args);
    op->SetTools(tools);
    op->SetFuzzyValue(kFuzzy);
    op->Build(CancelRange());
    GProp_GProps before, after;
    BRepGProp::VolumeProperties(result, before, 1e-7);
    if (op->IsDone()) BRepGProp::VolumeProperties(op->Shape(), after, 1e-7);
    // Each volume is integrated to 1e-7 of itself, the body's too.
    const double moved = after.Mass() - before.Mass();
    if (!op->IsDone() ||
        std::abs(std::abs(moved) - sweptVolume) >
            1e-3 * sweptVolume + 1e-6 * std::abs(before.Mass()) ||
        (moved > 0) != pull)
      return offsetTogether();
    result = op->Shape();
  }
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  if (asOffset)
    TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  try {
    for (const auto& face : swept) {
      FaceNormal n = ComputeFaceNormal(face);
      if (!n.valid) continue;
      // Signed sweep: outward (pull) or inward (push) by |distance|.  The
      // prism is built from the ORIGINAL face geometry; since distinct faces
      // don't overlap, fusing / cutting them onto the running result in any
      // order yields the same solid.
      gp_Vec vec(n.x * distance, n.y * distance, n.z * distance);
      if (vec.Magnitude() < 1e-12) continue;
      TopoDS_Shape prism;
      if (asOffset) {
        prism = OffsetColumn(face, vec, gp_Dir(n.x, n.y, n.z), edgeFaces);
      } else {
        BRepPrimAPI_MakePrism prismMk(face, vec, Standard_False, Standard_True);
        prismMk.Build(CancelRange());
        if (!prismMk.IsDone()) continue;
        prism = prismMk.Shape();
      }
      if (pull) {
        BRepAlgoAPI_Fuse fuse(result, prism);
        fuse.SetFuzzyValue(kFuzzy);
        fuse.Build(CancelRange());
        if (!fuse.IsDone()) throw std::runtime_error("fuse rejected the prism");
        result = fuse.Shape();
      } else {
        BRepAlgoAPI_Cut cut(result, prism);
        cut.SetFuzzyValue(kFuzzy);
        cut.Build(CancelRange());
        if (!cut.IsDone()) throw std::runtime_error("cut rejected the prism");
        result = cut.Shape();
      }
    }
    if (!columns.empty()) {
      TopTools_ListOfShape args, tools;
      args.Append(result);
      for (const auto& col : columns) {
        const TopoDS_Shape strip =
            BRepPrimAPI_MakePrism(col.edge, col.a, Standard_True).Shape();
        tools.Append(BRepPrimAPI_MakePrism(strip, col.b, Standard_True).Shape());
      }
      std::unique_ptr<BRepAlgoAPI_BooleanOperation> op;
      if (pull)
        op = std::make_unique<BRepAlgoAPI_Fuse>();
      else
        op = std::make_unique<BRepAlgoAPI_Cut>();
      op->SetArguments(args);
      op->SetTools(tools);
      op->SetFuzzyValue(kFuzzy);
      op->Build(CancelRange());
      if (!op->IsDone())
        throw std::runtime_error("the corners beside the faces would not move");
      result = op->Shape();
    }
  } catch (const std::exception& e) {
    throw std::runtime_error(
      std::string("Push/pull failed — try a smaller distance or a different "
                  "face (") + e.what() + ")");
  }

  // Weld coplanar seams the fuse/cut left behind.  Fall back to the raw
  // boolean result if unification rejects it (matches the union path).
  if (!asOffset) {
    try {
      ShapeUpgrade_UnifySameDomain unifier(
        result, Standard_True, Standard_True, Standard_True);
      unifier.Build();
      result = unifier.Shape();
    } catch (const std::exception&) {
      // keep the un-unified result
    }
    return js.makeNumber(StoreShape(result));
  }
  // An offset's prisms split the walls of revolution beside them -- a bore
  // in three, where a chamfer round it was filled, swept and cut again.
  // Merged back, a mirrored bore came back invalid, and one whose pieces'
  // seams fell apart became a face going 2 rad past a full turn, which
  // BRepCheck passes and the mesher draws 0.004 cm3 out; so those edges are
  // kept if merging fails.  Each try unifies a COPY: the unifier rewrites
  // the shapes it is given, and the chess board base fell back to a raw
  // result it had already broken, invalid and meshing 0.02 cm3 too big.
  // (UnifyWithinATurn re-unifies the body its first pass rewrote, and on
  // that wide bore handed back a broken solid, so it isn't used here.)
  try {
    ShapeUpgrade_UnifySameDomain unifier(BRepBuilderAPI_Copy(result).Shape(),
                                         Standard_True, Standard_True,
                                         Standard_True);
    unifier.Build();
    bool withinATurn = true;
    for (TopExp_Explorer ex(unifier.Shape(), TopAbs_FACE); ex.More(); ex.Next())
      if (WiderThanATurn(TopoDS::Face(ex.Current()))) withinATurn = false;
    if (withinATurn && BRepCheck_Analyzer(unifier.Shape()).IsValid())
      return js.makeNumber(StoreShape(unifier.Shape()));
  } catch (const std::exception&) {
    // try again keeping the round seams
  }
  try {
    const TopoDS_Shape copy = BRepBuilderAPI_Copy(result).Shape();
    ShapeUpgrade_UnifySameDomain unifier(copy, Standard_True, Standard_True,
                                         Standard_True);
    TopTools_IndexedDataMapOfShapeListOfShape ef;
    TopExp::MapShapesAndAncestors(copy, TopAbs_EDGE, TopAbs_FACE, ef);
    TopTools_MapOfShape keep;
    for (int i = 1; i <= ef.Extent(); i++) {
      TopTools_MapOfShape cones, cylinders;
      for (const auto& f : ef(i)) {
        const GeomAbs_SurfaceType t =
            BRepAdaptor_Surface(TopoDS::Face(f), false).GetType();
        if (t == GeomAbs_Cone) cones.Add(f);
        if (t == GeomAbs_Cylinder) cylinders.Add(f);
      }
      if (cones.Extent() == 2 || cylinders.Extent() == 2)
        keep.Add(ef.FindKey(i));
    }
    unifier.KeepShapes(keep);
    unifier.Build();
    if (BRepCheck_Analyzer(unifier.Shape()).IsValid())
      return js.makeNumber(StoreShape(unifier.Shape()));
  } catch (const std::exception&) {
    // keep the un-unified result
  }
  return js.makeNumber(StoreShape(result));
}

}  // namespace occ
