// A round along lines and arcs made by sweeping what it takes along them.  With
// holes and notches in its way MakeFillet squeezes it in between, ends it at
// one of them or refuses; Fusion's runs on past as if they weren't there, and
// so does this, exactly.
#include "occ_bevel_parts.h"
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <array>

namespace occ {

namespace {

// A pick and what it goes on for past its ends.
struct Stretch {
  const PickRun* run;
  Walls middle;
  double past[2] = {0, 0};

  // The walls `s` along from the pick's start.
  Walls At(double s) const {
    gp_Trsf move;
    MoveAlong(run->curve, s - run->length / 2, &move);
    Walls w = middle;
    w.p.Transform(move);
    w.along.Transform(move);
    for (gp_Vec& v : w.into) v.Transform(move);
    return w;
  }
};

// Out of a wall, away from where the other one goes.
gp_Vec Out(const Walls& w, int i) {
  return (w.into[i] * w.into[i].Dot(w.into[1 - i]) - w.into[1 - i]).Normalized();
}

// Between the edge and the ball beside it.
TopoDS_Face Section(const Walls& w, double r) {
  const gp_Pnt touch[2] = {w.p.Translated(w.into[0] * w.reach),
                           w.p.Translated(w.into[1] * w.reach)};
  const gp_Pnt c = w.p.Translated((w.into[0] + w.into[1]).Normalized() *
                                  std::hypot(w.reach, r));
  const gp_Vec from(c, touch[0]), to(c, touch[1]);
  const gp_Circ ball(gp_Ax2(c, gp_Dir(from.Crossed(to)), gp_Dir(from)), r);
  const TopoDS_Vertex p = BRepBuilderAPI_MakeVertex(w.p),
                      a = BRepBuilderAPI_MakeVertex(touch[0]),
                      b = BRepBuilderAPI_MakeVertex(touch[1]);
  BRepBuilderAPI_MakeWire outline(BRepBuilderAPI_MakeEdge(p, a).Edge(),
                                  BRepBuilderAPI_MakeEdge(ball, a, b).Edge(),
                                  BRepBuilderAPI_MakeEdge(b, p).Edge());
  return BRepBuilderAPI_MakeFace(outline.Wire(), true);
}

// A thin strip on a wall, as far across as the ball touches it.
TopoDS_Face OnWall(const Walls& w, int i, double r) {
  const gp_Vec across = w.into[i] * w.reach, up = Out(w, i) * (0.02 * r);
  BRepBuilderAPI_MakePolygon outline(w.p, w.p.Translated(across),
                                     w.p.Translated(across + up),
                                     w.p.Translated(up), true);
  return BRepBuilderAPI_MakeFace(outline.Wire(), true);
}

TopoDS_Shape Sweep(const TopoDS_Face& section, const Stretch& s) {
  const double length = s.past[0] + s.run->length + s.past[1];
  const BRepAdaptor_Curve& c = s.run->curve;
  if (c.GetType() == GeomAbs_Line)
    return BRepPrimAPI_MakePrism(section, gp_Vec(c.Line().Direction()) * length);
  const double turn = length / c.Circle().Radius();
  if (turn > 2 * M_PI - 1e-9)
    return BRepPrimAPI_MakeRevol(section, c.Circle().Axis());
  return BRepPrimAPI_MakeRevol(section, c.Circle().Axis(), turn);
}

// Whether both walls have the same section all along a pick: flat ones along a
// line, and round an arc those turned about its axis.
bool SameSection(const Stretch& s,
                 const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
                 double r) {
  for (int i = 0; i < 2; i++)
    if (!FlatAcross(*s.run, i, s.middle.reach, edgeFaces)) return false;
  for (const double at : {0.02, 0.35, 0.8, 0.98}) {
    Walls w;
    if (!WallsAt(*s.run, at * s.run->length, edgeFaces, r, &w)) return false;
    const Walls want = s.At(at * s.run->length);
    for (int i = 0; i < 2; i++) {
      if (!w.into[i].IsEqual(want.into[i], 1e-7, 1e-7)) return false;
      const Handle(Geom_Surface) wall =
          BRep_Tool::Surface(s.run->walls[i][0]);
      for (const double k : {0.5, 1.0}) {
        GeomAPI_ProjectPointOnSurf foot(
            w.p.Translated(w.into[i] * (k * w.reach)), wall);
        if (foot.NbPoints() < 1 || foot.LowerDistance() > 1e-6) return false;
      }
    }
  }
  return true;
}

// Whether a pick's wall is part of the surface another's is on.
bool OneWall(const Stretch& s, int a, const Stretch& t, int b) {
  const Handle(Geom_Surface) wall = BRep_Tool::Surface(t.run->walls[b][0]);
  for (const double at : {0.1, 0.5, 0.9}) {
    const Walls w = s.At(at * s.run->length);
    for (const double k : {0.0, 1.0}) {
      GeomAPI_ProjectPointOnSurf foot(
          w.p.Translated(w.into[a] * (k * w.reach)), wall);
      if (foot.NbPoints() < 1 || foot.LowerDistance() > 1e-6) return false;
    }
  }
  return true;
}

// Whether a pick runs smoothly on into another with this wall going on as that
// one of its.
bool RunsOnInto(const Stretch& s, int a, const Stretch& t, int b) {
  for (const int end : {0, 1})
    for (const int other : {0, 1}) {
      const Walls x = s.At(end ? s.run->length : 0),
                  y = t.At(other ? t.run->length : 0);
      if (x.p.Distance(y.p) < 1e-6 &&
          gp_Vec(x.along).IsParallel(gp_Vec(y.along), 1e-6) &&
          x.into[a].IsEqual(y.into[b], 1e-6, 1e-6))
        return true;
    }
  return false;
}

// Whether the ball rests on each wall somewhere along the picks that have it,
// or that run smoothly on into those.  Over a hole it goes on as if the wall
// were there, but one that ends before it all the way along it comes to rest on
// in another way.
bool RestsOnAll(const std::vector<Stretch>& all, double r) {
  const int n = 2 * int(all.size());  // each pick's one wall and its other
  std::vector<bool> rests(n, false);
  for (int i = 0; i < n; i++)
    for (int k = 0; k < 9 && !rests[i]; k++) {
      const Stretch& s = all[i / 2];
      const Walls w = s.At(s.run->length * (k + 0.5) / 9);
      rests[i] = OnAnyOf(
          s.run->walls[i % 2],
          w.p.Translated(w.into[i % 2] * (w.reach * (1 - 1e-6))), r);
    }
  for (int i = 0; i < n; i++) {
    std::vector<int> same{i};
    std::vector<bool> seen(n, false);
    seen[i] = true;
    for (size_t k = 0; k < same.size() && !rests[i]; k++)
      for (int j = 0; j < n && !rests[i]; j++) {
        const Stretch &s = all[same[k] / 2], &t = all[j / 2];
        if (seen[j] || (!OneWall(s, same[k] % 2, t, j % 2) &&
                        !RunsOnInto(s, same[k] % 2, t, j % 2)))
          continue;
        seen[j] = true;
        same.push_back(j);
        rests[i] = rests[j];
      }
    if (!rests[i]) return false;
  }
  return true;
}

// Whether two picks beside each other on a wall are nearer than their two
// rounds: the second of those rests on the first (occ_bevel_thin.cc).
bool RunsInto(const Stretch& s, const Stretch& t) {
  bool share = false;
  for (int a = 0; a < 2; a++)
    for (int b = 0; b < 2; b++) share = share || OneWall(s, a, t, b);
  if (!share) return false;
  const BRepAdaptor_Curve& c = t.run->curve;
  const double both = (s.middle.reach + t.middle.reach) * (1 - 1e-6);
  for (const double at : {0.1, 0.3, 0.5, 0.7, 0.9}) {
    const gp_Pnt p = s.At(at * s.run->length).p;
    // Along one line there is only a notch between them.
    if ((c.GetType() == GeomAbs_Line ? c.Line().Distance(p)
                                     : c.Circle().Distance(p)) < 1e-6)
      return false;
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   t.run->pick.edge);
    if (gap.IsDone() && gap.Value() < both) return true;
  }
  return false;
}

// How far past an end the strip goes before it is out of the body, down an end
// that slopes away; below 0 when it isn't within twice the ball's reach, for it
// runs into something, or under a notch or over a step, where the round goes on
// by a way of its own.
double Clears(const Stretch& s, int end, double r,
              BRepClass3d_SolidClassifier& body) {
  const double reach = s.middle.reach;
  auto holds = [&](const gp_Pnt& p) {
    body.Perform(p, 1e-7);
    return body.State() != TopAbs_OUT;
  };
  auto past = [&](double by) { return s.At(end ? s.run->length + by : -by); };
  auto out = [&](const Walls& w) { return !HeldInStrip(w, r, holds); };
  // An end that slopes away has body a hair past the edge's own end, just under
  // it; a notch or a step only further down.
  const Walls near = past(1e-5 * reach);
  if (!holds(near.p.Translated((near.into[0] + near.into[1]) * (0.02 * reach))))
    return out(near) ? 0.02 * reach : -1;
  for (const double k : {0.1, 0.25, 0.5, 1.0, 1.5, 2.0})
    if (out(past(k * reach))) return 1.2 * k * reach;
  return -1;
}

}  // namespace

TopoDS_Shape FilletSwept(const TopoDS_Shape& body,
                         const std::vector<SelectedEdge>& picked, double r) {
  const PickedRuns runs(body, picked, r);
  if (!runs.Fine()) return {};
  const auto& edgeFaces = runs.FacesOfEdges();
  if (runs.Gaps().empty() && !InTheWayOf(body, picked, r)) return {};

  std::vector<Stretch> all;
  for (const PickRun& run : runs.Runs()) {
    Stretch s{&run};
    if ((run.curve.GetType() != GeomAbs_Line &&
         run.curve.GetType() != GeomAbs_Circle) ||
        TurnOf(run.pick.edge, edgeFaces) <= 0 ||
        !WallsAt(run, run.length / 2, edgeFaces, r, &s.middle) ||
        !SameSection(s, edgeFaces, r))
      return {};
    // Round an arc no wider than the ball there is nothing for it to roll on.
    if (run.curve.GetType() == GeomAbs_Circle) {
      const gp_Circ c = run.curve.Circle();
      for (const gp_Vec& into : s.middle.into)
        if (into.Dot(gp_Vec(s.middle.p, c.Location())) > 1e-9 &&
            c.Radius() < s.middle.reach - 1e-9)
          return {};
    }
    all.push_back(s);
  }
  if (!RestsOnAll(all, r)) return {};
  for (size_t i = 0; i < all.size(); i++)
    for (size_t j = 0; j < all.size(); j++) {
      bool meet = i == j;
      for (const int v : all[i].run->ends)
        for (const int u : all[j].run->ends) meet = meet || u == v;
      if (!meet && RunsInto(all[i], all[j])) return {};
    }

  BRepClass3d_SolidClassifier in(body);
  std::vector<std::array<bool, 2>> goesOn(all.size(), {false, false});
  for (const PickGap& gap : runs.Gaps())
    for (int n = 0; n < 2; n++) {
      goesOn[gap.run[n]][gap.end[n]] = true;
      // On one line or circle they meet somewhere over the gap: where one ended
      // on the notch's own corner, OCC's cut came back empty.
      const double on = gap.on[1] == 0 ? gap.on[0] * (n ? 0.57 : 0.43) : gap.on[n];
      all[gap.run[n]].past[gap.end[n]] = on;
    }
  for (int i = 0; i < (int)all.size(); i++)
    for (int end = 0; end < 2; end++) {
      if (goesOn[i][end]) continue;
      const Walls here = all[i].At(end ? all[i].run->length : 0);
      int others = 0;
      bool fits = false, covered = false;
      for (int j = 0; j < (int)all.size(); j++)
        for (int other = 0; other < 2; other++) {
          if (i == j && end == other) continue;
          const Walls there = all[j].At(other ? all[j].run->length : 0);
          if (here.p.Distance(there.p) > 1e-6) continue;
          others++;
          // On from here, the way this pick ends.
          const gp_Vec on = gp_Vec(here.along) * (end ? 1 : -1);
          const gp_Vec from = gp_Vec(there.along) * (other ? -1 : 1);
          if (on.IsEqual(from, 1e-6, 1e-6)) {
            for (int a = 0; a < 2; a++)
              fits = fits || (here.into[0].IsEqual(there.into[a], 1e-6, 1e-6) &&
                              here.into[1].IsEqual(there.into[1 - a], 1e-6, 1e-6));
            covered = fits;
            continue;
          }
          // Round an outside corner of the wall they share, what this strip
          // would take beyond its end the other takes, unless it reaches less
          // far in: a top's round goes on past an upright that hardly turns.
          for (int a = 0; a < 2; a++)
            for (int b = 0; b < 2; b++)
              if (Out(here, a).IsEqual(Out(there, b), 1e-6, 1e-6) &&
                  on.Dot(there.into[b]) < -1e-6) {
                fits = true;
                covered = here.reach < there.reach * (1 + 1e-6);
              }
        }
      if (others > 1 || (others == 1 && !fits)) return {};
      if (covered) continue;
      const double past = Clears(all[i], end, r, in);
      if (past < 0) return {};
      all[i].past[end] = past;
    }

  // What stands on a wall there isn't to be cut off at its foot.
  TopTools_ListOfShape of, strips;
  of.Append(body);
  for (const Stretch& s : all)
    for (int i = 0; i < 2; i++)
      strips.Append(Sweep(OnWall(s.At(-s.past[0]), i, r), s));
  BRepAlgoAPI_Common standing;
  standing.SetArguments(of);
  standing.SetTools(strips);
  standing.Build(CancelRange());
  if (!standing.IsDone() ||
      AdaptiveVolume(standing.Shape(), 1e-6) > 1e-9 * r * r * r)
    return {};

  // One stretch at a time: of a whole rim's strip in one piece OCC took half
  // and left the rest standing, the same in the cut and in what both share.
  // Two of them meeting at an outside corner it can hold together by a point
  // with a tolerance of the round's own size, and not in the other order.
  const double loose = std::max(1e-3 * r, 2 * Loosest(body));
  auto without = [&](const std::vector<Stretch>& of) {
    TopoDS_Shape left = body;
    for (const Stretch& s : of) {
      const TopoDS_Shape strip = Sweep(Section(s.At(-s.past[0]), r), s);
      const double due = AdaptiveVolume(
          BRepAlgoAPI_Common(left, strip, CancelRange()).Shape(), 1e-7);
      BRepAlgoAPI_Cut cut(left, strip, CancelRange());
      if (!cut.IsDone() || cut.Shape().IsNull() ||
          Loosest(cut.Shape()) > loose ||
          std::abs(VolumeLost(left, cut.Shape(), 1e-7) - due) >
              1e-4 * AdaptiveVolume(strip, 1e-6))
        return TopoDS_Shape();
      left = cut.Shape();
    }
    return left;
  };
  TopoDS_Shape out = without(all);
  if (out.IsNull()) out = without({all.rbegin(), all.rend()});
  if (out.IsNull()) return {};
  BRepClass3d_SolidClassifier left(out);
  for (const Stretch& s : all) {
    const int n = std::clamp(int(s.run->length / r), 3, 12);
    for (int k = 0; k < n; k++) {
      const Walls w = s.At(s.run->length * (k + 0.5) / n);
      left.Perform(w.p.Translated((w.into[0] + w.into[1]) * (0.1 * w.reach)), 1e-7);
      if (left.State() == TopAbs_IN) return {};
    }
  }
  return RequireMergedBevel(out, "fillet", body);
}

}  // namespace occ
