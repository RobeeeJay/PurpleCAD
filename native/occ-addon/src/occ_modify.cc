#include "occ_core.h"
#include <GeomLib_IsPlanarSurface.hxx>

#include <TopoDS_Iterator.hxx>
#include <TopTools_MapOfShape.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepOffset_Analyse.hxx>
#include <memory>

namespace occ {

// ════════════════════════════════════════════════════════════════════════
// Exported functions — boolean operations
// ════════════════════════════════════════════════════════════════════════

// Does a face's parameter range go further than one period of its surface?
static bool WiderThanATurn(const TopoDS_Face& face) {
  BRepAdaptor_Surface s(face, false);
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  return (s.IsUPeriodic() && u1 - u0 > s.UPeriod() + 1e-6) ||
         (s.IsVPeriodic() && v1 - v0 > s.VPeriod() + 1e-6);
}

// UnifySameDomain, except where unifying merged faces of one periodic surface
// into a face that goes more than a full turn round it.  The Fusion medal's
// ring wall and its backing disc became one cylinder face from 0 to 7.67 rad
// -- the disc's wall, open at the hook, glued to the ring's full turn across
// the period -- and MakeFillet's walk along its rim failed at any radius
// (StripeStatus WalkingFailure).  BRepCheck calls the face valid; nothing but
// a fillet minds.  Those faces are unified again with the edges between them
// kept, so they stay apart, each within a turn.
Unified UnifyWithinATurn(const TopoDS_Shape& body) {
  ShapeUpgrade_UnifySameDomain unifier(body, Standard_True, Standard_True,
                                       Standard_True);
  unifier.Build();
  TopTools_IndexedMapOfShape wide;
  for (TopExp_Explorer ex(unifier.Shape(), TopAbs_FACE); ex.More(); ex.Next())
    if (WiderThanATurn(TopoDS::Face(ex.Current()))) wide.Add(ex.Current());
  if (wide.IsEmpty()) return {unifier.Shape(), unifier.History()};

  // Which wide face each face of the body went into, if any.
  const Handle(BRepTools_History) history = unifier.History();
  auto wideImage = [&](const TopoDS_Shape& f) -> int {
    if (wide.Contains(f)) return wide.FindIndex(f);
    for (const TopoDS_Shape& m : history->Modified(f))
      if (wide.Contains(m)) return wide.FindIndex(m);
    return 0;
  };
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  ShapeUpgrade_UnifySameDomain again(body, Standard_True, Standard_True,
                                     Standard_True);
  for (int i = 1; i <= edgeFaces.Extent(); ++i) {
    const TopTools_ListOfShape& faces = edgeFaces(i);
    if (faces.Extent() != 2 || faces.First().IsSame(faces.Last())) continue;
    const int a = wideImage(faces.First());
    if (a && a == wideImage(faces.Last())) again.KeepShape(edgeFaces.FindKey(i));
  }
  again.Build();
  return {again.Shape(), again.History()};
}

// booleanOp(shapeIds: number[], operation: "union"|"difference"|"intersection")
// → newShapeId
Val BooleanOp(Js& js) {
  Val ids = js[0];
  std::string op  = js.string(js[1]);
  if (js.length(ids) < 2)
    throw std::runtime_error("booleanOp requires at least 2 shape ids");

  // A small fuzzy value lets the fuse weld hairline gaps where independently
  // built solids touch (e.g. several extruded parts that abut) — each prism is
  // built in its own centroid-local frame and transformed back, so shared
  // faces aren't bit-for-bit coincident.  Value is in scene units (1 = 10 mm),
  // i.e. ~1e-4 mm: far above float round-off, far below any real feature.
  const Standard_Real kFuzzy = 1.0e-5;

  // A tool can be a COMPOUND of several solids (a sewn multi-letter emboss
  // stamp).  BRepAlgoAPI_Fuse's two-shape constructor silently DROPS a
  // compound tool (the union comes back as just the body — "missing
  // letters"), so explode compounds into the BOP tools list instead.
  auto appendSolids = [](const TopoDS_Shape& s, TopTools_ListOfShape& into) {
    if (s.ShapeType() == TopAbs_COMPOUND) {
      bool any = false;
      for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next()) {
        into.Append(ex.Current());
        any = true;
      }
      if (any) return;
    }
    into.Append(s);
  };

  TopoDS_Shape result = FetchShape(js.int32(js.at(ids, 0)));
  for (uint32_t i = 1; i < js.length(ids); i++) {
    TopoDS_Shape tool = FetchShape(js.int32(js.at(ids, i)));
    TopTools_ListOfShape args, tools;
    appendSolids(result, args);
    appendSolids(tool, tools);
    if (op == "union") {
      BRepAlgoAPI_Fuse fuse;
      fuse.SetArguments(args);
      fuse.SetTools(tools);
      fuse.SetFuzzyValue(kFuzzy);
      fuse.Build(CancelRange());
      result = fuse.Shape();
    } else if (op == "difference") {
      BRepAlgoAPI_Cut cut;
      cut.SetArguments(args);
      cut.SetTools(tools);
      cut.Build(CancelRange());
      result = cut.Shape();
    } else if (op == "intersection") {
      BRepAlgoAPI_Common common;
      common.SetArguments(args);
      common.SetTools(tools);
      common.Build(CancelRange());
      result = common.Shape();
    } else {
      throw std::runtime_error("unknown boolean operation: " + op);
    }
  }

  // After fusing, the seams where the parts met are left as pairs of coplanar
  // faces split by sliver edges — exactly what a later chamfer/fillet chokes
  // on ("geometry rejected the operation").  Unify the same-domain faces/edges
  // so the body has clean single faces.  Only for union (the case that creates
  // those internal seams); fall back to the raw result if unification rejects.
  // A build that was cancelled (or failed) leaves an empty shape.  Returning
  // its id as a result let a caller go on to mesh it, which faulted and took
  // the app down; 0 is the "no result" every caller already handles.
  if (result.IsNull()) return js.makeNumber(0);
  if (op == "union") {
    try {
      result = UnifyWithinATurn(result).shape;
    } catch (const std::exception&) {
      // keep the un-unified fuse result
    }
  }
  return js.makeNumber(StoreShape(result));
}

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
// normal `out`, down into the body to a second circle, where a cylinder on
// the same axis carries on -- a countersunk hole's bore, or the side of a
// chamfered round end.
struct RoundChamfer {
  gp_Pnt top;   // centre of the circle on the face
  double r0;    // its radius
  double rb;    // the cylinder's
  double h;     // how far below the face the cone meets the cylinder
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
  if (h < 1e-9 || gp_Lin(axis).Distance(bottom.Location()) > 1e-7 ||
      std::abs(bottom.Radius() - rb) > 1e-7)
    return false;
  // A countersink narrows into its bore; a round end's chamfer widens out
  // to its side.
  if (hole ? bottom.Radius() >= top.Radius() : bottom.Radius() <= top.Radius())
    return false;
  *ch = {top.Location(), top.Radius(), bottom.Radius(), h};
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
// returned no solid at all.
static TopoDS_Shape OffsetColumn(
    const TopoDS_Face& face, const gp_Vec& vec, const gp_Dir& out,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  BRepPrimAPI_MakePrism prismMk(face, vec, Standard_False, Standard_True);
  prismMk.Build(CancelRange());
  if (!prismMk.IsDone()) throw std::runtime_error("the face would not sweep");
  const TopoDS_Shape prism = prismMk.Shape();
  const gp_Dir dir(vec);
  const double len = vec.Magnitude();
  // What a chamfer took off, between its cone and the corner it replaced,
  // with its circle on the face at `top`.
  auto cutAway = [&](const RoundChamfer& ch, const gp_Pnt& top) {
    const gp_Ax2 up(top.Translated(gp_Vec(out) * -ch.h), out);
    const TopoDS_Shape cone =
        BRepPrimAPI_MakeCone(up, ch.rb, ch.r0, ch.h).Shape();
    const TopoDS_Shape cyl = BRepPrimAPI_MakeCylinder(up, ch.rb, ch.h).Shape();
    return ch.rb < ch.r0 ? BRepAlgoAPI_Cut(cone, cyl).Shape()
                         : BRepAlgoAPI_Cut(cyl, cone).Shape();
  };
  TopTools_ListOfShape fill, moved;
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
      moved.Append(cutAway(ch, ch.top.Translated(vec)));
      if (vec.Dot(gp_Vec(out)) > 0) fill.Append(cutAway(ch, ch.top));
    }
  }
  if (moved.IsEmpty()) return prism;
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
  if (vec.Dot(gp_Vec(out)) > 0) {
    // Pulled out: the old chamfers filled, the moved ones left open.  None
    // of a moved chamfer lies in the body as it was, so taking it out of
    // what is added takes nothing else.
    BRepAlgoAPI_Fuse grow;
    const TopoDS_Shape column = run(grow, prism, fill);
    BRepAlgoAPI_Cut open;
    return run(open, column, moved);
  }
  // Pushed in: the moved chamfers cut too.  Each old one lies inside the
  // prism or its moved self, so nothing of it is left to fill.
  for (const auto& m : moved) fill.Append(m);
  BRepAlgoAPI_Fuse cutter;
  return run(cutter, prism, fill);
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
  if (!oneWay && ringCut.IsNull()) {
    try {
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
      return js.makeNumber(StoreShape(moved));
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Push/pull failed — try a smaller distance (") +
          e.what() + ")");
    }
  }

  const bool pull = distance > 0;
  const Standard_Real kFuzzy = 1.0e-5;
  TopoDS_Shape result = ringCut.IsNull() ? shape : ringCut;
  const std::vector<TopoDS_Face> swept =
      ringCut.IsNull() ? faces : std::vector<TopoDS_Face>();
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

// draftFaces(id, neutral{nx,ny,nz,cx,cy,cz}, subGeo, angleRad) → newShapeId
// Applies a draft (taper) to each selected face, pivoting it about its
// intersection with the NEUTRAL plane (the picked main face's plane) by
// `angleRad` along the pull direction (= the main face's normal).  Used for
// mould/cast draft.  0 = sentinel "operation rejected".
Val DraftFaces(Js& js) {
  int id               = js.int32(js[0]);
  Val neutral = js[1];
  Val sg      = js[2];
  double angle         = js.num(js[3], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  if (spec.faces.empty() || std::abs(angle) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  double nx = js.num(js.get(neutral, "nx")), ny = js.num(js.get(neutral, "ny")),
         nz = js.num(js.get(neutral, "nz"));
  double cx = js.num(js.get(neutral, "cx")), cy = js.num(js.get(neutral, "cy")),
         cz = js.num(js.get(neutral, "cz"));
  gp_Vec nv(nx, ny, nz);
  if (nv.Magnitude() < 1e-9) return js.makeNumber(0);
  gp_Dir pullDir(nv);
  gp_Pln neutralPlane(gp_Pnt(cx, cy, cz), pullDir);

  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  if (faces.empty()) return js.makeNumber(0);

  try {
    BRepOffsetAPI_DraftAngle draft(shape);
    bool any = false;
    for (const auto& face : faces) {
      draft.Add(face, pullDir, angle, neutralPlane);
      if (draft.AddDone()) any = true;
      else draft.Remove(face);  // skip a face the draft can't take
    }
    if (!any) return js.makeNumber(0);
    draft.Build(CancelRange());
    if (!draft.IsDone()) return js.makeNumber(0);
    return js.makeNumber(StoreNamedSolid(draft.Shape(),
                        PropagateFaceNames(draft, draft.Shape(), rec.faces)));
  } catch (const std::exception& e) {
    throw std::runtime_error(
      std::string("Draft failed — try a smaller angle or a different face (") +
      e.what() + ")");
  }
}

// `s` with each shell's faces in a fixed order, by centroid and then area:
// the same faces, sharing the same edges, only listed differently.  OCC
// hashes a shape by its address and its offset walks maps of shapes, so the
// same body shelled twice came back in a different face order almost every
// time, and a fillet on the result follows the order (three different meshes
// from four recalcs of the Pi 3 lid).
static TopoDS_Shape InFixedFaceOrder(const TopoDS_Shape& s) {
  BRep_Builder builder;
  TopoDS_Shape out;
  if (s.ShapeType() == TopAbs_SHELL) {
    TopoDS_Shell shell;
    builder.MakeShell(shell);
    out = shell;
  } else if (s.ShapeType() == TopAbs_SOLID) {
    TopoDS_Solid solid;
    builder.MakeSolid(solid);
    out = solid;
  } else if (s.ShapeType() == TopAbs_COMPOUND) {
    TopoDS_Compound all;
    builder.MakeCompound(all);
    out = all;
  } else {
    return s;
  }
  struct Keyed {
    double key[4];
    TopoDS_Shape shape;
  };
  std::vector<Keyed> kids;
  for (TopoDS_Iterator it(s, false, false); it.More(); it.Next()) {
    Keyed k{{0, 0, 0, 0}, it.Value()};
    if (s.ShapeType() == TopAbs_SHELL) {
      GProp_GProps props;
      BRepGProp::SurfaceProperties(it.Value(), props);
      const gp_Pnt c = props.CentreOfMass();
      k = {{c.X(), c.Y(), c.Z(), props.Mass()}, it.Value()};
    } else {
      k.shape = InFixedFaceOrder(it.Value());
    }
    kids.push_back(k);
  }
  if (s.ShapeType() == TopAbs_SHELL)
    std::stable_sort(kids.begin(), kids.end(), [](const Keyed& a, const Keyed& b) {
      for (int i = 0; i < 4; i++)
        if (std::abs(a.key[i] - b.key[i]) > 1e-7) return a.key[i] < b.key[i];
      return a.shape.Orientation() < b.shape.Orientation();
    });
  for (const auto& k : kids) builder.Add(out, k.shape);
  out.Closed(s.Closed());
  out.Orientable(s.Orientable());
  out.Orientation(s.Orientation());
  out.Location(s.Location());
  return out;
}

// MakeShell(shapeId, thickness, subGeo?) → hollow the solid inward by
// |thickness|.  With no faces in subGeo the result is a closed hollow; the
// faces it names (picked like draft's: normal + point, or a persistent name)
// are removed instead, leaving the shell open there -- a tray, a box with no
// lid.  0 = sentinel "operation rejected" — the JS bridge turns it into an
// error.
//
// Each SOLID is hollowed on its own.  A union comes back from OCC as a
// COMPOUND (even with one solid in it), and the offset of a compound is a bare
// shell with no solid, so cutting it out failed and every thickness was
// refused -- every extrudeUnion body hit this.
Val MakeShell(Js& js) {
  int id           = js.int32(js[0]);
  double thickness = js.num(js[1], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  if (std::abs(thickness) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  std::vector<TopoDS_Face> open;
  if (js.argc() > 2 && !js.isUndefined(js[2]) && !js.isNull(js[2])) {
    EdgeFaceSpec spec = ParseSubGeo(js, js[2]);
    if (!spec.faces.empty()) {
      open = SelectSubGeoFaces(shape, spec, &rec.faces);
      // Faces were asked for and none matched: a closed hollow instead would
      // look like success while ignoring the pick.
      if (open.empty()) return js.makeNumber(0);
    }
  }

  // Removing faces: MakeThickSolid offsets the remaining faces inward and
  // leaves the removed ones open.  Faces are given per solid, since a union
  // arrives as a compound (see below).
  auto openShell = [&](const TopoDS_Shape& solid,
                       const NCollection_List<TopoDS_Shape>& closing)
      -> TopoDS_Shape {
    try {
      BRepOffsetAPI_MakeThickSolid thick;
      thick.MakeThickSolidByJoin(solid, closing, -std::abs(thickness), 1e-3,
                                 BRepOffset_Skin, false, false, GeomAbs_Arc,
                                 false, CancelRange());
      if (!thick.IsDone()) return TopoDS_Shape();
      return thick.Shape();
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Shell failed — try a thinner wall or another face (") +
          e.what() + ")");
    }
  };

  // Closed hollow with a wall of |thickness|: offset every face inward to get
  // the inner void solid, then cut it from the original.  (MakeThickSolid's
  // join/simple paths need a face to remove or an open shell; this works on
  // any closed solid with no face selection.)
  auto hollow = [&](const TopoDS_Shape& solid) -> TopoDS_Shape {
    TopoDS_Shape inner;
    try {
      BRepOffsetAPI_MakeOffsetShape off;
      off.PerformByJoin(solid, -std::abs(thickness), 1e-3);
      if (!off.IsDone()) return TopoDS_Shape();
      inner = off.Shape();
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Shell failed — try a smaller thickness (") + e.what() +
          ")");
    }
    if (inner.IsNull()) return TopoDS_Shape();

    BRepAlgoAPI_Cut cut(solid, inner);
    cut.SetFuzzyValue(1.0e-5);
    cut.Build(CancelRange());
    if (!cut.IsDone()) return TopoDS_Shape();
    return cut.Shape();
  };

  std::vector<TopoDS_Shape> pieces;
  for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next()) {
    NCollection_List<TopoDS_Shape> closing;
    TopTools_IndexedMapOfShape own;
    TopExp::MapShapes(ex.Current(), TopAbs_FACE, own);
    for (const auto& f : open)
      if (own.Contains(f)) closing.Append(f);
    TopoDS_Shape piece =
        closing.IsEmpty() ? hollow(ex.Current()) : openShell(ex.Current(), closing);
    if (piece.IsNull()) return js.makeNumber(0);
    // A shell always removes material.  MakeThickSolid can report IsDone and
    // return the solid untouched (opening a small ledge face of a cut body),
    // which would be committed as a "shell" that did nothing.
    GProp_GProps was, now;
    BRepGProp::VolumeProperties(ex.Current(), was);
    BRepGProp::VolumeProperties(piece, now);
    if (std::abs(was.Mass()) - std::abs(now.Mass()) <
        1e-6 * std::abs(was.Mass()))
      return js.makeNumber(0);
    pieces.push_back(InFixedFaceOrder(piece));
  }
  if (pieces.empty()) return js.makeNumber(0);
  if (pieces.size() == 1) return js.makeNumber(StoreShape(pieces[0]));

  TopoDS_Compound all;
  BRep_Builder builder;
  builder.MakeCompound(all);
  for (const auto& piece : pieces) builder.Add(all, piece);
  return js.makeNumber(StoreShape(all));
}

// Build the helical thread groove solid for an internal (tapped) hole: an ISO
// 60° V profile swept along a helix on the bore wall.  Returns a null shape on
// failure so the caller can fall back to a plain bore.
static TopoDS_Shape BuildThreadGroove(
    const gp_Pnt& start, const gp_Dir& axisDir,
    double minR, double majR, double pitch, double length) {
  try {
    if (pitch < 1e-6 || majR <= minR) return TopoDS_Shape();
    gp_Ax3 cylAx(start, axisDir);
    Handle(Geom_CylindricalSurface) surf = new Geom_CylindricalSurface(cylAx, minR);
    const double TWO_PI = 2.0 * M_PI;
    // Cover the bore length plus an extra turn each end so the groove runs out
    // cleanly past the cut faces.  The caller offsets `start` into the part by
    // one pitch so this lead-in lands on the entry face, not above it.
    double vEnd = length + 2.0 * pitch;
    double uEnd = (vEnd / pitch) * TWO_PI;
    // Straight line in (u = angle, v = height) param space → a helix in 3D.
    // Bind Value()'s Handle(Geom2d_TrimmedCurve) to its own name before the
    // upcast: gcc rejects copy-initialising a Handle(Geom2d_Curve) directly
    // from the returned handle ("conversion to non-scalar type requested"),
    // though it accepts the identical upcast from a named handle.  clang
    // accepts both, so writing it the short way builds on macOS and breaks
    // the Linux build only.
    Handle(Geom2d_TrimmedCurve) segTrimmed =
      GCE2d_MakeSegment(gp_Pnt2d(0.0, -pitch), gp_Pnt2d(uEnd, vEnd - pitch))
        .Value();
    Handle(Geom2d_Curve) seg = segTrimmed;
    TopoDS_Edge helixE = BRepBuilderAPI_MakeEdge(seg, surf);
    BRepLib::BuildCurves3d(helixE);
    TopoDS_Wire helixW = BRepBuilderAPI_MakeWire(helixE);

    // Triangular V profile in the axial plane at the helix start, base on the
    // bore wall (minR) and apex outward at majR.
    gp_Dir xdir = cylAx.XDirection();
    gp_Vec vx(xdir), vz(axisDir);
    double axialHalf = (majR - minR) * 0.5774; // tan(30°) for a 60° thread
    gp_Pnt base(start.XYZ() + (minR * vx).XYZ());
    gp_Pnt pTop(base.XYZ() + (axialHalf * vz).XYZ());
    gp_Pnt pBot(base.XYZ() + (-axialHalf * vz).XYZ());
    gp_Pnt pApex(start.XYZ() + (majR * vx).XYZ());
    BRepBuilderAPI_MakePolygon poly(pTop, pApex, pBot, Standard_True);
    if (!poly.IsDone()) return TopoDS_Shape();
    TopoDS_Wire profile = poly.Wire();

    BRepOffsetAPI_MakePipeShell pipe(helixW);
    pipe.Add(profile);
    pipe.SetMode(Standard_True); // Frenet frame — stable on a constant helix
    pipe.Build(CancelRange());
    if (!pipe.IsDone()) return TopoDS_Shape();
    if (!pipe.MakeSolid()) return TopoDS_Shape();
    return pipe.Shape();
  } catch (const std::exception&) {
    return TopoDS_Shape();
  }
}

// MakeHole(px,py,pz, dx,dy,dz, length, diameter, tolerance) → a plain bore
// cylinder (the hole's negative volume) drilled from (p) along (d).  For a
// threaded hole the caller passes the MINOR diameter here and cuts MakeThread's
// groove as a second step (separate cuts are far more robust than fusing a
// helical solid).  `tolerance` adds radial clearance.
Val MakeHole(Js& js) {
  double px = js.num(js[0], 0.0), py = js.num(js[1], 0.0),
         pz = js.num(js[2], 0.0);
  double dx = js.num(js[3], 0.0), dy = js.num(js[4], -1.0),
         dz = js.num(js[5], 0.0);
  double length    = js.num(js[6], 1.0);
  double diameter  = js.num(js[7], 0.5);
  double tolerance = js.num(js[8], 0.0);

  if (length <= 1e-7 || diameter <= 1e-7) return js.makeNumber(0);
  gp_Vec dv(dx, dy, dz);
  if (dv.Magnitude() < 1e-9) return js.makeNumber(0);
  gp_Ax2 ax(gp_Pnt(px, py, pz), gp_Dir(dv));
  BRepPrimAPI_MakeCylinder cyl(ax, diameter / 2.0 + tolerance, length);
  cyl.Build(CancelRange());
  if (!cyl.IsDone()) return js.makeNumber(0);
  return js.makeNumber(StoreShape(cyl.Shape()));
}

// MakeThread(px,py,pz, dx,dy,dz, length, majorDia, pitch, tolerance) → the ISO
// internal thread groove solid (cut as a second tool after the bore).  Returns
// 0 when the helical sweep can't be built, so the caller just leaves a plain
// bore.  Crests at the minor radius, roots at majorDia/2.
Val MakeThread(Js& js) {
  double px = js.num(js[0], 0.0), py = js.num(js[1], 0.0),
         pz = js.num(js[2], 0.0);
  double dx = js.num(js[3], 0.0), dy = js.num(js[4], -1.0),
         dz = js.num(js[5], 0.0);
  double length    = js.num(js[6], 1.0);
  double majorDia  = js.num(js[7], 0.6);
  double pitch     = js.num(js[8], 0.1);
  double tolerance = js.num(js[9], 0.0);

  gp_Vec dv(dx, dy, dz);
  if (dv.Magnitude() < 1e-9 || pitch <= 1e-6) return js.makeNumber(0);
  gp_Dir axisDir(dv);
  gp_Pnt start(px, py, pz);
  double majR = majorDia / 2.0 + tolerance;
  double minR = majR - 0.5413 * pitch;
  if (minR < 1e-4) return js.makeNumber(0);
  TopoDS_Shape groove =
    BuildThreadGroove(start, axisDir, minR, majR, pitch, length);
  if (groove.IsNull()) return js.makeNumber(0);
  return js.makeNumber(StoreShape(groove));
}

// enrichSubGeo(shapeId, subGeo) → subGeo with each edge's two adjacent face
// normals resolved (n1, n2).  Called once at chamfer/fillet creation — when
// the stored endpoint coordinates still line up with the (pre-resize) shape —
// so later regens can re-find the edge by its resize-invariant normals after
// a parametric resize moves the endpoints.  Edges that already carry normals
// pass through untouched; faces are returned unchanged.
Val EnrichSubGeo(Js& js) {
  int id = js.int32(js[0]);
  Val sg = js[1];
  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec = ParseSubGeo(js, sg);

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaceMap;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaceMap);

  Val outEdges = js.makeArray(static_cast<uint32_t>(spec.edges.size()));
  for (size_t i = 0; i < spec.edges.size(); i++) {
    const auto& ep = spec.edges[i];
    Val eo = js.makeObject();
    js.set(eo, "ax", ep.ax); js.set(eo, "ay", ep.ay); js.set(eo, "az", ep.az);
    js.set(eo, "bx", ep.bx); js.set(eo, "by", ep.by); js.set(eo, "bz", ep.bz);

    // Stamp the persistent edge name (its adjacent face-pair) so a later regen
    // resolves the rim by name — robust to a re-tessellation that moves the
    // endpoints.  The picked coords come from the DISPLAY mesh, whose
    // tessellation may differ from this OCC solid, so match tolerantly:
    // exact endpoints first, then midpoint-on-segment (same as the regen
    // selector), before naming the edge from rec.edges.
    if (ep.name.empty() && !rec.edges.empty()) {
      TopoDS_Shape hit;
      for (TopExp_Explorer ee(shape, TopAbs_EDGE); ee.More(); ee.Next()) {
        if (EdgeMatchesEndpoints(TopoDS::Edge(ee.Current()),
                                 {ep.ax, ep.ay, ep.az},
                                 {ep.bx, ep.by, ep.bz})) {
          hit = ee.Current();
          break;
        }
      }
      if (hit.IsNull()) {
        for (TopExp_Explorer ee(shape, TopAbs_EDGE); ee.More(); ee.Next()) {
          if (EdgeMidpointOnSegment(TopoDS::Edge(ee.Current()),
                                    {ep.ax, ep.ay, ep.az},
                                    {ep.bx, ep.by, ep.bz}, 0.05)) {
            hit = ee.Current();
            break;
          }
        }
      }
      if (!hit.IsNull())
        for (const auto& kv : rec.edges)
          if (kv.second.IsSame(hit)) {
            js.set(eo, "name", js.makeString(kv.first));
            break;
          }
    } else if (!ep.name.empty()) {
      js.set(eo, "name", js.makeString(ep.name));
    }

    double n1[3], n2[3];
    bool have = false;
    if (ep.hasNormals) {
      n1[0] = ep.n1x; n1[1] = ep.n1y; n1[2] = ep.n1z;
      n2[0] = ep.n2x; n2[1] = ep.n2y; n2[2] = ep.n2z;
      have = true;
    } else {
      TopExp_Explorer eexp(shape, TopAbs_EDGE);
      for (; eexp.More(); eexp.Next()) {
        TopoDS_Edge edge = TopoDS::Edge(eexp.Current());
        if (EdgeMatchesEndpoints(edge, {ep.ax, ep.ay, ep.az},
                                 {ep.bx, ep.by, ep.bz})) {
          auto norms = EdgeAdjacentNormals(edge, edgeFaceMap);
          if (norms.size() >= 2) {
            n1[0] = norms[0].x; n1[1] = norms[0].y; n1[2] = norms[0].z;
            n2[0] = norms[1].x; n2[1] = norms[1].y; n2[2] = norms[1].z;
            have = true;
          }
          break;
        }
      }
    }
    if (have) {
      Val a1 = js.makeArray(3);
      Val a2 = js.makeArray(3);
      for (int k = 0; k < 3; k++) {
        js.setAt(a1, uint32_t(k), js.makeNumber(n1[k]));
        js.setAt(a2, uint32_t(k), js.makeNumber(n2[k]));
      }
      js.set(eo, "n1", a1);
      js.set(eo, "n2", a2);
    }
    js.setAt(outEdges, uint32_t(i), eo);
  }

  // Faces: pass through unchanged, but stamp each with the persistent NAME of
  // the face it currently selects, so later regens resolve it by name instead
  // of coordinates.  Resolve the pick to a face (coord/normal), then match it
  // to a named face by identity (IsSame).
  Val outFaces;
  if (js.has(sg, "faces") && js.isArray(js.get(sg, "faces"))) {
    Val inFaces = js.get(sg, "faces");
    outFaces = js.makeArray(js.length(inFaces));
    for (uint32_t i = 0; i < js.length(inFaces) && i < spec.faces.size(); i++) {
      Val fo = js.at(inFaces, i);
      if (spec.faces[i].name.empty()) {
        EdgeFaceSpec one;
        one.faces.push_back(spec.faces[i]);
        auto sel = SelectSubGeoFaces(shape, one);
        if (!sel.empty()) {
          for (const auto& kv : rec.faces) {
            if (kv.second.IsSame(sel[0])) {
              js.set(fo, "name", js.makeString(kv.first));
              break;
            }
          }
        }
      }
      js.setAt(outFaces, i, fo);
    }
  } else {
    outFaces = js.makeArray(0);
  }

  Val out = js.makeObject();
  js.set(out, "edges", outEdges);
  js.set(out, "faces", outFaces);
  return out;
}

}  // namespace occ
