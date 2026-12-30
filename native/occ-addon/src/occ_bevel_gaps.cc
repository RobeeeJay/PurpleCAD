// Where a fillet's picks stop at a notch and carry on beyond it
// (occ_bevel_parts.h), and the notch filled in.
#include "occ_bevel_parts.h"
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <ElCLib.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <ShapeAnalysis_Surface.hxx>
#include <set>

namespace occ {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

bool WallsAt(const PickRun& run, double s, const EdgeFaces& edgeFaces, double r,
             Walls* w) {
  const TopTools_ListOfShape& two = edgeFaces.FindFromKey(run.pick.edge);
  const TopoDS_Face face[2] = {TopoDS::Face(two.First()),
                               TopoDS::Face(two.Last())};
  const double u = run.ParameterAt(s);
  const double t = (u - run.curve.FirstParameter()) /
                   (run.curve.LastParameter() - run.curve.FirstParameter());
  gp_Vec d;
  run.curve.D1(u, w->p, d);
  gp_Dir n[2];
  if (d.Magnitude() < 1e-12 || !NormalAlongEdge(face[0], run.pick.edge, t, n[0]) ||
      !NormalAlongEdge(face[1], run.pick.edge, t, n[1]))
    return false;
  w->along = gp_Dir(d);
  const double turn = n[0].Angle(n[1]);
  if (turn < 1e-3 || turn > M_PI - 1e-2) return false;
  w->reach = r * std::tan(turn / 2);
  TopExp_Explorer on(face[0], TopAbs_EDGE);
  while (on.More() && !on.Current().IsSame(run.pick.edge)) on.Next();
  if (!on.More()) return false;
  if (on.Current().Orientation() == TopAbs_REVERSED) d.Reverse();
  const bool outside = gp_Vec(n[0]).Crossed(gp_Vec(n[1])).Dot(d) > 0;
  for (int i = 0; i < 2; i++) {
    w->into[i] = gp_Vec(n[i]) * n[i].Dot(n[1 - i]) - gp_Vec(n[1 - i]);
    w->into[i].Normalize();
    if (!outside) w->into[i].Reverse();
  }
  return true;
}

bool MoveAlong(const BRepAdaptor_Curve& c, double by, gp_Trsf* move) {
  if (c.GetType() == GeomAbs_Line)
    move->SetTranslation(gp_Vec(c.Line().Direction()) * by);
  else if (c.GetType() == GeomAbs_Circle)
    move->SetRotation(c.Circle().Axis(), by / c.Circle().Radius());
  else
    return false;
  return true;
}

bool FlatAcross(const PickRun& run, int side, double reach,
                const EdgeFaces& edgeFaces) {
  Walls w;
  if (!WallsAt(run, run.length / 2, edgeFaces, 1, &w)) return false;
  const bool line = run.curve.GetType() == GeomAbs_Line;
  if (!line && run.curve.GetType() != GeomAbs_Circle) return false;
  // How far a point is from the pick across this wall, 0 when it is off either
  // of the pick's ends.
  auto across = [&](const gp_Pnt& q) {
    double u = line ? ElCLib::Parameter(run.curve.Line(), q)
                    : ElCLib::Parameter(run.curve.Circle(), q);
    if (!line)
      u = ElCLib::InPeriod(u, run.curve.FirstParameter(),
                           run.curve.FirstParameter() + 2 * M_PI);
    const double s = run.LengthTo(u);
    if (s < 0.01 * run.length || s > 0.99 * run.length) return 0.0;
    gp_Trsf back;
    MoveAlong(run.curve, run.length / 2 - s, &back);
    return gp_Vec(w.p, q.Transformed(back)).Dot(w.into[side]);
  };
  std::vector<TopoDS_Face> wall{run.walls[side][0]};
  TopTools_IndexedMapOfShape seen;
  seen.Add(wall[0]);
  for (size_t n = 0; n < wall.size(); n++)
    for (TopExp_Explorer ex(wall[n], TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge e = TopoDS::Edge(ex.Current());
      if (BRep_Tool::Degenerated(e) || e.IsSame(run.pick.edge) ||
          edgeFaces.FindFromKey(e).Extent() != 2 || TurnOf(e, edgeFaces) != 0)
        continue;
      const BRepAdaptor_Curve c(e);
      bool near = false;
      for (int k = 0; k <= 8 && !near; k++) {
        const double off = across(c.Value(
            c.FirstParameter() +
            (c.LastParameter() - c.FirstParameter()) * k / 8));
        near = off > 1e-6 && off < reach;
      }
      if (!near) continue;
      const TopTools_ListOfShape& two = edgeFaces.FindFromKey(e);
      const TopoDS_Face next = TopoDS::Face(
          two.First().IsSame(wall[n]) ? two.Last() : two.First());
      if (seen.Contains(next)) continue;
      // More of the same surface is only a seam.
      const BRepAdaptor_Surface was(wall[n]), is(next);
      if (was.GetType() != is.GetType() ||
          !(is.GetType() == GeomAbs_Plane ||
            (is.GetType() == GeomAbs_Cylinder &&
             std::abs(is.Cylinder().Radius() - was.Cylinder().Radius()) < 1e-6 &&
             gp_Lin(is.Cylinder().Axis())
                     .Distance(was.Cylinder().Location()) < 1e-6)))
        return false;
      seen.Add(next);
      wall.push_back(next);
    }
  return true;
}

bool HeldInStrip(const Walls& w, double r,
                 const std::function<bool(const gp_Pnt&)>& holds) {
  const gp_Pnt c = w.p.Translated((w.into[0] + w.into[1]).Normalized() *
                                  std::hypot(w.reach, r));
  const gp_Vec touch[2] = {gp_Vec(c, w.p.Translated(w.into[0] * w.reach)),
                           gp_Vec(c, w.p.Translated(w.into[1] * w.reach))};
  for (const double turn : {0.02, 0.35, 0.65, 0.98}) {
    const gp_Vec to = touch[0] * (1 - turn) + touch[1] * turn;
    const gp_Vec across(w.p, c.Translated(to.Normalized() * r));
    for (const double deep : {0.1, 0.9})
      if (holds(w.p.Translated(across * deep))) return true;
  }
  return false;
}

namespace {

// The length along a line or circle from one point of it to another, going the
// way it goes or the other: below 0 when a line gets there the other way.
double LengthTo(const BRepAdaptor_Curve& c, const gp_Pnt& from,
                const gp_Pnt& to, bool forward) {
  if (c.GetType() == GeomAbs_Line)
    return gp_Vec(from, to).Dot(gp_Vec(c.Line().Direction())) *
           (forward ? 1 : -1);
  const gp_Circ round = c.Circle();
  double turn = ElCLib::Parameter(round, to) - ElCLib::Parameter(round, from);
  if (!forward) turn = -turn;
  if (turn < -1e-9) turn += 2 * M_PI;
  return turn * round.Radius();
}

// Where a line and a circle, or two circles, run smoothly into each other.
std::vector<gp_Pnt> Joints(const BRepAdaptor_Curve& a,
                           const BRepAdaptor_Curve& b) {
  const bool line[2] = {a.GetType() == GeomAbs_Line, b.GetType() == GeomAbs_Line};
  if (line[0] && line[1]) return {};
  if (line[0] || line[1]) {
    const gp_Lin l = (line[0] ? a : b).Line();
    const gp_Circ c = (line[0] ? b : a).Circle();
    return {ElCLib::Value(ElCLib::Parameter(l, c.Location()), l)};
  }
  const gp_Circ c = a.Circle();
  const gp_Vec to(c.Location(), b.Circle().Location());
  if (to.Magnitude() < 1e-9) return {};
  const gp_Vec out = to.Normalized() * c.Radius();
  return {c.Location().Translated(out), c.Location().Translated(-out)};
}

// The way over a gap, on along one pick's line or circle and, where that isn't
// the next one's, from where the two run smoothly into each other along that.
struct Over {
  const BRepAdaptor_Curve* on = nullptr;
  const BRepAdaptor_Curve* then = nullptr;
  bool forward[2] = {true, true};
  double length[2] = {0, 0};

  double Length() const { return length[0] + length[1]; }
  bool Move(double s, gp_Trsf* move) const {
    const double first = then ? std::min(s, length[0]) : s;
    if (!MoveAlong(*on, forward[0] ? first : -first, move)) return false;
    if (first == s) return true;
    gp_Trsf more;
    if (!MoveAlong(*then, forward[1] ? s - first : first - s, &more))
      return false;
    *move = more.Multiplied(*move);
    return true;
  }
};

// A run's walls just inside one of its ends.
struct EndWalls {
  const PickRun* run;
  int end;
  bool known = false;
  double in = 0;
  Walls at;
};

// The way on from one end to another that faces it with the same walls beside
// it; of no length for no such end.
Over Facing(const EndWalls& a, const EndWalls& b) {
  if (!a.known || !b.known) return {};
  const BRepAdaptor_Curve& on = a.run->curve;
  const BRepAdaptor_Curve& then = b.run->curve;
  std::vector<Over> ways;
  if (on.GetType() == then.GetType()) {
    Over way;
    way.on = &on;
    way.forward[0] = a.end;
    way.length[0] = LengthTo(on, a.at.p, b.at.p, a.end);
    ways.push_back(way);
  }
  for (const gp_Pnt& joint : Joints(on, then)) {
    Over way;
    way.on = &on;
    way.then = &then;
    way.forward[0] = a.end;
    way.forward[1] = !b.end;
    way.length[0] = LengthTo(on, a.at.p, joint, a.end);
    way.length[1] = LengthTo(then, joint, b.at.p, !b.end);
    if (way.length[0] > a.in && way.length[1] > b.in) ways.push_back(way);
  }
  for (const Over& way : ways) {
    gp_Trsf move;
    if (way.Length() < 1.5 * (a.in + b.in) || !way.Move(way.Length(), &move) ||
        a.at.p.Transformed(move).Distance(b.at.p) > 1e-6)
      continue;
    // Going the same way there: `b` starts where the gap ends.
    const gp_Vec along = gp_Vec(a.at.along).Transformed(move) * (a.end ? 1 : -1);
    if (along.Dot(gp_Vec(b.at.along)) * (b.end ? -1 : 1) < 1 - 1e-9) continue;
    for (const int swap : {0, 1})
      if (a.at.into[0].Transformed(move).IsEqual(b.at.into[swap], 1e-6, 1e-6) &&
          a.at.into[1].Transformed(move).IsEqual(b.at.into[1 - swap], 1e-6, 1e-6))
        return way;
  }
  return {};
}

// The edges that aren't there over a gap, from its corners.
std::vector<TopoDS_Edge> Missing(const Over& way, const gp_Pnt& from,
                                 const gp_Pnt& to) {
  auto piece = [](const BRepAdaptor_Curve& c, const gp_Pnt& p, const gp_Pnt& q,
                  bool forward) {
    const gp_Pnt& a = forward ? p : q;
    const double length = LengthTo(c, p, q, forward);
    if (c.GetType() == GeomAbs_Line) {
      const double u = ElCLib::Parameter(c.Line(), a);
      return BRepBuilderAPI_MakeEdge(c.Line(), u, u + length).Edge();
    }
    const double u = ElCLib::Parameter(c.Circle(), a);
    return BRepBuilderAPI_MakeEdge(c.Circle(), u,
                                   u + length / c.Circle().Radius()).Edge();
  };
  if (!way.then) return {piece(*way.on, from, to, way.forward[0])};
  gp_Pnt joint;
  double least = RealLast();
  for (const gp_Pnt& p : Joints(*way.on, *way.then)) {
    const double off =
        std::abs(LengthTo(*way.on, from, p, way.forward[0]) - way.length[0]);
    if (off < least) least = off, joint = p;
  }
  return {piece(*way.on, from, joint, way.forward[0]),
          piece(*way.then, joint, to, way.forward[1])};
}

// What is there over a gap, where the edge would be.
enum class Gap { kFilled, kOpen, kRests };

// What the ball meets when its walls are carried on by a move from beside an
// end of a pick.
struct Rest {
  bool edge;        // the body goes on to where the edge would be
  bool touches[2];  // it touches the wall
};

Rest RestsAt(const Walls& w, const std::vector<TopoDS_Face>* walls,
             const gp_Trsf& move, double r, BRepClass3d_SolidClassifier& body) {
  auto at = [&](const gp_Vec& off) { return w.p.Translated(off).Transformed(move); };
  auto holds = [&](const gp_Vec& off) {
    body.Perform(at(off), 1e-7);
    return body.State() == TopAbs_IN;
  };
  Rest rest{holds((w.into[0] + w.into[1]) * (1e-3 * r)), {false, false}};
  if (rest.edge) return rest;
  for (int i = 0; i < 2; i++) {
    // Out of the wall, away from where the other one goes.
    const gp_Vec out = (w.into[i] * w.into[i].Dot(w.into[1 - i]) - w.into[1 - i])
                           .Normalized() * (1e-3 * r);
    const gp_Vec touch = w.into[i] * (w.reach * (1 - 1e-4));
    rest.touches[i] = (holds(touch - out) && !holds(touch + out)) ||
                      (walls && walls[i].size() > 1 && OnAnyOf(walls[i], at(touch), r));
  }
  return rest;
}

// Whether the ball touches one of the two walls all the way over a gap, and
// nothing stands where the edge would be.  Where it touches neither, a rim set
// back from both can still stand in its way, and what a round does there isn't
// known.
Gap GoesOver(const EndWalls& from, const Over& way, double r,
             BRepClass3d_SolidClassifier& body) {
  const int n = 9;
  bool rests[2] = {true, true};
  for (int k = 0; k < n; k++) {
    gp_Trsf move;
    if (!way.Move(from.in + (way.Length() - 2 * from.in) * (k + 0.5) / n, &move))
      return Gap::kFilled;
    const Rest at = RestsAt(from.at, from.run->walls, move, r, body);
    if (at.edge) return Gap::kFilled;
    for (int i = 0; i < 2; i++) rests[i] = rests[i] && at.touches[i];
    // Beside the gap's ends that can be a side of it that slants.
    if (!at.touches[0] && !at.touches[1] && k >= n / 3 && k < n - n / 3 &&
        HeldInStrip(from.at, r, [&](const gp_Pnt& p) {
          body.Perform(p.Transformed(move), 1e-7);
          return body.State() == TopAbs_IN;
        }))
      return Gap::kFilled;
  }
  return rests[0] || rests[1] ? Gap::kRests : Gap::kOpen;
}

}  // namespace

bool GoesOnPast(const TopoDS_Shape& body,
                const std::vector<SelectedEdge>& picked,
                const std::vector<SelectedEdge>& all, double r) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  BRepClass3d_SolidClassifier in(body);
  // Told apart by place: `all` can be from before a hole was closed up, and an
  // edge there is another one here.
  auto meetsAnother = [&](const gp_Pnt& end, const gp_Pnt& middle) {
    for (const auto& se : all) {
      const BRepAdaptor_Curve c(se.edge);
      if (BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(middle).Vertex(),
                                     se.edge).Value() < 1e-6)
        continue;
      for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
        if (BRep_Tool::Pnt(TopoDS::Vertex(v.Current())).Distance(end) < 1e-7)
          return true;
    }
    return false;
  };
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge) || BRep_Tool::Degenerated(se.edge) ||
        edgeFaces.FindFromKey(se.edge).Extent() != 2 ||
        TurnOf(se.edge, edgeFaces) < 0)
      continue;
    PickRun run;
    run.pick = se;
    run.curve.Initialize(se.edge);
    if (run.curve.GetType() != GeomAbs_Line &&
        run.curve.GetType() != GeomAbs_Circle)
      continue;
    run.length = GCPnts_AbscissaPoint::Length(run.curve);
    const gp_Pnt middle = run.curve.Value(run.ParameterAt(run.length / 2));
    for (const bool end : {false, true}) {
      Walls w;
      const double in_ = std::min(0.01 * r, 0.01 * run.length);
      if (meetsAnother(run.curve.Value(end ? run.curve.LastParameter()
                                           : run.curve.FirstParameter()),
                       middle) ||
          !WallsAt(run, end ? run.length - in_ : in_, edgeFaces, r, &w))
        continue;
      gp_Trsf move;
      MoveAlong(run.curve, (end ? 1 : -1) * (in_ + 0.02 * r), &move);
      const Rest at = RestsAt(w, nullptr, move, r, in);
      if (at.touches[0] || at.touches[1]) return true;
    }
  }
  return false;
}

// The two sides of a notch a round goes over are one corner: what is made of
// either takes in the other.
void PickedRuns::JoinOverNotches(const TopoDS_Shape& body) {
  same_.resize(corners_.Extent() + 1);
  std::iota(same_.begin(), same_.end(), 0);
  std::vector<int> meeting(corners_.Extent() + 1);
  for (const PickRun& run : runs_)
    for (const int v : run.ends) meeting[v]++;
  std::vector<EndWalls> ends;
  for (const PickRun& run : runs_)
    for (int end = 0; end < 2; end++) {
      if (meeting[run.ends[end]] != 1 ||
          (run.curve.GetType() != GeomAbs_Line &&
           run.curve.GetType() != GeomAbs_Circle) ||
          TurnOf(run.pick.edge, edgeFaces_) < 0)
        continue;
      EndWalls e{&run, end};
      e.in = 0.01 * std::min(r_, run.length);
      e.known = WallsAt(run, end ? run.length - e.in : e.in, edgeFaces_, r_, &e.at);
      ends.push_back(e);
    }
  std::unique_ptr<BRepClass3d_SolidClassifier> in;
  std::set<std::pair<int, int>> seen;  // found from both its sides
  for (const EndWalls& from : ends) {
    Over least;
    const EndWalls* next = nullptr;
    for (const EndWalls& to : ends) {
      if (&from == &to) continue;
      const Over way = Facing(from, to);
      if (way.on && (!next || way.Length() < least.Length()))
        least = way, next = &to;
    }
    if (!next) continue;
    const int here = from.run->ends[from.end], there = next->run->ends[next->end];
    if (!seen.insert(std::minmax(here, there)).second) continue;
    if (!in) in = std::make_unique<BRepClass3d_SolidClassifier>(body);
    const Gap gap = GoesOver(from, least, r_, *in);
    if (gap == Gap::kFilled) continue;
    const bool rests = gap == Gap::kRests;
    if (rests) same_[std::max(here, there)] = std::min(here, there);
    PickGap g{corners_(here), corners_(there),
              Missing(least, BRep_Tool::Pnt(TopoDS::Vertex(corners_(here))),
                      BRep_Tool::Pnt(TopoDS::Vertex(corners_(there)))),
              rests};
    g.run[0] = int(from.run - runs_.data());
    g.run[1] = int(next->run - runs_.data());
    g.end[0] = from.end;
    g.end[1] = next->end;
    g.on[0] = least.length[0] - from.in - (least.then ? 0 : next->in);
    g.on[1] = least.then ? least.length[1] - next->in : 0;
    gaps_.push_back(g);
  }
  for (PickRun& run : runs_)
    for (int& v : run.ends) v = same_[v];
}

// A body's faces, each shell's biggest first: faces that are merged are laid
// on the first one's surface, and a patch let into a round wall has that cut
// open in the middle of the patch.
static TopoDS_Shape BiggestFirst(const TopoDS_Shape& s) {
  BRep_Builder b;
  TopoDS_Compound all;
  b.MakeCompound(all);
  for (TopExp_Explorer solid(s, TopAbs_SOLID); solid.More(); solid.Next()) {
    TopoDS_Solid of;
    b.MakeSolid(of);
    for (TopoDS_Iterator sh(solid.Current()); sh.More(); sh.Next()) {
      std::vector<std::pair<double, TopoDS_Shape>> faces;
      for (TopoDS_Iterator f(sh.Value()); f.More(); f.Next()) {
        GProp_GProps g;
        BRepGProp::SurfaceProperties(f.Value(), g);
        faces.push_back({g.Mass(), f.Value()});
      }
      std::stable_sort(faces.begin(), faces.end(), [](auto& x, auto& y) {
        return x.first > y.first;
      });
      TopoDS_Shell shell;
      b.MakeShell(shell);
      for (const auto& f : faces) b.Add(shell, f.second);
      shell.Closed(sh.Value().Closed());
      b.Add(of, shell);
    }
    b.Add(all, of);
  }
  return all;
}

// The body with a notch filled in under its rim, as deep as the round goes:
// the corner between the two walls swept along the picks either side of it
// until they meet.  Null where a wall curves away from the edge, or is
// narrower than the round.
TopoDS_Shape PickedRuns::Filled(const TopoDS_Shape& body,
                                const std::vector<PickGap>& gaps) const {
  BRepClass3d_SolidClassifier in(body);
  auto holds = [&](const gp_Pnt& p) {
    in.Perform(p, 1e-7);
    return in.State() == TopAbs_IN;
  };
  struct Side {
    const PickRun* run;
    bool end;
    Walls w;
    double deep, back = 0;

    // From the middle of the pick to a place on it, or beyond its end.
    gp_Trsf To(double beyond) const {
      gp_Trsf move;
      const double half = run->length / 2 + beyond;
      MoveAlong(run->curve, end ? half : -half, &move);
      return move;
    }
    gp_Pnt At(double a, double b, double beyond) const {
      return w.p.Translated((w.into[0] * a + w.into[1] * b) * deep)
          .Transformed(To(beyond));
    }
  };
  TopTools_ListOfShape bodies, blocks;
  bodies.Append(body);
  for (const PickGap& gap : gaps) {
    Side sides[2];
    for (int n = 0; n < 2; n++) {
      Side& side = sides[n];
      side.run = &runs_[gap.run[n]];
      side.end = gap.end[n];
      Walls& w = side.w;
      if (!WallsAt(*side.run, side.run->length / 2, edgeFaces_, r_, &w)) return {};
      side.deep = 1.2 * w.reach;
      // Not as far in as a circle's own middle.
      if (side.run->curve.GetType() == GeomAbs_Circle) {
        const gp_Circ c = side.run->curve.Circle();
        for (const gp_Vec& into : w.into)
          if (into.Dot(gp_Vec(w.p, c.Location())) > 0)
            side.deep = std::min(side.deep, (w.reach + c.Radius()) / 2);
      }
    }
    const double deep = std::min(sides[0].deep, sides[1].deep);
    for (Side& side : sides) {
      side.deep = deep;
      if (deep < 1.02 * side.w.reach) return {};
      for (int i = 0; i < 2; i++) {
        ShapeAnalysis_Surface on(BRep_Tool::Surface(side.run->walls[i][0]));
        for (const double k : {0.4, 0.8, 1.0}) {
          on.ValueOfUV(side.w.p.Translated(side.w.into[i] * (k * deep)), 1e-7);
          if (on.Gap() > 1e-6) return {};
        }
        // Nor on over an earlier round, where it would leave a ledge.
        if (!FlatAcross(*side.run, i, deep, edgeFaces_)) return {};
      }
      // Back under the pick, as far as the notch's side slants away there.
      for (const double k : {0.1, 0.4, 0.8, 1.3, 2.0}) {
        bool solid = true;
        for (const auto& [a, b] : std::vector<std::pair<double, double>>{
                 {0.02, 0.98}, {0.98, 0.02}, {0.98, 0.98}, {0.5, 0.5}})
          solid = solid && holds(side.At(a, b, -k * deep));
        for (int i = 1; solid && i < 4; i++)
          solid = holds(side.At(1e-3, 1e-3, -k * deep * i / 4));
        if (!solid) continue;
        side.back = k * deep;
        break;
      }
      if (side.back == 0) return {};
    }
    // On along one line or circle in one piece.
    const bool one = gap.on[1] == 0;
    for (int n = 0; n < (one ? 1 : 2); n++) {
      const Side& side = sides[n];
      const double length =
          side.back + gap.on[n] + (one ? sides[1].back : 0);
      BRepBuilderAPI_MakePolygon outline;
      for (const auto& [a, b] : std::vector<std::pair<double, double>>{
               {0, 0}, {1, 0}, {1, 1}, {0, 1}})
        outline.Add(side.At(a, b, -side.back));
      outline.Close();
      const TopoDS_Face section = BRepBuilderAPI_MakeFace(outline.Wire(), true);
      const BRepAdaptor_Curve& c = side.run->curve;
      const double way = side.end ? length : -length;
      if (c.GetType() == GeomAbs_Circle)
        blocks.Append(BRepPrimAPI_MakeRevol(section, c.Circle().Axis(),
                                            way / c.Circle().Radius()).Shape());
      else
        blocks.Append(BRepPrimAPI_MakePrism(
                          section, gp_Vec(c.Line().Direction()) * way).Shape());
    }
  }
  BRepAlgoAPI_Fuse fuse;
  fuse.SetArguments(bodies);
  fuse.SetTools(blocks);
  fuse.Build(CancelRange());
  if (!fuse.IsDone() || fuse.HasErrors()) return {};
  const TopoDS_Shape filled = UnifyWithinATurn(BiggestFirst(fuse.Shape())).shape;
  if (!BRepCheck_Analyzer(filled).IsValid() && BRepCheck_Analyzer(body).IsValid())
    return {};
  return filled;
}

}  // namespace occ
