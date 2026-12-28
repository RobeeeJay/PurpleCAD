// A round along a straight edge with a notch, a hole, a pocket or a post in its
// way.  Fusion's runs the whole line as if none of them were there, across a
// notch from one stretch of edge to the next, and takes whatever body lies
// under it; what stands on the faces it leaves standing.  Measured on blocks
// made for it, to four decimals (src/three/fusionImport/README.md).  MakeFillet
// refuses most of these and gets others wrong: beside a hole it came out 2%
// light, beside a pocket 18%, valid and without a word.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <gp_Lin.hxx>
#include <algorithm>

namespace occ {

namespace {

// A straight outside edge between two flat faces square to each other.
struct Corner {
  TopoDS_Edge edge;
  gp_Pnt a, b;
  gp_Dir along;   // a to b
  gp_Dir out[2];  // the faces' outward normals
};

bool CornerOf(const TopoDS_Edge& edge, const TopTools_ListOfShape& faces,
              Corner& c) {
  if (faces.Extent() != 2 || BRep_Tool::Degenerated(edge)) return false;
  const BRepAdaptor_Curve curve(edge);
  if (curve.GetType() != GeomAbs_Line) return false;
  c.edge = edge;
  c.a = curve.Value(curve.FirstParameter());
  c.b = curve.Value(curve.LastParameter());
  if (c.a.Distance(c.b) < 1e-6) return false;
  c.along = gp_Dir(gp_Vec(c.a, c.b));
  int i = 0;
  for (const TopoDS_Shape& f : faces) {
    const BRepAdaptor_Surface s(TopoDS::Face(f));
    if (s.GetType() != GeomAbs_Plane) return false;
    const gp_Pln p = s.Plane();
    // A left-handed plane's own normal is not its axis.
    gp_Dir n = p.Axis().Direction();
    if (!p.Direct()) n.Reverse();
    if (f.Orientation() == TopAbs_REVERSED) n.Reverse();
    c.out[i++] = n;
  }
  return std::abs(c.out[0].Dot(c.out[1])) < 1e-7;
}

// One round: the picked edge, and those in line with it that it runs on to.
struct Run {
  gp_Pnt at;  // the corner's line, measured along from here
  gp_Dir along, out[2];
  double from = 0, to = 0;
  std::vector<TopoDS_Edge> edges;
};

class Body {
 public:
  Body(const TopoDS_Shape& s, double r) : in_(s), r_(r) {}
  bool Holds(const gp_Pnt& p) {
    in_.Perform(p, 1e-7);
    return in_.State() == TopAbs_IN;
  }
  // Whether the round's ball touches face `i` at `t` along the line: body
  // just inside where it would, and none just outside.
  bool Touches(const Run& run, double t, int i) {
    const gp_Pnt p =
        run.at.Translated(gp_Vec(run.along) * t -
                          gp_Vec(run.out[1 - i]) * (r_ * (1 - 1e-4)));
    const gp_Vec n = gp_Vec(run.out[i]) * (1e-3 * r_);
    return Holds(p.Translated(-n)) && !Holds(p.Translated(n));
  }
  // Whether the line itself, just inside the corner, is body at `t`.
  bool OnLine(const Run& run, double t) {
    return Holds(run.at.Translated(gp_Vec(run.along) * t -
                                   (gp_Vec(run.out[0]) + gp_Vec(run.out[1])) *
                                       (1e-3 * r_)));
  }

 private:
  BRepClass3d_SolidClassifier in_;
  double r_;
};

// Every edge of the body in line with `c`, between the same two planes.
std::vector<Corner> InLine(
    const Corner& c, const TopTools_IndexedDataMapOfShapeListOfShape& edges) {
  std::vector<Corner> found;
  const gp_Lin line(c.a, c.along);
  for (int i = 1; i <= edges.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(edges.FindKey(i));
    TopoDS_Vertex v0, v1;
    TopExp::Vertices(e, v0, v1);
    if (v0.IsNull() || v1.IsNull() ||
        line.Distance(BRep_Tool::Pnt(v0)) > 1e-6 ||
        line.Distance(BRep_Tool::Pnt(v1)) > 1e-6)
      continue;
    Corner d;
    if (!CornerOf(e, edges(i), d)) continue;
    const bool same = d.out[0].IsEqual(c.out[0], 1e-7) &&
                      d.out[1].IsEqual(c.out[1], 1e-7);
    const bool swapped = d.out[0].IsEqual(c.out[1], 1e-7) &&
                         d.out[1].IsEqual(c.out[0], 1e-7);
    if (same || swapped) found.push_back(d);
  }
  return found;
}

// What stands on face `i` within the round's reach, carried down through it so
// it can be left out of what the round takes.  Null when nothing does; false
// when it doesn't rise straight, where how far down it goes isn't known.
bool Standing(const TopoDS_Shape& body, const Run& run, int i, double r,
              TopoDS_Shape& kept) {
  const gp_Dir up = run.out[i], aside = run.out[1 - i];
  auto over = [&](double high) {
    const gp_Pnt corner =
        run.at.Translated(gp_Vec(run.along) * run.from - gp_Vec(aside) * r);
    const gp_Ax2 frame(corner, up, run.along);
    // The frame's Y runs across the face one way or the other.
    const bool toward = frame.YDirection().Dot(aside) > 0;
    const gp_Pnt start =
        toward ? corner : corner.Translated(gp_Vec(aside) * r);
    const TopoDS_Shape box =
        BRepPrimAPI_MakeBox(gp_Ax2(start, up, run.along), run.to - run.from, r,
                            high)
            .Shape();
    return BRepAlgoAPI_Common(body, box, CancelRange()).Shape();
  };
  const TopoDS_Shape low = over(0.25 * r);
  const double v = low.IsNull() ? 0 : AdaptiveVolume(low, 1e-6);
  if (v < 1e-9 * r * r * (run.to - run.from)) return true;
  const TopoDS_Shape high = over(0.5 * r);
  if (std::abs(AdaptiveVolume(high, 1e-6) - 2 * v) > 1e-4 * v) return false;
  // Twice its height down is past the round's side.
  TopoDS_Shape down;
  for (const double k : {0.5, 1.0}) {
    gp_Trsf move;
    move.SetTranslation(gp_Vec(up) * (-k * r));
    const TopoDS_Shape part =
        BRepBuilderAPI_Transform(high, move, true).Shape();
    down = down.IsNull()
               ? part
               : BRepAlgoAPI_Fuse(down, part, CancelRange()).Shape();
  }
  kept = down;
  return !kept.IsNull();
}

// The square less a quarter disc, along the whole of the run.
TopoDS_Shape Strip(const Run& run, double r) {
  const gp_Pnt o = run.at.Translated(gp_Vec(run.along) * run.from);
  const gp_Vec in0 = gp_Vec(run.out[0]) * -r, in1 = gp_Vec(run.out[1]) * -r;
  const gp_Pnt p0 = o.Translated(in0), p1 = o.Translated(in1);
  const gp_Pnt centre = o.Translated(in0 + in1);
  const gp_Pnt mid =
      centre.Translated(gp_Vec(centre, o).Normalized() * r);
  const Handle(Geom_TrimmedCurve) arc =
      GC_MakeArcOfCircle(p0, mid, p1).Value();
  BRepBuilderAPI_MakeWire wire;
  wire.Add(BRepBuilderAPI_MakeEdge(o, p0).Edge());
  wire.Add(BRepBuilderAPI_MakeEdge(arc).Edge());
  wire.Add(BRepBuilderAPI_MakeEdge(p1, o).Edge());
  if (!wire.IsDone()) return {};
  BRepBuilderAPI_MakeFace section(wire.Wire(), true);
  if (!section.IsDone()) return {};
  return BRepPrimAPI_MakePrism(section.Face(),
                               gp_Vec(run.along) * (run.to - run.from))
      .Shape();
}

// Whether something other than the two faces beside each edge comes nearer it
// than the round reaches.
bool InTheWay(const TopoDS_Shape& body, const std::vector<Corner>& picked,
              const TopTools_IndexedDataMapOfShapeListOfShape& edges,
              double r) {
  for (const Corner& c : picked) {
    Bnd_Box near;
    near.Add(c.a);
    near.Add(c.b);
    near.Enlarge(r);
    for (TopExp_Explorer f(body, TopAbs_FACE); f.More(); f.Next()) {
      bool beside = false, square = false;
      for (const TopoDS_Shape& g : edges.FindFromKey(c.edge))
        beside = beside || g.IsSame(f.Current());
      if (beside) continue;
      Bnd_Box box;
      BRepBndLib::Add(f.Current(), box);
      if (near.IsOut(box)) continue;
      // The faces the edge ends on are always that near.
      for (TopExp_Explorer v(f.Current(), TopAbs_VERTEX); v.More(); v.Next()) {
        const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
        square = square || p.Distance(c.a) < 1e-7 || p.Distance(c.b) < 1e-7;
      }
      if (square) continue;
      BRepExtrema_DistShapeShape gap(c.edge, f.Current());
      if (gap.IsDone() && gap.Value() < r * (1 - 1e-6)) return true;
    }
  }
  return false;
}

// Whether another edge carries smoothly on from either end of the run.  The
// round goes on round it, which is MakeFillet's to build.
bool RunsOn(const Run& run,
            const TopTools_IndexedDataMapOfShapeListOfShape& edges) {
  for (int i = 1; i <= edges.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(edges.FindKey(i));
    if (BRep_Tool::Degenerated(e) ||
        std::any_of(run.edges.begin(), run.edges.end(),
                    [&](const TopoDS_Edge& o) { return o.IsSame(e); }))
      continue;
    const BRepAdaptor_Curve c(e);
    for (const double u : {c.FirstParameter(), c.LastParameter()}) {
      gp_Pnt p;
      gp_Vec d;
      c.D1(u, p, d);
      for (const double t : {run.from, run.to})
        if (p.Distance(run.at.Translated(gp_Vec(run.along) * t)) < 1e-6 &&
            d.Magnitude() > 1e-9 && d.IsParallel(gp_Vec(run.along), 0.01))
          return true;
    }
  }
  return false;
}

// Whether the body ends at `t`, where the round stops: nothing of it beyond,
// over the round's section.  Past a step rising there the round's end isn't
// this builder's to shape.
bool EndsAt(const Run& run, double t, double way, double r, Body& in) {
  // Under a notch what is left of the section is a sliver along the face.
  for (int f = 0; f < 2; f++)
    if (in.Touches(run, t + way * 1e-3 * r, f)) return false;
  const gp_Pnt end = run.at.Translated(gp_Vec(run.along) * t);
  for (const double u : {0.02, 0.3, 0.6, 0.95})
    for (const double w : {0.02, 0.3, 0.6, 0.95}) {
      if (std::hypot(1 - u, 1 - w) < 1) continue;
      if (in.Holds(end.Translated(gp_Vec(run.along) * (way * 1e-3 * r) -
                                  gp_Vec(run.out[0]) * (u * r) -
                                  gp_Vec(run.out[1]) * (w * r))))
        return false;
    }
  return true;
}

// How the round goes over the line from `t0` to `t1`, where it has no edge.
enum class Gap { kStops, kGoesOn, kUnsure };

Gap Across(const Run& run, double t0, double t1, Body& in) {
  int touched[2] = {0, 0};
  const int n = 9;
  for (int k = 0; k < n; k++) {
    const double t = t0 + (t1 - t0) * (k + 0.5) / n;
    if (in.OnLine(run, t)) return Gap::kUnsure;
    for (int f = 0; f < 2; f++) touched[f] += in.Touches(run, t, f);
  }
  if (touched[0] == n || touched[1] == n) return Gap::kGoesOn;
  return touched[0] + touched[1] == 0 ? Gap::kStops : Gap::kUnsure;
}

// Where along the line, beyond the run, the body has corners within reach.
std::vector<double> CornersBeyond(const TopoDS_Shape& body, const Run& run,
                                  double r, bool last) {
  std::vector<double> at;
  const gp_Lin line(run.at, run.along);
  for (TopExp_Explorer v(body, TopAbs_VERTEX); v.More(); v.Next()) {
    const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
    if (line.Distance(p) > 1.5 * r) continue;
    const double t = gp_Vec(run.at, p).Dot(gp_Vec(run.along));
    if (last ? t > run.to + 1e-6 : t < run.from - 1e-6) at.push_back(t);
  }
  std::sort(at.begin(), at.end());
  if (!last) std::reverse(at.begin(), at.end());
  return at;
}

// How much further the round goes over an end that slopes away from the edge's
// end point, until it has run out of the body; none when the end isn't one flat
// face doing that.
double OverSlope(const TopoDS_Shape& body, const Run& run, double t, double way,
                 double r) {
  const gp_Pnt end = run.at.Translated(gp_Vec(run.along) * t);
  double furthest = 0;
  for (TopExp_Explorer f(body, TopAbs_FACE); f.More(); f.Next()) {
    bool here = false;
    for (TopExp_Explorer v(f.Current(), TopAbs_VERTEX); v.More(); v.Next())
      here = here || BRep_Tool::Pnt(TopoDS::Vertex(v.Current()))
                             .Distance(end) < 1e-7;
    if (!here) continue;
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() != GeomAbs_Plane) return 0;
    const gp_Dir n = s.Plane().Axis().Direction();
    const double lean = n.Dot(run.along);
    if (std::abs(lean) < 1e-7) continue;  // one of the two beside the edge
    if (furthest > 1e-7) return 0;
    for (const gp_Dir& out : run.out)
      furthest = std::max(furthest, way * r * n.Dot(out) / lean);
  }
  return furthest;
}

}  // namespace

TopoDS_Shape FilletAlong(const TopoDS_Shape& body,
                         const std::vector<SelectedEdge>& picked, double r) {
  if (picked.empty() || picked.size() > 100) return {};
  TopTools_IndexedDataMapOfShapeListOfShape edges;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edges);
  std::vector<Corner> corners;
  for (const auto& se : picked) {
    Corner c;
    if (!edges.Contains(se.edge) ||
        !CornerOf(se.edge, edges.FindFromKey(se.edge), c))
      return {};
    corners.push_back(c);
  }
  if (!InTheWay(body, corners, edges, r)) return {};

  Body in(body, r);
  std::vector<Run> runs;
  for (const Corner& c : corners) {
    bool had = false;
    for (const Run& run : runs)
      for (const TopoDS_Edge& e : run.edges) had = had || e.IsSame(c.edge);
    if (had) continue;
    Run run{c.a, c.along, {c.out[0], c.out[1]}, 0, c.a.Distance(c.b), {c.edge}};
    // An outside edge has no body beyond both its faces.
    if (!in.OnLine(run, run.to / 2)) return {};
    struct Stretch {
      double from, to;
      TopoDS_Edge edge;
    };
    std::vector<Stretch> line;
    for (const Corner& d : InLine(c, edges)) {
      const double s = gp_Vec(c.a, d.a).Dot(gp_Vec(c.along));
      const double t = gp_Vec(c.a, d.b).Dot(gp_Vec(c.along));
      line.push_back({std::min(s, t), std::max(s, t), d.edge});
    }
    std::sort(line.begin(), line.end(), [](const Stretch& x, const Stretch& y) {
      return x.from < y.from;
    });
    int at = -1;
    for (int i = 0; i < (int)line.size(); i++)
      if (line[i].edge.IsSame(c.edge)) at = i;
    if (at < 0) return {};
    for (const int step : {1, -1})
      for (int i = at + step; i >= 0 && i < (int)line.size(); i += step) {
        const double g0 = step > 0 ? run.to : line[i].to;
        const double g1 = step > 0 ? line[i].from : run.from;
        // On across a notch where the ball still touches a face behind it or
        // below it, to a stretch of edge that needn't be picked.
        if (g1 - g0 > 1e-6) {
          const Gap gap = Across(run, g0, g1, in);
          if (gap == Gap::kUnsure) return {};
          if (gap == Gap::kStops) break;
        }
        run.edges.push_back(line[i].edge);
        run.from = std::min(run.from, line[i].from);
        run.to = std::max(run.to, line[i].to);
      }
    if (RunsOn(run, edges)) return {};
    // On under a notch that runs out to the end of the wall, then over the
    // wall's end where that slopes.  The notch comes first: its own side can
    // slope too.
    for (const bool last : {false, true}) {
      double& end = last ? run.to : run.from;
      const int way = last ? 1 : -1;
      for (const double t : CornersBeyond(body, run, r, last)) {
        if (EndsAt(run, end, way, r, in)) break;
        if (std::abs(t - end) < 1e-6) continue;
        if (Across(run, end, t, in) != Gap::kGoesOn) break;
        end = t;
      }
      if (EndsAt(run, end, way, r, in)) continue;
      const double on = OverSlope(body, run, end, way, r);
      for (const double t : CornersBeyond(body, run, r, last))
        if (std::abs(t - end) < on - 1e-6) return {};
      end += way * on;
    }
    if (!EndsAt(run, run.from, -1, r, in) || !EndsAt(run, run.to, 1, r, in))
      return {};
    // A face too short for the round has it rest on that face's edge instead
    // (BevelThroughFace).
    int touched[2] = {0, 0};
    const int n = 40;
    for (int k = 0; k < n; k++) {
      const double t = run.from + (run.to - run.from) * (k + 0.5) / n;
      for (int f = 0; f < 2; f++) touched[f] += in.Touches(run, t, f);
    }
    if (std::min(touched[0], touched[1]) < n / 2) return {};
    runs.push_back(run);
  }

  // Three at one corner make a piece of ball there.
  std::vector<gp_Pnt> ends;
  for (const Run& run : runs)
    for (const double t : {run.from, run.to})
      ends.push_back(run.at.Translated(gp_Vec(run.along) * t));
  for (size_t i = 0; i < ends.size(); i++) {
    int here = 0;
    for (const gp_Pnt& p : ends) here += p.Distance(ends[i]) < 1e-6;
    if (here > 2) return {};
  }
  for (size_t i = 1; i < runs.size(); i++)
    for (size_t j = 0; j < i; j++) {
      std::vector<SelectedEdge> of[2];
      bool meet = false;
      for (const TopoDS_Edge& e : runs[i].edges) of[0].push_back({e, {}});
      for (const TopoDS_Edge& e : runs[j].edges) of[1].push_back({e, {}});
      for (size_t k = 0; k < 4; k++)
        meet = meet || ends[2 * i + k / 2].Distance(ends[2 * j + k % 2]) < 1e-6;
      if (!meet && RunTogether(body, of[0], of[1], r)) return {};
    }

  TopoDS_Shape cur = body;
  for (const Run& run : runs) {
    TopoDS_Shape strip = Strip(run, r);
    if (strip.IsNull()) return {};
    for (int f = 0; f < 2; f++) {
      TopoDS_Shape kept;
      if (!Standing(body, run, f, r, kept)) return {};
      if (kept.IsNull()) continue;
      strip = BRepAlgoAPI_Cut(strip, kept, CancelRange()).Shape();
      if (strip.IsNull()) return {};
    }
    // Booleans can leave a piece standing without a word.
    const TopoDS_Shape under =
        BRepAlgoAPI_Common(cur, strip, CancelRange()).Shape();
    const double due = AdaptiveVolume(under, 1e-6);
    if (!(due > 0)) return {};
    const TopoDS_Shape next =
        BRepAlgoAPI_Cut(cur, strip, CancelRange()).Shape();
    if (next.IsNull() ||
        std::abs(VolumeLost(cur, next, 1e-6) - due) >
            BevelSlack(cur, AdaptiveVolume(body, 1e-3), due,
                       2 * r * (run.to - run.from)))
      return {};
    cur = next;
  }
  try {
    return RequireValidBevel(UnifyWithinATurn(cur).shape, "fillet", body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(cur, "fillet", body);
  }
}

}  // namespace occ
