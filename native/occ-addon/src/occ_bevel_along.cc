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

// A straight outside edge between two flat faces.
struct Corner {
  TopoDS_Edge edge;
  gp_Pnt a, b;
  gp_Dir along;    // a to b
  gp_Dir out[2];   // the faces' outward normals
  gp_Dir into[2];  // across each face from the edge
  double reach;    // how far across them the ball touches
};

bool CornerOf(const TopoDS_Edge& edge, const TopTools_ListOfShape& faces,
              double r, bool square, Corner& c) {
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
  const double turn = c.out[0].Angle(c.out[1]);
  if (square ? std::abs(turn - M_PI / 2) > 1e-7 : turn < 0.1 || turn > 2.9)
    return false;
  c.reach = r * std::tan(turn / 2);
  for (int k = 0; k < 2; k++)
    c.into[k] = gp_Vec(c.out[k]) * c.out[k].Dot(c.out[1 - k]) -
                gp_Vec(c.out[1 - k]);
  return true;
}

// One round: the picked edge, and those in line with it that it runs on to.
struct Run {
  gp_Pnt at;  // the corner's line, measured along from here
  gp_Dir along, out[2], into[2];
  double reach = 0;
  double from = 0, to = 0;
  std::vector<TopoDS_Edge> edges;
  // The walls it ends against, and how far past either end to reach them.
  std::vector<gp_Pln> walls;
  double past[2] = {0, 0};

  gp_Pnt On(double t, double across0, double across1) const {
    return at.Translated(gp_Vec(along) * t + gp_Vec(into[0]) * across0 +
                         gp_Vec(into[1]) * across1);
  }
  // The middle of the ball, touching both faces.
  gp_Pnt Centre(double t, double r) const {
    return On(t, reach, 0).Translated(gp_Vec(out[0]) * -r);
  }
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
    const gp_Pnt p = Contact(run, t, i);
    const gp_Vec n = gp_Vec(run.out[i]) * (1e-3 * r_);
    return Holds(p.Translated(-n)) && !Holds(p.Translated(n));
  }
  // Whether something stands on face `i` there instead.
  bool Under(const Run& run, double t, int i) {
    const gp_Pnt p = Contact(run, t, i);
    const gp_Vec n = gp_Vec(run.out[i]) * (1e-3 * r_);
    return Holds(p.Translated(-n)) && Holds(p.Translated(n));
  }
  // Whether the line itself, just inside the corner, is body at `t`.
  bool OnLine(const Run& run, double t) {
    return Holds(run.at.Translated(gp_Vec(run.along) * t -
                                   (gp_Vec(run.out[0]) + gp_Vec(run.out[1])) *
                                       (1e-3 * r_)));
  }

 private:
  gp_Pnt Contact(const Run& run, double t, int i) const {
    const double across = run.reach * (1 - 1e-4);
    return run.On(t, i ? 0 : across, i ? across : 0);
  }
  BRepClass3d_SolidClassifier in_;
  double r_;
};

// Every edge of the body in line with `c`, between the same two planes.
std::vector<Corner> InLine(
    const Corner& c, const TopTools_IndexedDataMapOfShapeListOfShape& edges,
    double r, bool square) {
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
    if (!CornerOf(e, edges(i), r, square, d)) continue;
    const bool same = d.out[0].IsEqual(c.out[0], 1e-7) &&
                      d.out[1].IsEqual(c.out[1], 1e-7);
    const bool swapped = d.out[0].IsEqual(c.out[1], 1e-7) &&
                         d.out[1].IsEqual(c.out[0], 1e-7);
    if (same || swapped) found.push_back(d);
  }
  return found;
}

// What stands on face `i` within the round's reach, to be left out of what the
// round takes.
bool Standing(const TopoDS_Shape& body, const Run& run, int i, double r,
              TopoDS_Shape& kept) {
  const gp_Pnt corner = run.On(run.from, i ? 0 : run.reach, i ? run.reach : 0);
  // The round goes this far down under the face: twice its radius under a
  // knife's edge.
  const double deep = r * (1 - run.out[0].Dot(run.out[1]));
  // On past the far side of what the round takes of the face, or its ends.
  auto footed = [&](const std::vector<TopoDS_Face>& feet) {
    for (const TopoDS_Face& f : feet)
      for (TopExp_Explorer v(f, TopAbs_VERTEX); v.More(); v.Next()) {
        const gp_Vec to(corner, BRep_Tool::Pnt(TopoDS::Vertex(v.Current())));
        const double on = to.Dot(gp_Vec(run.along));
        if (to.Dot(gp_Vec(run.into[i])) > -1e-7 || on < 1e-7 ||
            on > run.to - run.from - 1e-7)
          return true;
      }
    return false;
  };
  return StandingOn(body, corner, gp_Vec(run.along) * (run.to - run.from),
                    gp_Vec(run.into[i]) * -run.reach, run.out[i],
                    std::max(r, deep), footed, kept);
}

// The corner less what the ball leaves of it, along the whole of the run.
TopoDS_Shape Strip(const Run& run, double r) {
  const double from = run.from - run.past[0], to = run.to + run.past[1];
  const gp_Pnt o = run.On(from, 0, 0);
  const gp_Pnt p0 = run.On(from, 0, run.reach);
  const gp_Pnt p1 = run.On(from, run.reach, 0);
  const gp_Pnt centre = run.Centre(from, r);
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
  TopoDS_Shape strip =
      BRepPrimAPI_MakePrism(section.Face(), gp_Vec(run.along) * (to - from))
          .Shape();
  // No further than the walls it ends against.
  for (const gp_Pln& wall : run.walls) {
    const double size = 4 * (to - from + run.reach);
    const gp_Pnt mid = run.On((run.from + run.to) / 2, 0, 0);
    gp_Ax2 at(wall.Location(), wall.Axis().Direction());
    if (gp_Vec(mid, at.Location()).Dot(gp_Vec(at.Direction())) < 0)
      at = gp_Ax2(at.Location(), at.Direction().Reversed(), at.XDirection());
    const gp_Pnt foot = mid.Translated(
        gp_Vec(at.Direction()) *
        gp_Vec(mid, at.Location()).Dot(gp_Vec(at.Direction())));
    at.SetLocation(foot.Translated(gp_Vec(at.XDirection()) * (-size / 2) +
                                   gp_Vec(at.YDirection()) * (-size / 2)));
    strip = BRepAlgoAPI_Cut(strip,
                            BRepPrimAPI_MakeBox(at, size, size, size).Shape(),
                            CancelRange())
                .Shape();
    if (strip.IsNull()) return {};
  }
  return strip;
}

// Whether something other than the two faces beside each edge comes nearer it
// than the round reaches.
bool InTheWay(const TopoDS_Shape& body, const std::vector<Corner>& picked,
              const TopTools_IndexedDataMapOfShapeListOfShape& edges) {
  for (const Corner& c : picked) {
    const double r = c.reach;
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

// Points of the round's section at `t`, spread over what it takes, and close
// along the ball: past a step nearly as deep as the round, only the sliver
// between ball and wall is left of it.
std::vector<gp_Pnt> InSection(const Run& run, double t, double r) {
  std::vector<gp_Pnt> out;
  const gp_Pnt centre = run.Centre(t, r);
  const double half = std::atan(run.reach / r);
  for (int i = 0; i < 2; i++) {
    const gp_Vec to(centre, run.On(t, i ? 0 : run.reach, i ? run.reach : 0));
    const gp_Vec side = gp_Vec(run.into[i]).Reversed();
    for (const double k : {0.05, 0.1, 0.2, 0.4, 0.7}) {
      const gp_Vec way = to / r * std::cos(k * half) + side * std::sin(k * half);
      const double face = r / std::cos(k * half);
      for (const double deep : {0.1, 0.5, 0.9})
        out.push_back(centre.Translated(way * (r + (face - r) * deep)));
    }
  }
  for (const double u : {0.02, 0.3, 0.6, 0.95})
    for (const double w : {0.02, 0.3, 0.6, 0.95}) {
      const gp_Pnt p = run.On(t, u * run.reach, w * run.reach);
      if (u + w < 1 && p.Distance(centre) >= r) out.push_back(p);
    }
  return out;
}

// Whether the body ends at `t`, where the round stops: nothing of it beyond,
// over the round's section.  Past a step rising there the round's end isn't
// this builder's to shape.
bool EndsAt(const Run& run, double t, double way, double r, Body& in) {
  // Under a notch what is left of the section is a sliver along the face.
  for (int f = 0; f < 2; f++)
    if (in.Touches(run, t + way * 1e-3 * r, f)) return false;
  for (const gp_Pnt& p : InSection(run, t + way * 1e-3 * r, r))
    if (in.Holds(p)) return false;
  return true;
}

// The flat wall that stands across the end of the run at `t`, above both faces
// and as wide as the round: the round stops there.
bool WallAt(const TopoDS_Shape& body, const Run& run, double t, double way,
            double r, Body& in, gp_Pln& wall) {
  const gp_Pnt end = run.On(t, 0, 0);
  bool found = false;
  for (TopExp_Explorer f(body, TopAbs_FACE); f.More() && !found; f.Next()) {
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() != GeomAbs_Plane || s.Plane().Distance(end) > 1e-7)
      continue;
    gp_Dir n = s.Plane().Axis().Direction();
    if (!s.Plane().Direct()) n.Reverse();
    if (f.Current().Orientation() == TopAbs_REVERSED) n.Reverse();
    // It faces back along the run, and not too much askew.
    if (-way * n.Dot(run.along) < 0.3) continue;
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(end).Vertex(),
                                   f.Current());
    if (!gap.IsDone() || gap.Value() > 1e-7) continue;
    wall = s.Plane();
    found = true;
  }
  if (!found) return false;
  // Just behind it, over the section and a little more: body everywhere.
  auto behind = [&](const gp_Pnt& p) {
    const gp_Vec n(wall.Axis().Direction());
    const double lean = n.Dot(gp_Vec(run.along));
    const double on = gp_Vec(p, wall.Location()).Dot(n) / lean;
    return p.Translated(gp_Vec(run.along) * (on + way * 1e-3 * r));
  };
  for (const gp_Pnt& p : InSection(run, t, r))
    if (!in.Holds(behind(p))) return false;
  for (int i = 0; i < 2; i++)
    for (const double k : {0.02, 0.3, 0.6, 0.95, 1.05}) {
      const double across = k * run.reach;
      const gp_Pnt p = run.On(t, i ? 0 : across, i ? across : 0)
                           .Translated(gp_Vec(run.out[i]) * (1e-3 * r));
      if (!in.Holds(behind(p))) return false;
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
                                  bool last) {
  std::vector<double> at;
  const gp_Lin line(run.at, run.along);
  for (TopExp_Explorer v(body, TopAbs_VERTEX); v.More(); v.Next()) {
    const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
    if (line.Distance(p) > 1.5 * run.reach) continue;
    const double t = gp_Vec(run.at, p).Dot(gp_Vec(run.along));
    if (last ? t > run.to + 1e-6 : t < run.from - 1e-6) at.push_back(t);
  }
  std::sort(at.begin(), at.end());
  if (!last) std::reverse(at.begin(), at.end());
  return at;
}

// How much further the round goes over an end that slopes away from the edge's
// end point, until it has run out of the body; none when the end isn't one flat
// face doing that.  Under a step the face has no corner at that point, only one
// within the round's reach.
double OverSlope(const TopoDS_Shape& body, const Run& run, double t,
                 double way) {
  const gp_Pnt end = run.at.Translated(gp_Vec(run.along) * t);
  double furthest = 0;
  for (TopExp_Explorer f(body, TopAbs_FACE); f.More(); f.Next()) {
    double off = RealLast();
    for (TopExp_Explorer v(f.Current(), TopAbs_VERTEX); v.More(); v.Next()) {
      const gp_Vec to(end, BRep_Tool::Pnt(TopoDS::Vertex(v.Current())));
      if (std::abs(to.Dot(gp_Vec(run.along))) < 1e-7)
        off = std::min(off, to.Magnitude());
    }
    if (off > 1.5 * run.reach) continue;
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() != GeomAbs_Plane) return 0;
    if (s.Plane().Distance(end) > 1e-7) continue;
    const gp_Dir n = s.Plane().Axis().Direction();
    const double lean = n.Dot(run.along);
    if (std::abs(lean) < 1e-7) continue;  // one of the two beside the edge
    double on = 0;
    for (const gp_Dir& into : run.into)
      on = std::max(on, -way * run.reach * n.Dot(into) / lean);
    // Two faces can share one plane, one above the other.
    if (furthest > 1e-7 && std::abs(on - furthest) > 1e-7) return 0;
    furthest = std::max(furthest, on);
  }
  return furthest;
}

}  // namespace

TopoDS_Shape FilletAlong(const TopoDS_Shape& body,
                         const std::vector<SelectedEdge>& picked, double r,
                         bool square) {
  if (picked.empty() || picked.size() > 100) return {};
  TopTools_IndexedDataMapOfShapeListOfShape edges;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edges);
  std::vector<Corner> corners;
  for (const auto& se : picked) {
    Corner c;
    if (!edges.Contains(se.edge) ||
        !CornerOf(se.edge, edges.FindFromKey(se.edge), r, square, c))
      return {};
    corners.push_back(c);
  }
  if (square && !InTheWay(body, corners, edges)) return {};

  Body in(body, r);
  std::vector<Run> runs;
  for (const Corner& c : corners) {
    bool had = false;
    for (const Run& run : runs)
      for (const TopoDS_Edge& e : run.edges) had = had || e.IsSame(c.edge);
    if (had) continue;
    Run run{c.a, c.along, {c.out[0], c.out[1]}, {c.into[0], c.into[1]},
            c.reach, 0, c.a.Distance(c.b), {c.edge}};
    // An outside edge has no body beyond both its faces.
    if (!in.OnLine(run, run.to / 2)) return {};
    struct Stretch {
      double from, to;
      TopoDS_Edge edge;
    };
    std::vector<Stretch> line;
    for (const Corner& d : InLine(c, edges, r, square)) {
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
      gp_Pln wall;
      if (!square && WallAt(body, run, end, way, r, in, wall)) {
        // Askew, it is met further on, or not so far, away from the edge.
        const gp_Vec n(wall.Axis().Direction());
        double on = 0;
        for (const gp_Dir& into : run.into)
          on = std::max(on, -way * run.reach * n.Dot(gp_Vec(into)) /
                                n.Dot(gp_Vec(run.along)));
        run.past[last] = on + r;
        run.walls.push_back(wall);
        continue;
      }
      for (const double t : CornersBeyond(body, run, last)) {
        if (EndsAt(run, end, way, r, in)) break;
        if (std::abs(t - end) < 1e-6) continue;
        if (Across(run, end, t, in) != Gap::kGoesOn) break;
        end = t;
      }
      if (EndsAt(run, end, way, r, in)) continue;
      const double on = OverSlope(body, run, end, way);
      for (const double t : CornersBeyond(body, run, last))
        if (std::abs(t - end) < on - 1e-6) return {};
      end += way * on;
    }
    if ((run.past[0] == 0 && !EndsAt(run, run.from, -1, r, in)) ||
        (run.past[1] == 0 && !EndsAt(run, run.to, 1, r, in)))
      return {};
    // A face too short for the round has it rest on that face's edge instead
    // (BevelThroughFace).  Under a post the face is there, when it's there on
    // both sides of it.
    const int n = 40;
    for (int f = 0; f < 2; f++) {
      int touched = 0, under = 0;
      bool wall = false;
      for (int k = 0; k < n; k++) {
        const double t = run.from + (run.to - run.from) * (k + 0.5) / n;
        if (in.Touches(run, t, f)) {
          touched += 1 + under;
          under = 0;
          wall = true;
        } else {
          wall = wall && in.Under(run, t, f);
          under = wall ? under + 1 : 0;
        }
      }
      if (touched < n / 2) return {};
    }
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
      if (!meet &&
          RunTogether(body, of[0], of[1], (runs[i].reach + runs[j].reach) / 2))
        return {};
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
                       2 * run.reach * (run.to - run.from)))
      return {};
    cur = next;
  }
  try {
    return RequireMergedBevel(cur, "fillet", body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(cur, "fillet", body);
  }
}

}  // namespace occ
