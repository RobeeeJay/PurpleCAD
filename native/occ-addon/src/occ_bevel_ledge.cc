// A round in the corner above a flat ledge narrower than its radius, whatever
// the shape of the ledge's far edge.  The ball rolls against the wall and rests
// on that edge, so where the ledge narrows it hangs lower.  A key's six
// crescent ledges, 1.3 mm at their widest under a 3 mm round, are Fusion's
// own answer to it: its surface keeps to this ball within 5 um, but for 0.06 mm
// at the crescents' tips.  Ledges of one width are BevelThroughFace's.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepOffsetAPI_ThruSections.hxx>
#include <BRepPrimAPI_MakeBox.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeSphere.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <gp_Pln.hxx>
#include <algorithm>
#include <functional>

namespace occ {

namespace {

// The wall, square to the ledge: a plane, or a cylinder seen from either side.
struct Wall {
  bool round = false;
  gp_Pnt at;      // where the run starts, or the axis at the ledge's height
  gp_Dir along;   // of a flat wall
  gp_Dir out;     // from it over the ledge (round: at angle 0)
  gp_Dir up;      // the ledge's normal
  double radius = 0, side = 1;  // side -1: the ledge lies inside a bore
  double from = 0, to = 0;      // the run, as a length or an angle

  gp_Dir Out(double t) const {
    if (!round) return out;
    gp_Dir d = out.Rotated(gp_Ax1(at, up), t);
    return side > 0 ? d : d.Reversed();
  }
  gp_Pnt On(double t) const {
    if (!round) return at.Translated(gp_Vec(along) * t);
    return at.Translated(gp_Vec(out.Rotated(gp_Ax1(at, up), t)) * radius);
  }
};

struct Ledge {
  TopoDS_Face face;
  Wall wall;
  std::vector<TopoDS_Edge> far;
};

bool SameWall(const TopoDS_Face& a, const TopoDS_Face& b) {
  if (a.IsSame(b)) return true;
  const BRepAdaptor_Surface s(a), t(b);
  if (s.GetType() != t.GetType()) return false;
  if (s.GetType() == GeomAbs_Cylinder)
    return SameCylinder(s.Cylinder(), t.Cylinder());
  return s.GetType() == GeomAbs_Plane &&
         s.Plane().Axis().IsParallel(t.Plane().Axis(), 1e-7) &&
         s.Plane().Distance(t.Plane().Location()) < 1e-7;
}

// Reads the ledge beside a picked edge; false when it isn't one.
bool LedgeAt(const TopoDS_Shape& body, const TopoDS_Edge& picked,
             const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
             double r, Ledge& ledge) {
  if (!edgeFaces.Contains(picked) ||
      edgeFaces.FindFromKey(picked).Extent() != 2)
    return false;
  const TopoDS_Face two[2] = {
      TopoDS::Face(edgeFaces.FindFromKey(picked).First()),
      TopoDS::Face(edgeFaces.FindFromKey(picked).Last())};
  BRepClass3d_SolidClassifier in(body);
  auto holds = [&](const gp_Pnt& p) {
    in.Perform(p, 1e-9);
    return in.State() == TopAbs_IN;
  };
  const double hair = 1e-3 * r;
  for (int k = 0; k < 2; k++) {
    const TopoDS_Face &flat = two[k], &wallFace = two[1 - k];
    const BRepAdaptor_Surface ws(wallFace);
    gp_Dir up, off;
    if (BRepAdaptor_Surface(flat).GetType() != GeomAbs_Plane ||
        (ws.GetType() != GeomAbs_Plane && ws.GetType() != GeomAbs_Cylinder) ||
        !NormalAlongEdge(flat, picked, 0.5, up) ||
        !NormalAlongEdge(wallFace, picked, 0.5, off) ||
        std::abs(up.Dot(off)) > 1e-7)
      continue;
    TopExp_Explorer wires(flat, TopAbs_WIRE);
    const TopoDS_Wire outline = TopoDS::Wire(wires.Current());
    wires.Next();
    if (wires.More()) continue;

    Ledge l;
    l.face = flat;
    l.wall.up = up;
    std::vector<TopoDS_Edge> along;
    bool good = true;
    for (BRepTools_WireExplorer e(outline, flat); e.More() && good; e.Next()) {
      const TopoDS_Edge& edge = e.Current();
      const TopTools_ListOfShape& beside = edgeFaces.FindFromKey(edge);
      if (beside.Extent() != 2) return false;
      const TopoDS_Face other = TopoDS::Face(
          beside.First().IsSame(flat) ? beside.Last() : beside.First());
      if (SameWall(other, wallFace)) {
        along.push_back(edge);
        continue;
      }
      // Its far sides drop straight down from it.
      const BRepAdaptor_Curve c(edge);
      const gp_Pnt mid =
          c.Value((c.FirstParameter() + c.LastParameter()) / 2);
      for (const double t : {0.1, 0.5, 0.9}) {
        gp_Dir n;
        good = good && NormalAlongEdge(other, edge, t, n) &&
               std::abs(n.Dot(up)) < 1e-6;
        if (good && t == 0.5)
          good = !holds(mid.Translated(gp_Vec(n) * hair - gp_Vec(up) * hair)) &&
                 !holds(mid.Translated(gp_Vec(up) * hair));
      }
      l.far.push_back(edge);
    }
    if (!good || l.far.empty()) continue;

    const BRepAdaptor_Curve c(picked);
    const double middle = (c.FirstParameter() + c.LastParameter()) / 2;
    const gp_Pnt mid = c.Value(middle);
    // Behind the wall is body, over the ledge is air: an inside corner.
    if (!holds(mid.Translated(gp_Vec(off) * -hair + gp_Vec(up) * hair)) ||
        holds(mid.Translated(gp_Vec(off) * hair + gp_Vec(up) * hair)))
      continue;
    Wall& w = l.wall;
    if (ws.GetType() == GeomAbs_Cylinder) {
      const gp_Ax1 axis = ws.Cylinder().Axis();
      if (!axis.Direction().IsParallel(up, 1e-7)) continue;
      w.round = true;
      w.radius = ws.Cylinder().Radius();
      w.at = axis.Location().Translated(
          gp_Vec(up) * gp_Vec(axis.Location(), mid).Dot(gp_Vec(up)));
      w.out = gp_Dir(gp_Vec(w.at, mid));
      w.side = w.out.Dot(off) > 0 ? 1 : -1;
      // Inside a bore no wider than the ball there is nowhere to roll.
      if (w.side < 0 && w.radius < 1.01 * r) continue;
    } else {
      w.at = mid;
      w.out = off;
      w.along = up.Crossed(off);
    }
    for (const TopoDS_Edge& edge : along) {
      const BRepAdaptor_Curve ec(edge);
      const int n = 16;
      for (int i = 0; i <= n; i++) {
        const gp_Vec v(w.at, ec.Value(ec.FirstParameter() +
                                      (ec.LastParameter() -
                                       ec.FirstParameter()) * i / n));
        const double t = w.round ? w.out.AngleWithRef(gp_Dir(v), w.up)
                                 : v.Dot(gp_Vec(w.along));
        w.from = std::min(w.from, t);
        w.to = std::max(w.to, t);
      }
    }
    // Angles are read from the pick's middle, either way.
    if (w.round && w.to - w.from > 1.8 * M_PI) continue;
    ledge = l;
    return true;
  }
  return false;
}

// The ball against the wall at one place: its middle, and where it rests on
// the wall and on the far edge.
struct Resting {
  gp_Pnt middle, wall, edge;
};

bool RestAt(const Ledge& l, const TopoDS_Shape& far, double t, double r,
            Resting& at) {
  const gp_Pnt foot =
      l.wall.On(t).Translated(gp_Vec(l.wall.Out(t)) * r);
  // Over the ledge it would rest on the ledge itself.
  BRepExtrema_DistShapeShape over(BRepBuilderAPI_MakeVertex(foot).Vertex(),
                                  l.face);
  BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(foot).Vertex(), far);
  if (!over.IsDone() || !gap.IsDone() || gap.NbSolution() < 1) return false;
  const double d = gap.Value();
  if (over.Value() < 1e-7 || d > 0.99 * r) return false;
  const gp_Vec rise = gp_Vec(l.wall.up) * std::sqrt(r * r - d * d);
  at = {foot.Translated(rise), l.wall.On(t).Translated(rise),
        gap.PointOnShape2(1)};
  return true;
}

// Behind the ball at one place, down to `deep` under the ledge and into the
// wall: the section of what fills the corner.
TopoDS_Wire SectionBehind(const Resting& b, const gp_Dir& up, double ledgeAt,
                          double r, double deep) {
  const gp_Dir toWall(gp_Vec(b.middle, b.wall));
  gp_Vec down(b.middle, b.edge);
  down -= gp_Vec(toWall) * down.Dot(gp_Vec(toWall));
  if (down.Magnitude() < 1e-9) return {};
  down.Normalize();
  const double drop = -down.Dot(gp_Vec(up));
  const double rise =
      gp_Vec(b.middle.XYZ()).Dot(gp_Vec(up)) - ledgeAt + deep;
  if (!(drop > 0.05) || rise / (r * drop) > 0.999) return {};
  const double end = std::asin(rise / (r * drop));
  auto onBall = [&](double a) {
    return b.middle.Translated(gp_Vec(toWall) * (r * std::cos(a)) +
                               down * (r * std::sin(a)));
  };
  const gp_Pnt low = onBall(end);
  const gp_Pnt in = b.wall.Translated(gp_Vec(toWall) * deep);
  const gp_Pnt under = in.Translated(down * (rise / drop));
  const Handle(Geom_TrimmedCurve) arc =
      GC_MakeArcOfCircle(b.wall, onBall(end / 2), low).Value();
  BRepBuilderAPI_MakeWire wire;
  wire.Add(BRepBuilderAPI_MakeEdge(arc));
  wire.Add(BRepBuilderAPI_MakeEdge(low, under));
  wire.Add(BRepBuilderAPI_MakeEdge(under, in));
  wire.Add(BRepBuilderAPI_MakeEdge(in, b.wall));
  return wire.IsDone() ? wire.Wire() : TopoDS_Wire();
}

// What stands on the ledge up to `high`, and a little into the body round it.
TopoDS_Shape Column(const Ledge& l, double low, double high, double into) {
  const Wall& w = l.wall;
  auto behind = [&](double t) {
    return w.On(t).Translated(gp_Vec(w.Out(t)) * -into);
  };
  const gp_Pnt a = w.On(w.from), b = w.On(w.to);
  TopoDS_Edge back;
  if (w.round)
    back = BRepBuilderAPI_MakeEdge(
        Handle(Geom_TrimmedCurve)(
            GC_MakeArcOfCircle(behind(w.from), behind((w.from + w.to) / 2),
                               behind(w.to))
                .Value()));
  else
    back = BRepBuilderAPI_MakeEdge(behind(w.from), behind(w.to));
  TopTools_ListOfShape edges;
  for (const TopoDS_Edge& e : l.far) edges.Append(e);
  edges.Append(BRepBuilderAPI_MakeEdge(a, behind(w.from)).Edge());
  edges.Append(back);
  edges.Append(BRepBuilderAPI_MakeEdge(behind(w.to), b).Edge());
  BRepBuilderAPI_MakeWire wire;
  wire.Add(edges);
  if (!wire.IsDone()) return {};
  const gp_Pln plane(w.On(w.from), w.up);
  BRepBuilderAPI_MakeFace face(plane, wire.Wire());
  if (!face.IsDone()) return {};
  gp_Trsf lower;
  lower.SetTranslation(gp_Vec(w.up) * low);
  return BRepPrimAPI_MakePrism(
             BRepBuilderAPI_Transform(face.Face(), lower, true).Shape(),
             gp_Vec(w.up) * (high - low))
      .Shape();
}

TopoDS_Shape FillOf(const TopoDS_Shape& body, const Ledge& l, double r) {
  const Wall& w = l.wall;
  BRep_Builder builder;
  TopoDS_Compound far;
  builder.MakeCompound(far);
  for (const TopoDS_Edge& e : l.far) builder.Add(far, e);
  const double ledgeAt = gp_Vec(w.On(w.from).XYZ()).Dot(gp_Vec(w.up));
  const double into = 0.01 * r;

  BRepOffsetAPI_ThruSections loft(Standard_True, Standard_False, 1e-7);
  loft.CheckCompatibility(Standard_False);
  const int n = 32;
  Resting ends[2];
  BRepClass3d_SolidClassifier in(body);
  auto holds = [&](const gp_Pnt& p) {
    in.Perform(p, 1e-9);
    return in.State() == TopAbs_IN;
  };
  for (int k = 0; k <= n; k++) {
    Resting at;
    if (!RestAt(l, far, w.from + (w.to - w.from) * k / n, r, at)) return {};
    // The wall reaches as high as the ball touches it, and nothing else stands
    // where the round goes.  A hair in from the ends, which lie on edges.
    const double inside = std::min(std::max(k / double(n), 1e-3), 1 - 1e-3);
    const gp_Vec back =
        gp_Vec(w.Out(w.from + (w.to - w.from) * inside)) * (-1e-3 * r);
    const gp_Pnt touch = w.On(w.from + (w.to - w.from) * inside)
                             .Translated(gp_Vec(at.edge, at.wall).Dot(
                                             gp_Vec(w.up)) *
                                         gp_Vec(w.up));
    if (!holds(touch.Translated(back)) || holds(touch.Translated(-back)) ||
        holds(at.middle))
      return {};
    const gp_Vec mid = (gp_Vec(at.middle, at.wall) +
                        gp_Vec(at.middle, at.edge)).Normalized() * r;
    if (holds(at.middle.Translated(mid * 0.999))) return {};
    const TopoDS_Wire s = SectionBehind(at, w.up, ledgeAt, r, 2 * into);
    if (s.IsNull()) return {};
    loft.AddWire(s);
    if (k == 0) ends[0] = at;
    if (k == n) ends[1] = at;
  }
  loft.Build(CancelRange());
  if (!loft.IsDone()) return {};
  const TopoDS_Shape column = Column(l, -into, r, into);
  if (column.IsNull()) return {};
  TopTools_ListOfShape parts;
  parts.Append(
      BRepAlgoAPI_Common(column, loft.Shape(), CancelRange()).Shape());

  // Past the last place the ball touches the wall, the ledge can go on under
  // it: there the round is the ball itself.
  for (const int k : {0, 1}) {
    const Resting& b = ends[k];
    gp_Dir away = gp_Dir(gp_Vec(b.middle, b.wall))
                      .Crossed(gp_Dir(gp_Vec(b.middle, b.edge)));
    const double t = k ? w.to : w.from, on = (k ? 1 : -1) * 0.01;
    if (gp_Vec(w.On(t), w.On(t + on)).Dot(gp_Vec(away)) < 0) away.Reverse();
    const double size = 20 * r + 4 * (w.round ? w.radius : w.to - w.from);
    const gp_Ax2 frame(
        b.middle.Translated(gp_Vec(gp_Ax2(b.middle, away).XDirection()) *
                                (-size / 2) +
                            gp_Vec(gp_Ax2(b.middle, away).YDirection()) *
                                (-size / 2)),
        away);
    const TopoDS_Shape beyond =
        BRepPrimAPI_MakeBox(frame, size, size, size).Shape();
    const double high =
        gp_Vec(b.middle.XYZ()).Dot(gp_Vec(w.up)) - ledgeAt;
    const TopoDS_Shape low = Column(l, -into, high, into);
    if (low.IsNull()) return {};
    const TopoDS_Shape tip =
        BRepAlgoAPI_Common(low, beyond, CancelRange()).Shape();
    if (tip.IsNull() || AdaptiveVolume(tip, 1e-6) < 1e-9 * r * r * r) continue;
    parts.Append(BRepAlgoAPI_Cut(
                     tip, BRepPrimAPI_MakeSphere(b.middle, r).Shape(),
                     CancelRange())
                     .Shape());
  }
  TopoDS_Compound all;
  builder.MakeCompound(all);
  for (const TopoDS_Shape& p : parts)
    for (TopExp_Explorer s(p, TopAbs_SOLID); s.More(); s.Next())
      builder.Add(all, s.Current());
  return all;
}

}  // namespace

TopoDS_Shape FilletOnLedge(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r) {
  if (picked.empty() || picked.size() > 100) return {};
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  std::vector<Ledge> ledges;
  double area = 0;
  for (const auto& se : picked) {
    Ledge l;
    if (!LedgeAt(body, se.edge, edgeFaces, r, l)) return {};
    if (std::any_of(ledges.begin(), ledges.end(), [&](const Ledge& o) {
          return o.face.IsSame(l.face);
        }))
      continue;
    GProp_GProps g;
    BRepGProp::SurfaceProperties(l.face, g);
    area += g.Mass();
    ledges.push_back(l);
  }
  TopTools_ListOfShape args, tools;
  args.Append(body);
  double due = 0;
  for (const Ledge& l : ledges) {
    const TopoDS_Shape fill = FillOf(body, l, r);
    if (fill.IsNull()) return {};
    for (TopExp_Explorer s(fill, TopAbs_SOLID); s.More(); s.Next()) {
      tools.Append(s.Current());
      // On copies: a boolean widens the tolerances of what it is given.
      TopTools_ListOfShape piece, from;
      piece.Append(BRepBuilderAPI_Copy(s.Current()).Shape());
      from.Append(BRepBuilderAPI_Copy(body).Shape());
      const TopoDS_Shape fresh =
          BalancedBoolean(BooleanKind::Cut, piece, from, 1e-6);
      if (!fresh.IsNull()) due += AdaptiveVolume(fresh, 1e-6);
    }
  }
  if (!(due > 0) || due > area * r) return {};
  const TopoDS_Shape made =
      BalancedBoolean(BooleanKind::Union, args, tools, 1e-6);
  if (made.IsNull()) return {};
  const double got = -VolumeLost(body, made, 1e-6);
  if (std::abs(got - due) > 1e-3 * due) return {};
  const TopoDS_Shape one = UnifyWithinATurn(made).shape;
  try {
    return RequireValidBevel(one, "fillet", body, true);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(made, "fillet", body, true);
  }
}

}  // namespace occ
