// Where a fillet's picks are cut through, either side of each place that stops
// OCC, so that the place can be rounded by itself (occ_bevel_parts.cc).
#include "occ_bevel_parts.h"
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepTools.hxx>
#include <BRepTopAdaptor_FClass2d.hxx>
#include <ElCLib.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <GeomAPI_ProjectPointOnCurve.hxx>
#include <ShapeAnalysis_Surface.hxx>
#include <set>

namespace occ {

double PickRun::ParameterAt(double s) const {
  const double f = curve.FirstParameter();
  if (curve.GetType() == GeomAbs_Line || curve.GetType() == GeomAbs_Circle)
    return f + (curve.LastParameter() - f) * s / length;
  return GCPnts_AbscissaPoint(curve, s, f).Parameter();
}

double PickRun::LengthTo(double u) const {
  const double f = curve.FirstParameter();
  if (curve.GetType() == GeomAbs_Line || curve.GetType() == GeomAbs_Circle)
    return length * (u - f) / (curve.LastParameter() - f);
  return GCPnts_AbscissaPoint::Length(curve, f, u);
}

namespace {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

// Whether both walls go on as far as the round needs them beside a point.
bool Clear(const PickRun& run, double s, const EdgeFaces& edgeFaces, double r) {
  Walls w;
  if (!WallsAt(run, s, edgeFaces, r, &w)) return false;
  for (int i = 0; i < 2; i++) {
    ShapeAnalysis_Surface on(BRep_Tool::Surface(run.walls[i][0]));
    for (const double k : {0.5, 1.05}) {
      const gp_Pnt p = w.p.Translated(w.into[i] * (k * w.reach));
      if (BRepClass_FaceClassifier(run.walls[i][0], on.ValueOfUV(p, 1e-7), 1e-7)
                  .State() != TopAbs_IN &&
          !OnAnyOf(run.walls[i], p, r)) {
        return false;
      }
    }
  }
  return true;
}

bool Same(const PickedRuns::Aside& a, const PickedRuns::Aside& b) {
  for (size_t i = 0; i < a.size(); i++) {
    if (a[i].size() != b[i].size()) return false;
    for (size_t k = 0; k < a[i].size(); k++)
      if (std::abs(a[i][k].from - b[i][k].from) > 1e-9 ||
          std::abs(a[i][k].to - b[i][k].to) > 1e-9)
        return false;
  }
  return true;
}

// A shape's faces by themselves: from a solid every point inside is at 0.
TopoDS_Shape Skin(const TopoDS_Shape& s) {
  TopoDS_Compound c;
  BRep_Builder b;
  b.MakeCompound(c);
  for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next())
    b.Add(c, ex.Current());
  return c;
}

bool PointIn(const TopoDS_Face& f, gp_Pnt* p) {
  double u0, u1, v0, v1;
  BRepTools::UVBounds(f, u0, u1, v0, v1);
  BRepTopAdaptor_FClass2d in(f, 1e-9);
  for (const int n : {3, 7, 23})
    for (int i = 0; i < n * n; i++) {
      const gp_Pnt2d uv(u0 + (u1 - u0) * (i % n + 0.5) / n,
                        v0 + (v1 - v0) * (i / n + 0.5) / n);
      if (in.Perform(uv) != TopAbs_IN) continue;
      *p = BRepAdaptor_Surface(f).Value(uv.X(), uv.Y());
      return true;
    }
  return false;
}

}  // namespace

PickedRuns::PickedRuns(const TopoDS_Shape& body,
                       const std::vector<SelectedEdge>& picked, double r)
    : r_(r) {
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces_);
  TopTools_IndexedMapOfShape seen;
  for (const auto& se : picked) {
    if (!edgeFaces_.Contains(se.edge) || BRep_Tool::Degenerated(se.edge) ||
        edgeFaces_.FindFromKey(se.edge).Extent() != 2) {
      fine_ = false;
      return;
    }
    if (seen.Add(se.edge) <= (int)runs_.size()) continue;
    PickRun run;
    run.pick = se;
    run.curve.Initialize(se.edge);
    run.length = GCPnts_AbscissaPoint::Length(run.curve);
    TopoDS_Vertex v0, v1;
    TopExp::Vertices(TopoDS::Edge(se.edge.Oriented(TopAbs_FORWARD)), v0, v1);
    if (v0.IsNull() || v1.IsNull() || run.length < 1e-6) {
      fine_ = false;
      return;
    }
    run.ends[0] = corners_.Add(v0);
    run.ends[1] = corners_.Add(v1);
    for (const TopoDS_Shape& f : edgeFaces_.FindFromKey(se.edge)) {
      const TopoDS_Face wall = TopoDS::Face(f);
      auto& on = run.walls[f.IsSame(edgeFaces_.FindFromKey(se.edge).First()) ? 0 : 1];
      on = CarriedOn({se}, edgeFaces_, r, &wall);
      on.insert(on.begin(), wall);
    }
    runs_.push_back(run);
  }
  JoinOverNotches(body);
  aside_.resize(runs_.size());
  at_.resize(corners_.Extent() + 1);
  for (int i = 0; i < (int)runs_.size(); i++)
    for (int end = 0; end < 2; end++)
      at_[runs_[i].ends[end]].push_back({i, end});
}

double PickedRuns::Reach(int run, int end) const {
  Walls w;
  const double in = std::min(0.01 * r_, 0.1 * runs_[run].length);
  return WallsAt(runs_[run], end ? runs_[run].length - in : in, edgeFaces_, r_,
                 &w)
             ? w.reach
             : r_;
}

// How near a corner the picks can be cut through.  None is needed where one
// pick runs smoothly on into the next, only not to cut at the joint.  Elsewhere
// clear of what the others' rounds take: more, the sharper the edge.
double PickedRuns::Clearance(int corner) const {
  std::vector<gp_Dir> ways;
  std::vector<double> wide;
  for (const auto& [run, end] : at_[corner]) {
    wide.push_back(std::max(1.0, Reach(run, end) / r_));
    const BRepAdaptor_Curve& c = runs_[run].curve;
    gp_Pnt p;
    gp_Vec d;
    c.D1(end ? c.LastParameter() : c.FirstParameter(), p, d);
    if (d.Magnitude() < 1e-12) return 1.5 * r_;
    ways.push_back(gp_Dir(end ? d.Reversed() : d));
  }
  if (ways.size() == 2 && ways[0].Angle(ways[1]) > M_PI - 1e-2) return 0.3 * r_;
  double most = 1.5;
  for (size_t i = 0; i < ways.size(); i++)
    for (size_t j = 0; j < i; j++) {
      const double half = ways[i].Angle(ways[j]) / 2;
      if (half > 0.05)
        most = std::max(most, 0.5 + std::max(wide[i], wide[j]) / std::tan(half));
    }
  return most * r_;
}

void PickedRuns::Add(int run, double from, double to) {
  from = std::max(0.0, from);
  to = std::min(runs_[run].length, to);
  std::vector<PickSpan> out;
  for (const PickSpan& s : aside_[run])
    if (s.to < from - 0.5 * r_ || s.from > to + 0.5 * r_)
      out.push_back(s);
    else
      from = std::min(from, s.from), to = std::max(to, s.to);
  out.push_back({run, from, to});
  std::sort(out.begin(), out.end());
  aside_[run] = out;
}

// Whether a run can be cut through at `s`: nothing in the way there, nor within
// a block of it.
bool PickedRuns::CanStop(int run, double s) const {
  for (const double k : {0.0, -0.3, 0.3})
    if (!Clear(runs_[run], s + k * r_, edgeFaces_, r_)) return false;
  return true;
}

// How far from one end of a run it can be cut through, 0 for nowhere.
double PickedRuns::StopFrom(int run, int end, double least) const {
  const double length = runs_[run].length;
  const double most = length - Clearance(runs_[run].ends[1 - end]);
  std::vector<double> at;
  for (const double k : {3.0, 2.5, 3.5, 2.0, 4.0, 1.5, 5.0, 6.0, 8.0})
    at.push_back(k * r_);
  at.push_back((least + most) / 2);
  for (const double s : at)
    if (s >= least - 1e-9 && s <= most + 1e-9 &&
        CanStop(run, end ? length - s : s))
      return s;
  return 0;
}

// Everything round a corner, as far as the picks can be cut through clear of it
// and of the next.
void PickedRuns::Grow(int corner) {
  std::vector<int> todo{corner};
  std::set<int> done;
  while (!todo.empty()) {
    const int v = todo.back();
    todo.pop_back();
    if (!done.insert(v).second) continue;
    for (const auto& [run, end] : at_[v]) {
      const double length = runs_[run].length;
      const double stop = StopFrom(run, end, Clearance(v));
      if (stop > 0) {
        if (end)
          Add(run, length - stop, length);
        else
          Add(run, 0, stop);
      } else {
        Add(run, 0, length);
        todo.push_back(runs_[run].ends[1 - end]);
      }
    }
  }
}

void PickedRuns::SetAsideAt(int run, double s) {
  const double length = runs_[run].length;
  if (s < 1e-6 * r_) return Grow(runs_[run].ends[0]);
  if (s > length - 1e-6 * r_) return Grow(runs_[run].ends[1]);
  // On from what is set aside there already.
  double from = -1, to = -1;
  for (const PickSpan& a : aside_[run]) {
    if (s > a.to - 1e-6 * r_ && s < a.to + 1e-6 * r_) from = a.from;
    if (s > a.from - 1e-6 * r_ && s < a.from + 1e-6 * r_) to = a.to;
  }
  for (const double k : {2.0, 2.5, 1.5, 3.0, 4.0, 5.0, 6.0, 8.0}) {
    const double a = s - k * r_, b = s + k * r_;
    if (from < 0 && a > Clearance(runs_[run].ends[0]) && CanStop(run, a))
      from = a;
    if (to < 0 && b < length - Clearance(runs_[run].ends[1]) && CanStop(run, b))
      to = b;
  }
  Add(run, from < 0 ? 0 : from, to < 0 ? length : to);
  if (from < 0) Grow(runs_[run].ends[0]);
  if (to < 0) Grow(runs_[run].ends[1]);
}

bool PickedRuns::SetAside(const std::vector<std::pair<int, double>>& points) {
  const Aside before = aside_;
  for (const auto& [run, s] : points) SetAsideAt(run, s);
  Gather();
  return !Same(before, aside_);
}

// Every pick within the ball's reach of what is set aside goes with it: they
// can't be rounded apart.  Not one that only carries on past a cut.
void PickedRuns::Gather() {
  for (bool more = true; more;) {
    more = false;
    for (const PickPlace& p : Places()) {
      for (const PickSpan& s : p.spans) {
        const TopoDS_Edge part = EdgeOf(s);
        Bnd_Box near;
        BRepBndLib::Add(part, near);
        near.Enlarge(r_);
        for (int j = 0; j < (int)runs_.size() && !more; j++) {
          if (j == s.run) continue;
          Bnd_Box box;
          BRepBndLib::Add(runs_[j].pick.edge, box);
          if (near.IsOut(box)) continue;
          for (const PickSpan& left : NotAside(j)) {
            BRepExtrema_DistShapeShape gap(part, EdgeOf(left));
            if (!gap.IsDone() || gap.Value() > r_ * (1 - 1e-6)) continue;
            const gp_Pnt q = gap.PointOnShape2(1);
            if (Shared(s.run, j, q) || Beyond(p.stops, q)) continue;
            const Aside before = aside_;
            SetAsideAt(j, AlongRun(j, q));
            more = !Same(before, aside_);
            break;
          }
        }
        if (more) break;
      }
      if (more) break;
    }
  }
}

// A round can run on past the end of its own pick, under a wedge's foot say,
// and on to one that was well clear of that.
bool PickedRuns::SetAsideNear(const PickPlace& rounded) {
  std::vector<TopoDS_Face> round;
  const TopoDS_Shape was = Skin(rounded.was);
  for (TopExp_Explorer ex(rounded.now, TopAbs_FACE); ex.More(); ex.Next()) {
    gp_Pnt q;
    if (!PointIn(TopoDS::Face(ex.Current()), &q)) continue;
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(q).Vertex(), was);
    if (gap.IsDone() && gap.Value() > 1e-5)
      round.push_back(TopoDS::Face(ex.Current()));
  }
  const Aside before = aside_;
  for (int j = 0; j < (int)runs_.size(); j++)
    for (const PickSpan& left : NotAside(j)) {
      const TopoDS_Edge part = EdgeOf(left);
      Bnd_Box near;
      BRepBndLib::Add(part, near);
      near.Enlarge(r_);
      for (const TopoDS_Face& f : round) {
        Bnd_Box box;
        BRepBndLib::Add(f, box);
        if (near.IsOut(box)) continue;
        BRepExtrema_DistShapeShape gap(part, f);
        if (!gap.IsDone() || gap.Value() > r_ * (1 - 1e-3)) continue;
        const gp_Pnt q = gap.PointOnShape1(1);
        if (Beyond(rounded.stops, q)) continue;
        SetAsideAt(j, AlongRun(j, q));
        break;
      }
    }
  if (Same(before, aside_)) return false;
  Gather();
  return true;
}

// Where along the runs something comes nearer them than the ball touches: a
// hole, a pocket, a post.  Not a wall too low for the round all along.
std::vector<std::pair<int, double>> PickedRuns::InTheWay() const {
  std::vector<std::pair<int, double>> at;
  for (int i = 0; i < (int)runs_.size(); i++) {
    const PickRun& run = runs_[i];
    const double from = Clearance(run.ends[0]);
    const double to = run.length - Clearance(run.ends[1]);
    bool clear = false;
    for (int k = 0; k < 9 && !clear && to > from; k++)
      clear = Clear(run, from + (to - from) * (k + 0.5) / 9, edgeFaces_, r_);
    if (!clear) continue;
    TopTools_IndexedMapOfShape ends;
    for (TopExp_Explorer v(run.pick.edge, TopAbs_VERTEX); v.More(); v.Next())
      ends.Add(v.Current());
    // Where a wall carries on in the next face is no more in the way than its
    // own middle.
    std::vector<TopoDS_Face> on = run.walls[0];
    on.insert(on.end(), run.walls[1].begin(), run.walls[1].end());
    TopTools_IndexedMapOfShape once, joints;
    for (const TopoDS_Face& f : on)
      for (TopExp_Explorer e(f, TopAbs_EDGE); e.More(); e.Next())
        if (once.Contains(e.Current()))
          joints.Add(e.Current());
        else
          once.Add(e.Current());
    for (const TopoDS_Face& f : on)
      for (TopExp_Explorer e(f, TopAbs_EDGE); e.More(); e.Next()) {
        bool meets = BRep_Tool::Degenerated(TopoDS::Edge(e.Current())) ||
                     joints.Contains(e.Current());
        for (TopExp_Explorer v(e.Current(), TopAbs_VERTEX); v.More(); v.Next())
          meets = meets || ends.Contains(v.Current());
        if (meets) continue;
        BRepExtrema_DistShapeShape gap(run.pick.edge, e.Current());
        if (!gap.IsDone() || gap.NbSolution() < 1) continue;
        const double s = AlongRun(i, gap.PointOnShape1(1));
        Walls w;
        if (s > from && s < to && WallsAt(run, s, edgeFaces_, r_, &w) &&
            gap.Value() < w.reach * (1 - 1e-6))
          at.push_back({i, s});
      }
  }
  return at;
}

// Whether a point is on the far side of a cut, and near it.
bool PickedRuns::Beyond(const std::vector<PickStop>& stops,
                        const gp_Pnt& q) const {
  for (const PickStop& stop : stops) {
    const PickRun& run = runs_[stop.run];
    gp_Pnt p;
    gp_Vec on;
    run.curve.D1(run.ParameterAt(stop.s), p, on);
    if (p.Distance(q) < 2.5 * r_ &&
        gp_Vec(p, q).Dot(stop.inward > 0 ? -on : on) > -1e-9)
      return true;
  }
  return false;
}

std::vector<PickSpan> PickedRuns::NotAside(int run) const {
  std::vector<PickSpan> left;
  double from = 0;
  for (const PickSpan& s : aside_[run]) {
    if (s.from - from > 1e-6) left.push_back({run, from, s.from});
    from = s.to;
  }
  if (runs_[run].length - from > 1e-6)
    left.push_back({run, from, runs_[run].length});
  return left;
}

bool PickedRuns::IsAside(int run, double s) const {
  for (const PickSpan& a : aside_[run])
    if (s > a.from && s < a.to) return true;
  return false;
}

// Whether a point is a corner two runs meet at.
bool PickedRuns::Shared(int a, int b, const gp_Pnt& p) const {
  for (const int v : runs_[a].ends)
    for (const int w : runs_[b].ends)
      if (v == w &&
          BRep_Tool::Pnt(TopoDS::Vertex(corners_(v))).Distance(p) < 1e-6)
        return true;
  return false;
}

int PickedRuns::CornerAt(const gp_Pnt& p) const {
  for (int v = 1; v <= corners_.Extent(); v++)
    if (BRep_Tool::Pnt(TopoDS::Vertex(corners_(v))).Distance(p) < 1e-6)
      return same_[v];
  return 0;
}

std::pair<int, double> PickedRuns::EndAt(int corner) const {
  const auto& [run, end] = at_[corner][0];
  return {run, end ? runs_[run].length : 0};
}

double PickedRuns::AlongRun(int run, const gp_Pnt& p) const {
  const PickRun& on = runs_[run];
  double f, l;
  const Handle(Geom_Curve) line = BRep_Tool::Curve(on.pick.edge, f, l);
  GeomAPI_ProjectPointOnCurve near(p, line, f, l);
  if (near.NbPoints() > 0 && near.LowerDistance() < 1e-6)
    return on.LengthTo(near.LowerDistanceParameter());
  return p.Distance(on.curve.Value(f)) < p.Distance(on.curve.Value(l))
             ? 0
             : on.length;
}

TopoDS_Edge PickedRuns::EdgeOf(const PickSpan& s) const {
  double f, l;
  const Handle(Geom_Curve) c = BRep_Tool::Curve(runs_[s.run].pick.edge, f, l);
  return BRepBuilderAPI_MakeEdge(c, runs_[s.run].ParameterAt(s.from),
                                 runs_[s.run].ParameterAt(s.to));
}

std::vector<PickPlace> PickedRuns::PlaceAt(int corner) {
  const Aside keep = aside_;
  for (auto& of : aside_) of.clear();
  Grow(corner);
  const std::vector<PickPlace> one = Places();
  aside_ = keep;
  return one;
}

// The set-aside spans that meet at a corner, or lie too near each other to be
// rounded apart, together.
std::vector<PickPlace> PickedRuns::PlacesOf(const Aside& aside) const {
  std::vector<PickSpan> spans;
  for (const auto& of : aside) spans.insert(spans.end(), of.begin(), of.end());
  std::vector<int> group(spans.size());
  std::iota(group.begin(), group.end(), 0);
  auto join = [&](int a, int b) {
    if (a != b) std::replace(group.begin(), group.end(), a, b);
  };
  std::vector<std::vector<int>> at(corners_.Extent() + 1);
  std::vector<Bnd_Box> boxes(spans.size());
  std::vector<TopoDS_Edge> edges(spans.size());
  for (size_t i = 0; i < spans.size(); i++) {
    const PickRun& run = runs_[spans[i].run];
    if (spans[i].from < 1e-9) at[run.ends[0]].push_back((int)i);
    if (spans[i].to > run.length - 1e-9) at[run.ends[1]].push_back((int)i);
    edges[i] = EdgeOf(spans[i]);
    BRepBndLib::Add(edges[i], boxes[i]);
    boxes[i].Enlarge(1.25 * r_);
  }
  for (const auto& here : at)
    for (size_t k = 1; k < here.size(); k++) join(group[here[k]], group[here[0]]);
  for (size_t i = 0; i < spans.size(); i++)
    for (size_t j = 0; j < i; j++) {
      if (group[i] == group[j] || boxes[i].IsOut(boxes[j])) continue;
      // Two things along one straight edge, cut through between them.
      if (spans[i].run == spans[j].run &&
          runs_[spans[i].run].curve.GetType() == GeomAbs_Line)
        continue;
      BRepExtrema_DistShapeShape gap(edges[i], edges[j]);
      if (gap.IsDone() && gap.Value() < 2.5 * r_) join(group[i], group[j]);
    }
  std::map<int, PickPlace> places;
  for (size_t i = 0; i < spans.size(); i++) {
    PickPlace& p = places[group[i]];
    const PickRun& run = runs_[spans[i].run];
    p.spans.push_back(spans[i]);
    if (spans[i].from > 1e-9)
      p.stops.push_back({spans[i].run, spans[i].from, 1});
    if (spans[i].to < run.length - 1e-9)
      p.stops.push_back({spans[i].run, spans[i].to, -1});
  }
  std::vector<PickPlace> out;
  for (auto& [_, p] : places) out.push_back(p);
  return out;
}

TopoDS_Shape PickedRuns::Block(const PickStop& stop, int side) const {
  Walls w;
  if (!WallsAt(runs_[stop.run], stop.s, edgeFaces_, r_, &w)) return {};
  const gp_Dir z = side > 0 ? w.along : w.along.Reversed();
  const gp_Dir x(w.into[0] - gp_Vec(z) * w.into[0].Dot(gp_Vec(z)));
  const gp_Dir y = z.Crossed(x);
  const double k = 1.3 * w.reach + 0.2 * r_;
  double lo[2] = {0, 0}, hi[2] = {0, 0};
  for (int i = 0; i < 2; i++) {
    const double at[2] = {w.into[i].Dot(gp_Vec(x)) * k,
                          w.into[i].Dot(gp_Vec(y)) * k};
    for (int j = 0; j < 2; j++)
      lo[j] = std::min(lo[j], at[j]), hi[j] = std::max(hi[j], at[j]);
  }
  const double edge = 0.31 * r_;
  const gp_Pnt corner = w.p.Translated(gp_Vec(x) * (lo[0] - edge) +
                                       gp_Vec(y) * (lo[1] - edge));
  return BRepPrimAPI_MakeBox(gp_Ax2(corner, z, x), hi[0] - lo[0] + 2 * edge,
                             hi[1] - lo[1] + 2 * edge, 0.23 * r_)
      .Shape();
}

}  // namespace occ
