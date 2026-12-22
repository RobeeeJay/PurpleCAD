// Offset Faces where the push/pull prism is the offset: when sweeping each
// face into a prism, with columns along some edges, makes the same solid as
// offsetting them together, and the chamfers round a face's circles that are
// carried along with it.  Split out of occ_pushpull.cc.
#include "occ_core.h"
#include <TopTools_MapOfShape.hxx>
#include <BRepOffset_Analyse.hxx>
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

// The outward normal of `face` at fraction `t` along `edge`, read through the
// edge's curve on the face.
bool NormalAlongEdge(const TopoDS_Face& face, const TopoDS_Edge& edge,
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
bool PrismMatchesOffset(const TopoDS_Shape& shape,
                        const std::vector<TopoDS_Face>& faces, double distance,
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
TopoDS_Shape OffsetColumn(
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

}  // namespace occ
