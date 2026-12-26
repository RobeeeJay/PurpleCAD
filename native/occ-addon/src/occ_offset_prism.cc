// Offset Faces where the push/pull prism is the offset: when sweeping each
// face into a prism, with columns along some edges, makes the same solid as
// offsetting them together, and the chamfers round a face's circles that are
// carried along with it.  Split out of occ_pushpull.cc.
#include "occ_core.h"
#include <TopTools_MapOfShape.hxx>
#include <BRepOffset_Analyse.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <cmath>
#include <ElCLib.hxx>
#include <ElSLib.hxx>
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

bool SameCylinder(const gp_Cylinder& a, const gp_Cylinder& b) {
  return std::abs(a.Radius() - b.Radius()) < 1e-7 &&
         a.Axis().Direction().IsParallel(b.Axis().Direction(), 1e-9) &&
         gp_Lin(a.Axis()).Distance(b.Location()) < 1e-7;
}

// Pushing in a cylinder face -- a bore widened, a boss thinned -- is cutting
// a band from the body: r to r + d for a bore, r - d to r for a boss, along
// the face's length and round as far as it goes.  BRepOffset can't offset
// such a face when it goes all the way round (a Ryobi bit adapter's bore, one
// face once the offset of its keyway had unified it, failed "could not be
// offset together"), nor the quarter-round grooves in a Raspberry Pi case.
// Round its ends the face has to meet something turning on its own axis, a
// plane square to it or a cone, whose line the band's end follows.  Along its
// length it can meet a face leaning over it, which holds all there is to
// take; one leaning away (the adapter's keyway) that reaches past the band,
// so that the band meets only air there and is made that sliver wider; or a
// flat face tangent to it that moves with it.
CylinderBand BandUnderCylinder(const TopoDS_Shape& shape,
                               const std::vector<TopoDS_Face>& faces,
                               size_t which, double distance) {
  const TopoDS_Face& face = faces[which];
  BRepAdaptor_Surface s(face, false);
  if (distance >= 0 || s.GetType() != GeomAbs_Cylinder) return {};
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  const bool whole = u1 - u0 >= 2 * M_PI - 1e-9;
  const gp_Cylinder cylinder = s.Cylinder();
  const gp_Ax1 axis = cylinder.Axis();
  const gp_Vec along(axis.Direction());
  const double r = cylinder.Radius(), d = -distance;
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
  const double far = bore ? r + d : r - d;
  if (far < 1e-9) return {};

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  std::unique_ptr<BRepOffset_Analyse> analyse;
  // Each end's place along the axis, and how far along it is at `far`.
  double lo = 1e100, hi = -1e100, loRun = 0, hiRun = 0;
  double lines = 0, slope = 0, wide[2] = {0, 0};
  int ended[2] = {0, 0};
  for (int pass = 0; pass < 2; pass++) {
    for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
      if (BRep_Tool::IsClosed(edge, face)) continue;  // the seam
      BRepAdaptor_Curve c(edge);
      const double at =
          gp_Vec(axis.Location(), c.Value(c.FirstParameter())).Dot(along);
      if (pass == 0) {
        for (const double t : {c.FirstParameter(), c.LastParameter()}) {
          const double a = gp_Vec(axis.Location(), c.Value(t)).Dot(along);
          lo = std::min(lo, a);
          hi = std::max(hi, a);
        }
        continue;
      }
      const int k = edgeFaces.FindIndex(edge);
      if (k == 0) return {};
      for (const auto& g : edgeFaces(k)) {
        if (g.IsSame(face)) continue;
        bool moves = false;
        for (const auto& m : faces) moves = moves || m.IsSame(g);
        BRepAdaptor_Surface gs(TopoDS::Face(g), false);
        // The rest of the same wall, past a seam: its own band meets this one.
        if (moves && gs.GetType() == GeomAbs_Cylinder &&
            SameCylinder(cylinder, gs.Cylinder()))
          continue;
        if (c.GetType() == GeomAbs_Circle) {
          if (moves || std::abs(c.Circle().Axis().Direction().Dot(
                           axis.Direction())) < 1 - 1e-12)
            return {};
          double run = 0;
          if (gs.GetType() == GeomAbs_Cone) {
            const gp_Cone cone = gs.Cone();
            const gp_Dir ca = cone.Axis().Direction();
            const double cos = ca.Dot(axis.Direction());
            if (std::abs(cos) < 1 - 1e-12 ||
                gp_Lin(axis).Distance(cone.Location()) > 1e-7 ||
                std::abs(std::tan(cone.SemiAngle())) < 1e-6)
              return {};
            // The cone's radius grows by tan(its half angle) along its axis;
            // past the edge it has to be there still, or be run on.
            run = (far - r) / std::tan(cone.SemiAngle()) * (cos > 0 ? 1 : -1);
          } else if (gs.GetType() != GeomAbs_Plane ||
                     std::abs(gs.Plane().Axis().Direction().Dot(
                         axis.Direction())) < 1 - 1e-12) {
            return {};
          }
          double& end = at < (lo + hi) / 2 ? loRun : hiRun;
          if (std::abs(at - (at < (lo + hi) / 2 ? lo : hi)) > 1e-7) {
            // Part way along, as at the floor of a keyway: flat, it bounds
            // the band just as it is.
            if (run != 0) return {};
            continue;
          }
          if (ended[at < (lo + hi) / 2 ? 0 : 1]++ && std::abs(end - run) > 1e-9)
            return {};
          end = run;
        } else if (c.GetType() == GeomAbs_Line &&
                   std::abs(c.Line().Direction().Dot(axis.Direction())) >=
                       1 - 1e-12) {
          if (!analyse)
            analyse = std::make_unique<BRepOffset_Analyse>(shape, 1.0e-4);
          const auto& spans = analyse->Type(edge);
          if (spans.IsEmpty()) return {};
          bool convex = true, tangent = true;
          for (const auto& span : spans) {
            convex = convex && span.Type() == ChFiDS_Convex;
            tangent = tangent && span.Type() == ChFiDS_Tangential;
          }
          if (moves) {
            if (!tangent || gs.GetType() != GeomAbs_Plane) return {};
            continue;
          }
          if (!convex) return {};
          double cMax = -1;
          for (const double t : {0.0, 0.5, 1.0}) {
            gp_Dir fn, gn;
            if (!NormalAlongEdge(face, edge, t, fn) ||
                !NormalAlongEdge(TopoDS::Face(g), edge, t, gn))
              return {};
            cMax = std::max(cMax, fn.Dot(gn));
          }
          if (cMax <= 1e-9) continue;
          if (cMax > 0.9) return {};
          bool reaches = false;
          for (TopExp_Explorer vx(g, TopAbs_VERTEX); vx.More(); vx.Next()) {
            const double rv =
                radial(BRep_Tool::Pnt(TopoDS::Vertex(vx.Current())))
                    .Magnitude();
            if (bore ? rv >= far + d : rv <= far - d) reaches = true;
          }
          if (!reaches) return {};
          lines += c.LastParameter() - c.FirstParameter();
          const double lean = cMax / std::sqrt(1 - cMax * cMax);
          slope = std::max(slope, lean);
          double u, v;
          ElSLib::Parameters(cylinder, c.Value(c.FirstParameter()), u, v);
          u = ElCLib::InPeriod(u, u0 - M_PI / 2, u0 + 1.5 * M_PI);
          const int side = std::abs(u - u0) < std::abs(u - u1) ? 0 : 1;
          wide[side] =
              std::max(wide[side], d * (lean + 1) / std::min(r, far));
        } else {
          return {};
        }
      }
    }
  }
  if (hi - lo < 1e-9 || hi + hiRun - lo - loRun < 1e-9) return {};
  double turn = 2 * M_PI, from = u0;
  if (!whole && u1 - u0 + wide[0] + wide[1] < 2 * M_PI - 1e-6) {
    from = u0 - wide[0];
    turn = u1 - u0 + wide[0] + wide[1];
  }
  const gp_Dir side =
      gp_Vec(cylinder.Position().XDirection()) * std::cos(from) +
      gp_Vec(cylinder.Position().YDirection()) * std::sin(from);
  auto corner = [&](double radius, double a) {
    return axis.Location().Translated(gp_Vec(side) * radius + along * a);
  };
  BRepBuilderAPI_MakePolygon profile(corner(r, lo), corner(r, hi),
                                     corner(far, hi + hiRun),
                                     corner(far, lo + loRun), true);
  BRepBuilderAPI_MakeFace section(profile.Wire(), true);
  if (!section.IsDone()) return {};
  // A cylinder's own axes can be left-handed; its angle then runs the other
  // way about the axis.
  const gp_Ax1 about(axis.Location(), cylinder.Direct()
                                          ? axis.Direction()
                                          : axis.Direction().Reversed());
  CylinderBand band;
  band.tool = turn >= 2 * M_PI - 1e-9
                  ? BRepPrimAPI_MakeRevol(section.Face(), about).Shape()
                  : BRepPrimAPI_MakeRevol(section.Face(), about, turn).Shape();
  GProp_GProps area;
  BRepGProp::SurfaceProperties(face, area);
  band.least = std::abs(AdaptiveVolume(band.tool, 1e-9)) * area.Mass() /
               (r * turn * (hi - lo));
  band.most = band.least + lines * d * d * (slope + 1);
  return band;
}

// Whether a flat, sloping `g` beside `edge` of a face facing `out` could be a
// chamfer of the corner between that face and a wall square to it.  Fusion
// carries a chamfer along when the face is offset, as it does a countersink:
// a lid catch's 45-degree foot moved down with the 3 mm wide face beside it,
// taking 0.089 cm3 where running the face on along the slope takes 0.023.
// One case says nothing about which slopes Fusion takes for chamfers, so
// these are left out.
bool CouldBeChamfer(
    const TopoDS_Face& g, const TopoDS_Edge& edge, const gp_Dir& out,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  if (BRepAdaptor_Surface(g, false).GetType() != GeomAbs_Plane) return false;
  if (BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line) return false;
  const gp_Dir along = BRepAdaptor_Curve(edge).Line().Direction();
  for (TopExp_Explorer ex(g, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge& e = TopoDS::Edge(ex.Current());
    BRepAdaptor_Curve c(e);
    if (e.IsSame(edge) || c.GetType() != GeomAbs_Line ||
        !c.Line().Direction().IsParallel(along, 1e-9))
      continue;
    const int k = edgeFaces.FindIndex(e);
    if (k == 0) return true;
    for (const auto& h : edgeFaces(k)) {
      BRepAdaptor_Surface hs(TopoDS::Face(h), false);
      if (!h.IsSame(g) && hs.GetType() == GeomAbs_Plane &&
          std::abs(hs.Plane().Axis().Direction().Dot(out)) < 1e-9)
        return true;
    }
  }
  return false;
}

// How far the surface of `g`, run on past a straight `edge`, lies to the side
// of it at `depth` below the face beside it: along `beyond`, so negative where
// it slopes in under the face.  The farthest it gets on the way down, and not
// a number where it never reaches that depth or isn't flat or a cylinder
// along the edge.
static double SidewaysRun(const TopoDS_Face& g, const TopoDS_Edge& edge,
                          const gp_Dir& out, const gp_Dir& beyond,
                          const gp_Dir& along, double depth, bool concave) {
  const double none = std::nan("");
  gp_Dir n;
  if (!NormalAlongEdge(g, edge, 0.5, n)) return none;
  const double c = n.Dot(out), s = n.Dot(beyond);
  BRepAdaptor_Surface gs(g, false);
  if (gs.GetType() == GeomAbs_Plane) {
    return std::abs(s) < 1e-9 ? none : depth * c / s;
  }
  if (gs.GetType() != GeomAbs_Cylinder) return none;
  const gp_Cylinder cyl = gs.Cylinder();
  if (!cyl.Axis().Direction().IsParallel(along, 1e-9)) return none;
  const double r = cyl.Radius();
  const gp_Pnt p = BRepAdaptor_Curve(edge).Value(
      BRepAdaptor_Curve(edge).FirstParameter());
  const gp_Vec toAxis(p, cyl.Location());
  const double cb = toAxis.Dot(gp_Vec(beyond)), co = toAxis.Dot(gp_Vec(out));
  // Which side of the axis the surface is on; at its top or bottom it goes
  // whichever way the body doesn't fold back on itself.
  const double side =
      std::abs(cb) > 1e-7 * r ? (cb > 0 ? -1 : 1) : (c > 0 ? 1 : -1);
  double farthest = concave ? 0 : -1e100;
  for (int i = 1; i <= 8; i++) {
    const double down = depth * i / 8 + co;
    // Coming out level with its top or bottom, the face only grazes it, and
    // the cut left a sliver there.
    if (std::abs(down) > r * (1 - 1e-6)) return none;
    const double at = cb + side * std::sqrt(r * r - down * down);
    farthest = concave ? (std::abs(at) > std::abs(farthest) ? at : farthest)
                       : std::max(farthest, at);
  }
  return farthest;
}

// The part of `box` on the material side of the surface of `g`, a plane or a
// cylinder; `size` is the box's length.
static TopoDS_Shape UnderSurface(const TopoDS_Shape& box, const TopoDS_Face& g,
                                 const TopoDS_Edge& edge, double size) {
  gp_Dir n;
  if (!NormalAlongEdge(g, edge, 0.5, n)) return TopoDS_Shape();
  const BRepAdaptor_Curve line(edge);
  const gp_Pnt p =
      line.Value((line.FirstParameter() + line.LastParameter()) / 2);
  BRepAdaptor_Surface gs(g, false);
  TopoDS_Shape result;
  if (gs.GetType() == GeomAbs_Plane) {
    const double half = 2 * size + 1;
    const gp_Ax2 axes(p, n.Reversed());
    const TopoDS_Shape under =
        BRepPrimAPI_MakeBox(
            gp_Ax2(p.Translated(gp_Vec(axes.XDirection()) * -half +
                                gp_Vec(axes.YDirection()) * -half),
                   axes.Direction(), axes.XDirection()),
            2 * half, 2 * half, half)
            .Shape();
    result = BRepAlgoAPI_Common(box, under).Shape();
  } else {
    const gp_Cylinder cyl = gs.Cylinder();
    const gp_Dir axis = cyl.Axis().Direction();
    const gp_Pnt foot = cyl.Location().Translated(
        gp_Vec(axis) * gp_Vec(cyl.Location(), p).Dot(gp_Vec(axis)));
    const TopoDS_Shape rod =
        BRepPrimAPI_MakeCylinder(
            gp_Ax2(foot.Translated(gp_Vec(axis) * -(size + 1)), axis),
            cyl.Radius(), 2 * size + 2)
            .Shape();
    // Material inside the cylinder, or round it.
    if (gp_Vec(foot, p).Dot(gp_Vec(n)) > 0)
      result = BRepAlgoAPI_Common(box, rod).Shape();
    else
      result = BRepAlgoAPI_Cut(box, rod).Shape();
  }
  return TopExp_Explorer(result, TopAbs_SOLID).More() ? result
                                                      : TopoDS_Shape();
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
                        std::vector<EdgeColumn>* columns,
                        std::vector<FaceWedge>* wedges,
                        std::vector<TopoDS_Shape>* bands) {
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
  // Pushing in past an unmoved flat or round `g` along a straight edge: the
  // face's new edge runs along g's surface, so what is taken away is the
  // prism plus or minus what lies between the prism's wall and g.
  auto runsAlong = [&](const TopoDS_Face& face, const gp_Dir& out,
                       const TopoDS_Edge& edge, const TopoDS_Face& g) {
    if (!push || BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line)
      return false;
    if (CouldBeChamfer(g, edge, out, edgeFaces)) return false;
    const bool concave = edgeIs(edge, ChFiDS_Concave);
    if (!concave && !edgeIs(edge, ChFiDS_Convex) &&
        !edgeIs(edge, ChFiDS_Tangential))
      return false;
    TopoDS_Vertex v1, v2;
    TopExp::Vertices(edge, v1, v2);
    const gp_Pnt p1 = BRep_Tool::Pnt(v1), p2 = BRep_Tool::Pnt(v2);
    if (p1.Distance(p2) < 1e-9) return false;
    const gp_Dir along(gp_Vec(p1, p2));
    const gp_Pnt middle = gp_Pnt((p1.XYZ() + p2.XYZ()) / 2);
    // Across the edge, away from the face.
    gp_Dir beyond = along.Crossed(out);
    const double eps = std::min(1e-4, p1.Distance(p2) / 10);
    auto onFace = [&](const gp_Pnt& p) {
      return BRepClass_FaceClassifier(face, p, 1e-7).State() == TopAbs_IN;
    };
    if (onFace(middle.Translated(gp_Vec(beyond) * eps))) beyond.Reverse();
    if (!onFace(middle.Translated(gp_Vec(beyond) * -eps))) return false;
    const double depth = -distance;
    const double sideways =
        SidewaysRun(g, edge, out, beyond, along, depth, concave);
    if (std::isnan(sideways)) return false;
    if (!concave) {
      if (sideways <= 1e-9) return true;
      if (!clearEnds(edge, face, g)) return false;
      columns->push_back({edge, gp_Vec(out) * distance,
                          gp_Vec(beyond) * (sideways * 1.01 + 1e-5)});
      return true;
    }
    if (std::abs(sideways) <= 1e-9) return true;
    if (sideways > 0) return false;
    // The wedge under a wall that slopes in, its ends run past the corners
    // of the face so that two of them meet there; at a corner turning the
    // other way the face goes on past the end, and only the offset knows
    // where the next wall cuts the wedge off.
    const double w = -sideways * 1.01 + 1e-5;
    for (const auto& [p, sign] : {std::pair{p1, -1.0}, std::pair{p2, 1.0}})
      if (onFace(p.Translated(gp_Vec(along) * (sign * eps) -
                              gp_Vec(beyond) * eps)))
        return false;
    const gp_Pnt from = p1.Translated(gp_Vec(along) * -w);
    const gp_Pnt to = p2.Translated(gp_Vec(along) * w);
    const TopoDS_Edge base = BRepBuilderAPI_MakeEdge(from, to);
    const TopoDS_Shape strip =
        BRepPrimAPI_MakePrism(base, gp_Vec(out) * distance).Shape();
    const TopoDS_Shape box =
        BRepPrimAPI_MakePrism(strip, gp_Vec(beyond) * -w).Shape();
    const TopoDS_Shape wedge = UnderSurface(box, g, edge, from.Distance(to));
    if (wedge.IsNull()) return false;
    wedges->push_back({face, wedge});
    return true;
  };
  for (const auto& face : faces) {
    BRepAdaptor_Surface s(face, false);
    if (s.GetType() == GeomAbs_Cylinder && push && faces.size() > 1) {
      const CylinderBand band =
          BandUnderCylinder(shape, faces, &face - faces.data(), distance);
      if (band.tool.IsNull()) return false;
      bands->push_back(band.tool);
      continue;
    }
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
            if (c > 1 - 1e-12) continue;  // a piece of the same flat face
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
                     !runsAlong(face, outDir, edge, TopoDS::Face(g))) {
            return false;
          }
        } else if (moving(g)) {
          // Tangent to the face, it moves away level with it.
          if (gs.GetType() != GeomAbs_Cylinder ||
              !edgeIs(edge, ChFiDS_Tangential))
            return false;
        } else if (gs.GetType() == GeomAbs_Cylinder &&
                   std::abs(gs.Cylinder().Axis().Direction().Dot(n)) >=
                       1 - 1e-12) {
          continue;
        } else {
          RoundChamfer ch;
          if (!ChamferAroundCircle(face, edge, TopoDS::Face(g), outDir,
                                   edgeFaces, &ch) &&
              !runsAlong(face, outDir, edge, TopoDS::Face(g)) &&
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
