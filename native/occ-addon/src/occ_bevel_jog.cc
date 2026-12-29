// Rounds along edges whose wall steps back by less than the radius, where the
// step's own corner is rounded too, smaller, in the same fillet.  What Fusion
// does then depends on which way round the face it comes to the step (with the
// face on its left).  From the wall set back, the other wall's round runs
// straight on past the step, and the step and the wall set back get none of
// their own.  From the other wall, all three get one, as MakeFillet gives them.
// Measured at the two mirrored ends of one opening, and in a second one facing
// the other way.  Where the step's corner is left sharp all three get one from
// either side, at every one of the 15 such steps in two other fillets.
// For the first, the step is filled in, the filled body rounded, and the
// filling cut out again.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeVertex.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>

namespace occ {

namespace {

// A straight edge round a flat face, going away from one of its ends.
struct Line {
  TopoDS_Edge edge;
  gp_Pnt from, to;
  gp_Dir way;
};

bool LineFrom(const TopoDS_Edge& edge, const TopoDS_Vertex& at, Line& line) {
  if (BRep_Tool::Degenerated(edge)) return false;
  const BRepAdaptor_Curve c(edge);
  if (c.GetType() != GeomAbs_Line) return false;
  TopoDS_Vertex v0, v1;
  TopExp::Vertices(edge, v0, v1);
  const bool first = v0.IsSame(at);
  line.edge = edge;
  line.from = c.Value(first ? c.FirstParameter() : c.LastParameter());
  line.to = c.Value(first ? c.LastParameter() : c.FirstParameter());
  if (line.from.Distance(line.to) < 1e-7) return false;
  line.way = gp_Dir(gp_Vec(line.from, line.to));
  return true;
}

// The edge of the face that `edge` meets at `at`; null when there isn't just
// the one.
TopoDS_Edge NextAt(const TopoDS_Edge& edge, const TopoDS_Vertex& at,
                   const TopTools_IndexedDataMapOfShapeListOfShape& round) {
  TopoDS_Edge next;
  for (const TopoDS_Shape& e : round.FindFromKey(at)) {
    if (e.IsSame(edge)) continue;
    if (!next.IsNull()) return {};
    next = TopoDS::Edge(e);
  }
  return next;
}

TopoDS_Vertex OtherEnd(const TopoDS_Edge& e, const TopoDS_Vertex& at) {
  TopoDS_Vertex v0, v1;
  TopExp::Vertices(e, v0, v1);
  return v0.IsSame(at) ? v1 : v0;
}

TopoDS_Face WallOf(const TopoDS_Edge& e, const TopoDS_Face& top,
                   const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  const TopTools_ListOfShape& faces = edgeFaces.FindFromKey(e);
  if (faces.Extent() != 2) return {};
  return TopoDS::Face(faces.First().IsSame(top) ? faces.Last() : faces.First());
}

// The way out of a wall square to the face on top, at a point of its edge; no
// length when it isn't square.
gp_Vec OutOfWall(const TopoDS_Face& wall, const TopoDS_Edge& edge,
                 const gp_Dir& up) {
  double u0, u1;
  const Handle(Geom2d_Curve) on = BRep_Tool::CurveOnSurface(edge, wall, u0, u1);
  if (on.IsNull()) return {};
  const gp_Pnt2d at = on->Value((u0 + u1) / 2);
  gp_Pnt p;
  gp_Vec du, dv;
  BRep_Tool::Surface(wall)->D1(at.X(), at.Y(), p, du, dv);
  gp_Vec n = du.Crossed(dv);
  if (n.Magnitude() < 1e-14) return {};
  n.Normalize();
  if (wall.Orientation() == TopAbs_REVERSED) n.Reverse();
  return std::abs(n.Dot(gp_Vec(up))) < 1e-7 ? n : gp_Vec();
}

bool IsFlat(const TopoDS_Face& f) {
  return BRepAdaptor_Surface(f).GetType() == GeomAbs_Plane;
}

TopoDS_Shape Prism(const std::vector<gp_Pnt>& outline, const gp_Vec& by) {
  BRepBuilderAPI_MakePolygon round;
  for (const gp_Pnt& p : outline) round.Add(p);
  round.Close();
  BRepBuilderAPI_MakeFace face(round.Wire(), Standard_True);
  if (!face.IsDone()) return {};
  return BRepPrimAPI_MakePrism(face.Face(), by).Shape();
}

// What fills the step: down to `deep`, between the wall that is set back and
// `wall` run on along `way` from `corner`, its top `outline`.
TopoDS_Shape Filling(const TopoDS_Face& wall, const gp_Pnt& corner,
                     const gp_Dir& way, const gp_Dir& out, const gp_Dir& up,
                     double back, double deep, std::vector<gp_Pnt> outline) {
  const BRepAdaptor_Surface s(wall);
  const gp_Vec down = gp_Vec(up) * -deep;
  if (s.GetType() == GeomAbs_Plane) return Prism(outline, down);
  // A bore or a boss lying along the edge.  Its axis is level with the face,
  // the wall being square to that at the edge.
  if (s.GetType() != GeomAbs_Cylinder ||
      !s.Cylinder().Axis().Direction().IsParallel(way, 1e-9))
    return {};
  const double radius = s.Cylinder().Radius();
  if (radius < 1.5 * deep) return {};
  const double in = gp_Vec(corner, s.Cylinder().Location()).Dot(gp_Vec(out));
  if (std::abs(std::abs(in) - radius) > 1e-6) return {};
  auto at = [&](double z) {
    const double o = radius - std::sqrt(radius * radius - z * z);
    return corner.Translated(gp_Vec(up) * -z + gp_Vec(out) * (in > 0 ? o : -o));
  };
  const double spread = radius - std::sqrt(radius * radius - deep * deep);
  if (in < 0 && spread > 0.9 * back) return {};
  double first = 0, last = 0;
  for (const gp_Pnt& p : outline) {
    const double t = gp_Vec(corner, p).Dot(gp_Vec(way));
    first = std::min(first, t);
    last = std::max(last, t);
  }
  const double past = 2 * (back + spread);
  // The wall's own section, run the length of the step and a little over...
  const gp_Vec start = gp_Vec(way) * (first - past);
  const gp_Pnt a = at(0).Translated(start), b = at(deep).Translated(start);
  const gp_Pnt top = corner.Translated(start - gp_Vec(out) * back);
  const gp_Pnt foot = top.Translated(down);
  BRepBuilderAPI_MakeWire section;
  section.Add(BRepBuilderAPI_MakeEdge(top, a).Edge());
  const Handle(Geom_TrimmedCurve) arc =
      GC_MakeArcOfCircle(a, at(deep / 2).Translated(start), b).Value();
  section.Add(BRepBuilderAPI_MakeEdge(arc).Edge());
  section.Add(BRepBuilderAPI_MakeEdge(b, foot).Edge());
  section.Add(BRepBuilderAPI_MakeEdge(foot, top).Edge());
  if (!section.IsDone()) return {};
  const TopoDS_Shape run =
      BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(section.Wire()).Face(),
                            gp_Vec(way) * (last - first + 2 * past))
          .Shape();
  // ...and ended by the step's own side and the wall at the far end, which go
  // on past the edge as the bore widens.
  auto further = [&](gp_Pnt& p, const gp_Pnt& behind) {
    const gp_Vec v(behind, p);
    const double o = v.Dot(gp_Vec(out));
    if (o > 1e-9) p.Translate(v * (2 * spread / o));
  };
  further(outline[0], outline[1]);
  further(outline[3], outline[2]);
  const TopoDS_Shape within = Prism(outline, down);
  if (within.IsNull()) return {};
  return BRepAlgoAPI_Common(run, within, CancelRange()).Shape();
}

struct Step {
  TopoDS_Edge side, back;  // the step's own edge, the wall's that is set back
  TopoDS_Shape filling;
};

// Where the wall under the picked `edge` steps back at `end`, the way round
// that Fusion's round runs on past.
bool StepAt(const TopoDS_Edge& edge, const TopoDS_Vertex& end,
            const TopoDS_Face& top, double r,
            const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
            const TopTools_IndexedDataMapOfShapeListOfShape& round,
            Step& step) {
  Line proud, side, back, beyond;
  if (!LineFrom(edge, OtherEnd(edge, end), proud)) return false;
  gp_Dir up = BRepAdaptor_Surface(top).Plane().Axis().Direction();
  if (top.Orientation() == TopAbs_REVERSED) up.Reverse();
  const TopoDS_Face wall = WallOf(edge, top, edgeFaces);
  if (wall.IsNull()) return false;
  const gp_Vec out = OutOfWall(wall, edge, up);
  if (out.Magnitude() < 0.5) return false;
  if (out.Dot(gp_Vec(proud.way.Crossed(up))) > 0) return false;

  auto next = [&](const TopoDS_Edge& e, TopoDS_Vertex& at, Line& line) {
    const TopoDS_Edge n = NextAt(e, at, round);
    if (n.IsNull() || !LineFrom(n, at, line)) return false;
    const TopoDS_Face w = WallOf(n, top, edgeFaces);
    if (w.IsNull() || !IsFlat(w) || OutOfWall(w, n, up).Magnitude() < 0.5)
      return false;
    at = OtherEnd(n, at);
    return true;
  };
  TopoDS_Vertex at = end;
  if (!next(edge, at, side)) return false;
  const double behind = -gp_Vec(side.from, side.to).Dot(out);
  if (behind < 1e-6 || behind > r * (1 - 1e-6)) return false;
  if (!next(side.edge, at, back) || !back.way.IsEqual(proud.way, 1e-7) ||
      OutOfWall(WallOf(back.edge, top, edgeFaces), back.edge, up).Dot(out) <
          0.999)
    return false;
  if (!next(back.edge, at, beyond)) return false;
  // Where the wall beyond, or the line of it, comes to the edge run on.
  const double toward = gp_Vec(beyond.way).Dot(out);
  if (std::abs(toward) < 0.17) return false;
  const double on = behind / toward;
  if (on > beyond.from.Distance(beyond.to) + 1e-7) return false;
  const gp_Pnt meets = beyond.from.Translated(gp_Vec(beyond.way) * on);
  if (gp_Vec(side.from, meets).Dot(gp_Vec(proud.way)) < 1e-6) return false;

  step.side = side.edge;
  step.back = back.edge;
  step.filling = Filling(wall, side.from, proud.way, gp_Dir(out), up, behind,
                         1.5 * r, {side.from, side.to, back.to, meets});
  return !step.filling.IsNull() && AdaptiveVolume(step.filling, 1e-6) > 0;
}

// The one edge of `s` through the middle of `e`; null when it isn't just one.
TopoDS_Edge ThroughMiddleOf(const TopoDS_Edge& e, const TopoDS_Shape& s) {
  const BRepAdaptor_Curve c(e);
  const gp_Pnt p = c.Value((c.FirstParameter() + c.LastParameter()) / 2);
  const TopoDS_Vertex v = BRepBuilderAPI_MakeVertex(p).Vertex();
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(s, TopAbs_EDGE, edges);
  TopoDS_Edge found;
  for (int i = 1; i <= edges.Extent(); i++) {
    const TopoDS_Edge o = TopoDS::Edge(edges(i));
    if (BRep_Tool::Degenerated(o)) continue;
    Bnd_Box box;
    BRepBndLib::Add(o, box);
    box.Enlarge(1e-5);
    if (box.IsOut(p)) continue;
    BRepExtrema_DistShapeShape gap(v, o);
    if (!gap.IsDone() || gap.Value() > 1e-6) continue;
    if (!found.IsNull()) return {};
    found = o;
  }
  return found;
}

}  // namespace

TopoDS_Shape FilletPastSteps(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const std::vector<TopoDS_Edge>& smaller,
                             const BevelWay& fillet) {
  TopTools_IndexedMapOfShape softened;
  for (const TopoDS_Edge& e : smaller)
    TopExp::MapShapes(e, TopAbs_VERTEX, softened);
  if (softened.IsEmpty()) return {};
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedDataMapOfShapeListOfShape round;
  TopoDS_Face of;
  std::vector<Step> steps;
  TopTools_IndexedMapOfShape gone, wanted;
  for (const auto& se : picked) wanted.Add(se.edge);
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge) || gone.Contains(se.edge)) continue;
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge)) {
      const TopoDS_Face top = TopoDS::Face(f);
      if (!IsFlat(top)) continue;
      if (!top.IsSame(of)) {
        round.Clear();
        TopExp::MapShapesAndUniqueAncestors(top, TopAbs_VERTEX, TopAbs_EDGE,
                                            round);
        of = top;
      }
      TopoDS_Vertex ends[2];
      TopExp::Vertices(se.edge, ends[0], ends[1]);
      for (const TopoDS_Vertex& end : ends) {
        Step step;
        // Only measured with all three picked.
        if (end.IsNull() || !softened.Contains(end) ||
            !StepAt(se.edge, end, top, r, edgeFaces, round, step) ||
            !wanted.Contains(step.side) || !wanted.Contains(step.back) ||
            gone.Contains(step.side) || gone.Contains(step.back))
          continue;
        gone.Add(step.side);
        gone.Add(step.back);
        steps.push_back(step);
      }
    }
  }
  if (steps.empty()) return {};

  const double whole = AdaptiveVolume(body, 1e-6);
  TopTools_ListOfShape bodies, fillings;
  bodies.Append(BRepBuilderAPI_Copy(body).Shape());
  double added = 0;
  for (const Step& step : steps) {
    // Something standing in the step isn't this way's to go round.
    if (std::abs(AdaptiveVolume(
            BRepAlgoAPI_Common(body, step.filling, CancelRange()).Shape(),
            1e-6)) > 1e-9 * r * r * r)
      return {};
    fillings.Append(step.filling);
    added += AdaptiveVolume(step.filling, 1e-6);
  }
  TopoDS_Shape filled = BalancedBoolean(
      BooleanKind::Union, bodies, fillings, 1e-7);
  if (filled.IsNull()) return {};
  filled = UnifyWithinATurn(filled).shape;
  const double slack = 1e-7 * whole + 1e-4 * added;
  if (std::abs(AdaptiveVolume(filled, 1e-6) - whole - added) > slack ||
      !BRepCheck_Analyzer(filled).IsValid())
    return {};

  std::vector<SelectedEdge> again;
  TopTools_IndexedMapOfShape have;
  for (const auto& se : picked) {
    if (gone.Contains(se.edge)) continue;
    const TopoDS_Edge e = ThroughMiddleOf(se.edge, filled);
    if (e.IsNull()) return {};
    if (have.Add(e) > (int)again.size()) again.push_back({e, TopoDS_Face()});
  }
  const TopoDS_Shape rounded = fillet(filled, again);
  if (rounded.IsNull()) return {};

  TopTools_ListOfShape made;
  made.Append(BRepBuilderAPI_Copy(rounded).Shape());
  const TopoDS_Shape result =
      BalancedBoolean(BooleanKind::Cut, made, fillings, 1e-7);
  if (result.IsNull()) return {};
  // It has to be the rounded body less just what is left of the filling, and
  // so no bigger than the body and no smaller than the rounds could make it.
  const double off = AdaptiveVolume(filled, 1e-6) - AdaptiveVolume(rounded, 1e-6);
  const double lost = whole - AdaptiveVolume(result, 1e-6);
  if (lost > off + slack || lost < off - added - slack) return {};
  try {
    return RequireValidBevel(UnifyWithinATurn(result).shape, "fillet", body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(result, "fillet", body);
  }
}

}  // namespace occ
