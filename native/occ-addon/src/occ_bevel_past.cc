// A bevel with a hole, a slot or a pocket in its way.  MakeChamfer and
// MakeFillet stop at a face they weren't given; Fusion's bevel runs on past
// the hole, and the hole is still there afterwards.
#include "occ_bevel_parts.h"
#include <BRepTools.hxx>
#include <set>
#include <algorithm>
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepBndLib.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <TopTools_MapOfShape.hxx>

namespace occ {

// Whether the bevel's edges on the body without its hollows lie mostly on the
// body itself.  A lens case's underside is 0.4 mm wide beside the edge, and
// the face beyond it was closed up as a hollow: the round then ran along
// where that strip would have gone on, 7% bigger than Fusion's.
static bool RestsOnBody(const TopoDS_Shape& body, const TopoDS_Shape& whole,
                        const TopoDS_Shape& bevelled,
                        const std::vector<SelectedEdge>& picked, int mostOff) {
  // The bevel's own faces: those with a point off the unbevelled body.
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(bevelled, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto off = [](const TopoDS_Shape& s, const gp_Pnt& p) {
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(), s);
    return !gap.IsDone() || gap.Value() > 1e-5;
  };
  TopExp_Explorer skin(whole, TopAbs_SHELL), own(body, TopAbs_SHELL);
  if (!skin.More() || !own.More()) return false;
  TopTools_MapOfShape made;
  for (TopExp_Explorer f(bevelled, TopAbs_FACE); f.More(); f.Next()) {
    BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    BRepClass_FaceClassifier in;
    for (const double t : {0.5, 0.31, 0.77}) {
      const gp_Pnt2d uv(s.FirstUParameter() * (1 - t) + s.LastUParameter() * t,
                        (s.FirstVParameter() + s.LastVParameter()) / 2);
      in.Perform(TopoDS::Face(f.Current()), uv, 1e-7);
      if (in.State() != TopAbs_IN) continue;
      if (off(skin.Current(), s.Value(uv.X(), uv.Y()))) made.Add(f.Current());
      break;
    }
  }
  for (int i = 1; i <= edgeFaces.Extent(); i++) {
    if (edgeFaces(i).Extent() != 2) continue;
    const bool a = made.Contains(edgeFaces(i).First());
    const bool b = made.Contains(edgeFaces(i).Last());
    if (a == b) continue;
    const BRepAdaptor_Curve c(TopoDS::Edge(edgeFaces.FindKey(i)));
    int lost = 0;
    for (int k = 1; k < 10; k++)
      if (off(own.Current(), c.Value(c.FirstParameter() * (1 - k / 10.0) +
                                     c.LastParameter() * k / 10.0)))
        lost++;
    if (lost > mostOff) return false;
  }
  return true;
}

// The faces nearer the picks than `reach`, other than those `beside` them: the
// ones the bevel is between, and those it ends against.  With `walls` also the
// faces those run smoothly on into: a round made earlier, that the ball rolls
// on over, is no part of a hole beside it.
static TopTools_IndexedMapOfShape WithinReach(
    const TopoDS_Shape& body, const std::vector<SelectedEdge>& picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
    const TopTools_IndexedDataMapOfShapeListOfShape& cornerFaces, double reach,
    TopTools_MapOfShape& beside, bool walls = false) {
  BRep_Builder bb;
  TopoDS_Compound edges;
  bb.MakeCompound(edges);
  for (const auto& se : picked) {
    bb.Add(edges, se.edge);
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge)) beside.Add(f);
    for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
      for (const TopoDS_Shape& f : cornerFaces.FindFromKey(v.Current()))
        beside.Add(f);
  }
  Bnd_Box around;
  BRepBndLib::Add(edges, around);
  around.Enlarge(reach);
  TopTools_IndexedMapOfShape all, near;
  TopExp::MapShapes(body, TopAbs_FACE, all);
  for (int i = 1; i <= all.Extent(); i++) {
    Bnd_Box box;
    BRepBndLib::Add(all(i), box);
    if (beside.Contains(all(i)) || around.IsOut(box)) continue;
    BRepExtrema_DistShapeShape gap(edges, all(i));
    if (gap.IsDone() && gap.Value() < reach) near.Add(all(i));
  }
  if (!walls) return near;
  for (const TopoDS_Face& f : CarriedOn(picked, edgeFaces, reach)) beside.Add(f);
  TopTools_IndexedMapOfShape others;
  for (int i = 1; i <= near.Extent(); i++)
    if (!beside.Contains(near(i))) others.Add(near(i));
  return others;
}

// The faces the ones beside the picks (or `only` one of them) run smoothly on
// into where that is nearer than `reach`, along most of a pick: the earlier
// round of an edge, not that of a hole's mouth.
std::vector<TopoDS_Face> CarriedOn(
    const std::vector<SelectedEdge>& picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces, double reach,
    const TopoDS_Face* only) {
  std::vector<TopoDS_Face> further;
  TopTools_MapOfShape have;
  for (const auto& se : picked) {
    const BRepAdaptor_Curve c(se.edge);
    std::vector<TopoDS_Shape> at;
    const int n = 7;
    for (int k = 0; k < n; k++)
      at.push_back(BRepBuilderAPI_MakeVertex(
          c.Value(c.FirstParameter() + (c.LastParameter() - c.FirstParameter()) *
                                           (k + 0.5) / n)).Vertex());
    for (const TopoDS_Shape& side : edgeFaces.FindFromKey(se.edge)) {
      if (only && !side.IsSame(*only)) continue;
      std::vector<TopoDS_Shape> todo{side};
      TopTools_MapOfShape seen;
      seen.Add(side);
      while (!todo.empty()) {
        const TopoDS_Shape f = todo.back();
        todo.pop_back();
        // How many of the places along the pick each next face is beside.
        TopTools_IndexedDataMapOfShapeListOfShape next;
        for (TopExp_Explorer e(f, TopAbs_EDGE); e.More(); e.Next()) {
          const TopoDS_Edge joint = TopoDS::Edge(e.Current());
          if (BRep_Tool::Degenerated(joint) || joint.IsSame(se.edge) ||
              edgeFaces.FindFromKey(joint).Extent() != 2 ||
              TurnOf(joint, edgeFaces) != 0)
            continue;
          const TopTools_ListOfShape& two = edgeFaces.FindFromKey(joint);
          const TopoDS_Shape g = two.First().IsSame(f) ? two.Last() : two.First();
          if (seen.Contains(g)) continue;
          if (!next.Contains(g)) next.Add(g, TopTools_ListOfShape());
          next.ChangeFromKey(g).Append(joint);
        }
        for (int i = 1; i <= next.Extent(); i++) {
          int beside = 0;
          for (const TopoDS_Shape& p : at)
            for (const TopoDS_Shape& joint : next(i)) {
              BRepExtrema_DistShapeShape gap(p, joint);
              if (!gap.IsDone() || gap.Value() > reach) continue;
              beside++;
              break;
            }
          if (2 * beside <= n) continue;
          seen.Add(next.FindKey(i));
          todo.push_back(next.FindKey(i));
          if (have.Add(next.FindKey(i)))
            further.push_back(TopoDS::Face(next.FindKey(i)));
        }
      }
    }
  }
  return further;
}

// Whether a point lies over one of the faces, no further off than half `r`.
bool OnAnyOf(const std::vector<TopoDS_Face>& faces, const gp_Pnt& p, double r) {
  for (const TopoDS_Face& f : faces) {
    GeomAPI_ProjectPointOnSurf foot(p, BRep_Tool::Surface(f));
    if (foot.NbPoints() == 0 || foot.LowerDistance() > 0.5 * r) continue;
    BRepClass_FaceClassifier on;
    on.Perform(f, foot.NearestPoint(), 1e-7);
    // On the line between two of them, too.
    if (on.State() != TopAbs_OUT) return true;
  }
  return false;
}

bool InTheWayOf(const TopoDS_Shape& body,
                const std::vector<SelectedEdge>& picked, double size) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces, cornerFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_FACE, cornerFaces);
  TopTools_MapOfShape beside;
  return !WithinReach(body, picked, edgeFaces, cornerFaces, size * (1 - 1e-6),
                      beside)
              .IsEmpty();
}

namespace {

// Whether the ball rests on each of an edge's two walls near one place of it.
struct Rest {
  double length;  // of the edge it stands for
  bool on[2];
};

// That at `n` places along an edge; none where it can't be told.
std::vector<Rest> RestsAlong(const TopoDS_Edge& edge,
                             const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
                             BRepClass3d_SolidClassifier& in, double r, int n) {
  std::vector<Rest> all;
  const TopTools_ListOfShape& two = edgeFaces.FindFromKey(edge);
  if (two.Extent() != 2) return {};
  auto holds = [&](const gp_Pnt& p) {
    in.Perform(p, 1e-7);
    return in.State() == TopAbs_IN;
  };
  const TopoDS_Face face[2] = {TopoDS::Face(two.First()),
                               TopoDS::Face(two.Last())};
  const std::vector<TopoDS_Face> further[2] = {
      CarriedOn({{edge, face[0]}}, edgeFaces, r, &face[0]),
      CarriedOn({{edge, face[1]}}, edgeFaces, r, &face[1])};
  const double outside = TurnOf(edge, edgeFaces) < 0 ? -1 : 1;
  const BRepAdaptor_Curve c(edge);
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  for (int k = 0; k < n; k++) {
    gp_Pnt p;
    gp_Vec along;
    c.D1(u0 + (u1 - u0) * (k + 0.5) / n, p, along);
    Rest here{along.Magnitude() * (u1 - u0) / n, {false, false}};
    gp_Vec out[2];
    for (int i = 0; i < 2; i++) {
      double a, b;
      const Handle(Geom2d_Curve) on =
          BRep_Tool::CurveOnSurface(edge, face[i], a, b);
      if (on.IsNull()) return {};
      const gp_Pnt2d uv = on->Value(a + (b - a) * (k + 0.5) / n);
      const BRepAdaptor_Surface s(face[i]);
      gp_Pnt at;
      gp_Vec du, dv;
      s.D1(uv.X(), uv.Y(), at, du, dv);
      out[i] = du.Crossed(dv);
      if (out[i].Magnitude() < 1e-12) return {};
      out[i].Normalize();
      if (face[i].Orientation() == TopAbs_REVERSED) out[i].Reverse();
    }
    const double turn = out[0].Angle(out[1]);
    if (turn < 1e-3 || turn > M_PI - 1e-3) return {};
    for (int i = 0; i < 2; i++) {
      // Across the face, away from the other one, to where the ball rests.
      gp_Vec in = out[i] * out[i].Dot(out[1 - i]) - out[1 - i];
      in.Normalize();
      const gp_Pnt rest =
          p.Translated(in * (outside * r * std::tan(turn / 2)));
      GeomAPI_ProjectPointOnSurf foot(rest, BRep_Tool::Surface(face[i]));
      if (foot.NbPoints() == 0) continue;
      const gp_Pnt q = foot.NearestPoint();
      BRepClass_FaceClassifier on;
      on.Perform(face[i], q, 1e-7);
      // Off this face a wall can still carry straight on in the next: body
      // just under it and none just over.  Asking the body for every point
      // took 14 s on one of 15 edges with spline faces.
      const gp_Vec over = out[i] * (0.01 * r);
      here.on[i] = on.State() == TopAbs_IN ||
                   (holds(q.Translated(-over)) && !holds(q.Translated(over))) ||
                   OnAnyOf(further[i], rest, r);
    }
    all.push_back(here);
  }
  return all;
}

}  // namespace

bool TouchesBoth(const TopoDS_Shape& body,
                 const std::vector<SelectedEdge>& picked, double r) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  BRepClass3d_SolidClassifier in(body);
  double length = 0, touched[2] = {0, 0};
  // Most of the length is what counts, and asking the body takes 10 ms a time on
  // a big one: 12 places on each of 25 edges came to 12 s.
  const int n = std::clamp(60 / int(picked.size()), 3, 12);
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge)) return false;
    const auto all = RestsAlong(se.edge, edgeFaces, in, r, n);
    if (all.empty()) return false;
    const bool outside = TurnOf(se.edge, edgeFaces) >= 0;
    for (const Rest& here : all) {
      length += here.length;
      for (int i = 0; i < 2; i++)
        if (outside && here.on[i]) touched[i] += here.length;
    }
  }
  return std::min(touched[0], touched[1]) > length / 2;
}

namespace {

// An edge of the body before that a finished round ends on.
struct EndsOn {
  TopoDS_Edge edge;
  gp_Pnt at;
};

// Those near the picks.  Only where the round doesn't run smoothly into the
// face beyond, as it does where the ball rests on it.
std::vector<EndsOn> EdgesRestedOn(
    const TopoDS_Shape& before, const TopoDS_Shape& after,
    const std::vector<TopoDS_Edge>& picked, double r,
    const TopTools_IndexedDataMapOfShapeListOfShape& were) {
  // MakeFillet fits its surfaces to 1e-4.
  const double by = std::min(2e-4, 0.01 * r);
  std::set<const Geom_Surface*> had;
  TopLoc_Location at;
  for (TopExp_Explorer f(before, TopAbs_FACE); f.More(); f.Next())
    had.insert(BRep_Tool::Surface(TopoDS::Face(f.Current()), at).get());
  Bnd_Box round;
  for (const TopoDS_Edge& e : picked) BRepBndLib::Add(e, round);
  round.Enlarge(2 * r);
  std::vector<std::pair<TopoDS_Edge, Bnd_Box>> near;
  for (int i = 1; i <= were.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(were.FindKey(i));
    if (BRep_Tool::Degenerated(e) ||
        std::any_of(picked.begin(), picked.end(),
                    [&](const TopoDS_Edge& p) { return p.IsSame(e); }))
      continue;
    Bnd_Box box;
    BRepBndLib::Add(e, box);
    box.Enlarge(by);
    if (!round.IsOut(box)) near.push_back({e, box});
  }
  std::vector<EndsOn> all;
  TopTools_IndexedDataMapOfShapeListOfShape now;
  TopExp::MapShapesAndAncestors(after, TopAbs_EDGE, TopAbs_FACE, now);
  for (int i = 1; i <= now.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(now.FindKey(i));
    if (BRep_Tool::Degenerated(e) || now(i).Extent() != 2) continue;
    const TopoDS_Face a = TopoDS::Face(now(i).First()),
                      b = TopoDS::Face(now(i).Last());
    const bool old = had.count(BRep_Tool::Surface(a, at).get()) > 0;
    if (old == (had.count(BRep_Tool::Surface(b, at).get()) > 0)) continue;
    gp_Dir na, nb;
    if (!NormalAlongEdge(a, e, 0.5, na) || !NormalAlongEdge(b, e, 0.5, nb) ||
        na.Angle(nb) < 0.05)
      continue;
    const BRepAdaptor_Curve c(e);
    std::vector<gp_Pnt> places;
    for (const double t : {0.2, 0.5, 0.8})
      places.push_back(
          c.Value(c.FirstParameter() * (1 - t) + c.LastParameter() * t));
    // A round's end sets off along the wall it leaves.
    if (places[0].Distance(places[2]) < 0.12 * r) continue;
    for (const auto& [o, box] : near) {
      bool along = true;
      for (const gp_Pnt& p : places) along = along && !box.IsOut(p);
      for (size_t k = 0; along && k < places.size(); k++) {
        BRepExtrema_DistShapeShape gap(
            BRepBuilderAPI_MakeVertex(places[k]).Vertex(), o);
        along = gap.IsDone() && gap.Value() < by;
      }
      // One of the two that met there, on a surface made anew, is no round.
      if (along)
        for (const TopoDS_Shape& f : were.FindFromKey(o))
          for (const double t : {0.02, 0.25, 0.5, 0.75, 0.98}) {
            gp_Dir n;
            along = along && !(NormalAlongEdge(TopoDS::Face(f), o, t, n) &&
                               n.Angle(old ? nb : na) < 0.05);
          }
      if (along) all.push_back({o, places[1]});
    }
  }
  return all;
}

// Whether the picks' round rests on both walls before a place, and after it.
std::pair<bool, bool> RestsEitherSide(
    const TopoDS_Edge& pick, const gp_Pnt& at,
    const std::vector<TopoDS_Edge>& picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
    BRepClass3d_SolidClassifier& in, double r) {
  bool rests[2] = {false, false};
  const int n = 12;
  const BRepAdaptor_Curve c(pick);
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  int nearest = 0;
  for (int k = 1; k < n; k++)
    if (c.Value(u0 + (u1 - u0) * (k + 0.5) / n).Distance(at) <
        c.Value(u0 + (u1 - u0) * (nearest + 0.5) / n).Distance(at))
      nearest = k;
  const auto here = RestsAlong(pick, edgeFaces, in, r, n);
  for (int k = 0; k < (int)here.size(); k++)
    if (k != nearest && here[k].on[0] && here[k].on[1])
      rests[k > nearest] = true;
  for (const int end : {0, 1}) {
    if (rests[end]) continue;
    gp_Pnt p, q;
    gp_Vec d, e;
    c.D1(end ? u1 : u0, p, d);
    for (const TopoDS_Edge& next : picked) {
      if (next.IsSame(pick)) continue;
      const BRepAdaptor_Curve on(next);
      for (const double u : {on.FirstParameter(), on.LastParameter()}) {
        on.D1(u, q, e);
        if (p.Distance(q) > 1e-6 || !d.IsParallel(e, 1e-2)) continue;
        for (const Rest& there : RestsAlong(next, edgeFaces, in, r, n))
          rests[end] = rests[end] || (there.on[0] && there.on[1]);
      }
    }
  }
  return {rests[0], rests[1]};
}

}  // namespace

bool RestsOnObstacle(const TopoDS_Shape& before, const TopoDS_Shape& after,
                     const std::vector<TopoDS_Edge>& picked, double r) {
  TopTools_IndexedDataMapOfShapeListOfShape were;
  TopExp::MapShapesAndAncestors(before, TopAbs_EDGE, TopAbs_FACE, were);
  const auto all = EdgesRestedOn(before, after, picked, r, were);
  if (all.empty()) return false;
  BRepClass3d_SolidClassifier in(before);
  for (const EndsOn& o : all) {
    // The pick whose round it is: the nearest, of those beside one of its
    // faces first.
    TopoDS_Edge pick;
    double off = RealLast(), reach = 0;
    bool shares = false;
    const TopoDS_Vertex v = BRepBuilderAPI_MakeVertex(o.at);
    for (const TopoDS_Edge& p : picked) {
      if (!were.Contains(p) || were.FindFromKey(p).Extent() != 2) continue;
      bool beside = false;
      for (const TopoDS_Shape& f : were.FindFromKey(p))
        for (const TopoDS_Shape& g : were.FindFromKey(o.edge))
          beside = beside || f.IsSame(g);
      gp_Dir a, b;
      BRepExtrema_DistShapeShape gap(v, p);
      if (!gap.IsDone() ||
          !NormalAlongEdge(TopoDS::Face(were.FindFromKey(p).First()), p, 0.5, a) ||
          !NormalAlongEdge(TopoDS::Face(were.FindFromKey(p).Last()), p, 0.5, b))
        continue;
      const double far = r * std::tan(a.Angle(b) / 2);
      if (beside < shares || (beside == shares && gap.Value() >= off * far))
        continue;
      pick = p, reach = far, off = gap.Value() / far, shares = beside;
    }
    // Nearer the end of its reach than this it moves the ball by less than 1%
    // of the radius.
    if (pick.IsNull() || off > 0.86) continue;
    const auto [first, second] =
        RestsEitherSide(pick, o.at, picked, were, in, r);
    if (!first && !second) continue;
    // Something standing, or a hole: on a piece cut through one its rim is no
    // longer an outline of its own, but its wall still curves round nothing.
    bool within = false, inner = TurnOf(o.edge, were) < 0;
    const BRepAdaptor_Curve rim(o.edge);
    gp_Pnt middle;
    gp_Vec on, bend;
    rim.D2(0.5 * (rim.FirstParameter() + rim.LastParameter()), middle, on, bend);
    if (on.Magnitude() > 1e-12) {
      bend -= on * (bend.Dot(on) / on.SquareMagnitude());
      bend /= on.SquareMagnitude();
    }
    for (const TopoDS_Shape& f : were.FindFromKey(o.edge)) {
      bool outer = false;
      for (TopExp_Explorer e(BRepTools::OuterWire(TopoDS::Face(f)), TopAbs_EDGE);
           e.More(); e.Next())
        outer = outer || e.Current().IsSame(o.edge);
      bool wall = false;
      for (const TopoDS_Shape& w : were.FindFromKey(pick))
        wall = wall || w.IsSame(f);
      gp_Dir out;
      inner = inner || !outer ||
              (!wall && NormalAlongEdge(TopoDS::Face(f), o.edge, 0.5, out) &&
               bend.Dot(gp_Vec(out)) > 1e-3 / r);
    }
    if (first && second) {
      within = true;
      for (TopExp_Explorer e(o.edge, TopAbs_VERTEX); e.More(); e.Next()) {
        BRepExtrema_DistShapeShape gap(e.Current(), pick);
        within = within && gap.IsDone() && gap.Value() < reach;
      }
    }
    if (inner || within) return true;
  }
  return false;
}

// The hollows the faces `near` are of: everything reached from there without
// crossing the faces beside the bevel.  From a hole that comes out through
// another face that is the rest of the body, so `narrow` stops at outside
// edges.  What meets a face beside at an inside corner stands on it and is
// none: closed up with a hole, a post was cut down with the rest, and a small
// boss left hanging in the air over what the bevel took.
static TopTools_IndexedMapOfShape Hollows(
    const TopTools_IndexedMapOfShape& near, const TopTools_MapOfShape& beside,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces, bool narrow) {
  TopTools_IndexedMapOfShape hollow, seen;
  for (int k = 1; k <= near.Extent(); k++) {
    if (seen.Contains(near(k))) continue;
    TopTools_IndexedMapOfShape one;
    one.Add(near(k));
    bool closes = true;
    for (int i = 1; i <= one.Extent(); i++) {
      seen.Add(one(i));
      for (TopExp_Explorer e(one(i), TopAbs_EDGE); e.More(); e.Next()) {
        const int turn = TurnOf(TopoDS::Edge(e.Current()), edgeFaces);
        for (const TopoDS_Shape& f : edgeFaces.FindFromKey(e.Current()))
          if (beside.Contains(f))
            closes = closes && turn >= 0;
          else if (!narrow || turn <= 0 || near.Contains(f))
            one.Add(f);
      }
    }
    for (int i = 1; closes && i <= one.Extent(); i++) hollow.Add(one(i));
  }
  return hollow;
}

// Whether there is little enough round a hollow to close it up soon.  The time
// goes by the edges of the faces that have to be run on (247 took 0.1 s, 1,016
// over two minutes), and by how many of those there are: none with more than 12
// has been closed on a real body, and 107 round a knurled grip took half a
// minute to fail.
static bool FewRound(
    const TopTools_IndexedMapOfShape& hollow,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  TopTools_IndexedMapOfShape round, edges;
  for (int i = 1; i <= hollow.Extent(); i++)
    for (TopExp_Explorer e(hollow(i), TopAbs_EDGE); e.More(); e.Next())
      for (const TopoDS_Shape& f : edgeFaces.FindFromKey(e.Current()))
        if (!hollow.Contains(f)) round.Add(f);
  if (round.Extent() > 24) return false;
  for (int i = 1; i <= round.Extent(); i++)
    TopExp::MapShapes(round(i), TopAbs_EDGE, edges);
  return edges.Extent() <= 400;
}

// The body with some faces closed up; null when that can't be done soon.
static TopoDS_Shape Closed(const TopoDS_Shape& body,
                           const TopTools_IndexedMapOfShape& hollow) {
  if (hollow.IsEmpty()) return {};
  std::vector<TopoDS_Face> faces;
  for (int i = 1; i <= hollow.Extent(); i++)
    faces.push_back(TopoDS::Face(hollow(i)));
  if (!ClosesQuickly(body, faces)) return {};
  BRepAlgoAPI_Defeaturing close;
  close.SetShape(body);
  for (const TopoDS_Face& f : faces) close.AddFaceToRemove(f);
  close.SetRunParallel(false);
  close.SetToFillHistory(false);
  close.Build(CancelRange());
  if (!close.IsDone() || close.HasErrors() || close.HasWarnings()) return {};
  return AdaptiveVolume(close.Shape(), 1e-7) > AdaptiveVolume(body, 1e-7)
             ? close.Shape()
             : TopoDS_Shape();
}

// The bevel made on the body with `hollow` closed up, and what it took off
// taken off the body itself.
static TopoDS_Shape BevelClosed(const TopoDS_Shape& body,
                                const std::vector<SelectedEdge>& picked,
                                const char* what,
                                const std::vector<BevelWay>& ways, bool first,
                                const TopTools_IndexedMapOfShape& hollow) {
  const TopoDS_Shape whole = Closed(body, hollow);
  if (whole.IsNull()) return {};
  std::vector<SelectedEdge> here;
  for (const auto& se : picked) {
    here.push_back(SamePickIn(whole, se));
    if (here.back().edge.IsNull()) break;
  }
  if (here.back().edge.IsNull()) return {};
  const TopoDS_Shape bevelled = FirstBevel(ways, whole, here);
  if (bevelled.IsNull()) return {};
  if (!RestsOnBody(body, whole, bevelled, here, first ? 7 : 4)) return {};
  BRepAlgoAPI_Cut off(whole, bevelled, CancelRange());
  BRepAlgoAPI_Cut on(bevelled, whole, CancelRange());
  if (!off.IsDone() || !on.IsDone()) return {};
  const double takes = AdaptiveVolume(off.Shape(), 1e-6);
  const double adds = AdaptiveVolume(on.Shape(), 1e-6);
  if (!(takes > 0)) return {};
  TopoDS_Shape out = BRepAlgoAPI_Cut(body, off.Shape(), CancelRange()).Shape();
  const double took = VolumeLost(body, out, 1e-6);
  if (took > takes * (1 + 1e-4) || took < (first ? 0.5 : 0.95) * takes)
    return {};
  if (adds > 1e-6 * takes) {
    const TopoDS_Shape filled =
        BRepAlgoAPI_Fuse(out, on.Shape(), CancelRange()).Shape();
    // Short of all of it, some went into the hollow.
    if (std::abs(VolumeLost(filled, out, 1e-6) - adds) > 1e-3 * adds) return {};
    out = filled;
  }
  return RequireValidBevel(out, what, body, true);
}

// The hollows in the bevel's way are closed up, the bevel is made on the body
// without them, and what it took off is taken off the body itself.
TopoDS_Shape BevelPastHollows(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double size, const char* what,
                              const std::vector<BevelWay>& ways,
                              bool first) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces, cornerFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_FACE, cornerFaces);
  std::vector<BevelWay> tries;
  int before = 0;
  for (const auto& [walls, narrow] :
       {std::pair(false, false), {false, true}, {true, false}, {true, true}}) {
    TopTools_MapOfShape beside;
    const TopTools_IndexedMapOfShape near =
        WithinReach(body, picked, edgeFaces, cornerFaces,
                    (first ? 1 : 1.5) * size, beside, walls);
    if (near.IsEmpty()) return FirstBevel(tries, body, picked);
    const TopTools_IndexedMapOfShape hollow =
        Hollows(near, beside, edgeFaces, narrow);
    // A refusal has to come soon: closing up among splines took half a minute
    // to fail, and with hundreds of faces it never worked.  Sixteen faces inside
    // a Pi case took 43 s, for a chamfer OCC makes at once.
    if (hollow.Extent() > (narrow ? 12 : 60)) continue;
    if (hollow.Extent() == before) continue;
    before = hollow.Extent();
    if (!FewRound(hollow, edgeFaces)) continue;
    tries.push_back([&, hollow](const TopoDS_Shape& s,
                                const std::vector<SelectedEdge>& es) {
      return BevelClosed(s, es, what, ways, first, hollow);
    });
  }
  return FirstBevel(tries, body, picked);
}

// The faces of the notches: from one corner of each over inside edges to the
// other.  None when one of them can't be told, or it is too much to close.
static TopTools_IndexedMapOfShape NotchFaces(const TopoDS_Shape& body,
                                             const PickedRuns& runs,
                                             const std::vector<PickGap>& gaps) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces, cornerFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_FACE, cornerFaces);
  TopTools_MapOfShape walls;
  for (const PickRun& run : runs.Runs())
    for (const auto& side : run.walls)
      for (const TopoDS_Face& f : side) walls.Add(f);
  TopTools_IndexedMapOfShape hollow;
  for (const PickGap& gap : gaps) {
    TopTools_IndexedMapOfShape one;
    for (const TopoDS_Shape& f : cornerFaces.FindFromKey(gap.from))
      if (!walls.Contains(f)) one.Add(f);
    for (int i = 1; i <= one.Extent(); i++) {
      if (one.Extent() > 12) return {};
      for (TopExp_Explorer e(one(i), TopAbs_EDGE); e.More(); e.Next()) {
        const int turn = TurnOf(TopoDS::Edge(e.Current()), edgeFaces);
        for (const TopoDS_Shape& f : edgeFaces.FindFromKey(e.Current()))
          if (walls.Contains(f)) {
            if (turn < 0) return {};  // it stands on the wall
          } else if (turn <= 0) {
            one.Add(f);
          }
      }
    }
    bool across = false;
    for (const TopoDS_Shape& f : cornerFaces.FindFromKey(gap.to))
      across = across || one.Contains(f);
    if (!across) return {};
    for (int i = 1; i <= one.Extent(); i++) hollow.Add(one(i));
  }
  if (!FewRound(hollow, edgeFaces)) hollow.Clear();
  return hollow;
}

// A round over notches in the side of its edge, too shallow to take the ball off
// both faces: Fusion's runs on past them as if they weren't there.  FilletAlong
// does that for straight edges of square flat walls; here the notches are filled
// in, the whole edge is rounded, and what that took is taken off the body.
TopoDS_Shape FilletOverNotches(const TopoDS_Shape& body,
                               const std::vector<SelectedEdge>& picked,
                               double r, bool any, const BevelWay& fillet) {
  // An edge that runs smoothly on from a pick is rounded with it.
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const auto rim = WithSmoothNeighbours(picked, edgeFaces);
  const PickedRuns runs(body, rim, r);
  if (!runs.Fine()) return {};
  std::vector<PickGap> gaps;
  bool more = !any;
  for (const PickGap& gap : runs.Gaps())
    if (any || gap.rests) gaps.push_back(gap), more = more || !gap.rests;
  if (gaps.empty() || !more) return {};
  TopoDS_Shape whole = runs.Filled(body, gaps);
  if (whole.IsNull() && !any) whole = Closed(body, NotchFaces(body, runs, gaps));
  if (whole.IsNull()) return {};

  TopTools_IndexedMapOfShape edges, have;
  TopExp::MapShapes(whole, TopAbs_EDGE, edges);
  std::vector<SelectedEdge> here;
  std::vector<TopoDS_Edge> want;
  for (const auto& se : rim) want.push_back(se.edge);
  for (const PickGap& gap : gaps)
    want.insert(want.end(), gap.over.begin(), gap.over.end());
  for (const TopoDS_Edge& e : want) {
    const auto left = LeftOf(e, edges);
    if (left.empty()) return {};
    for (const auto& se : left)
      if (have.Add(se.edge) > (int)here.size()) here.push_back(se);
  }
  const TopoDS_Shape round = fillet(whole, here);
  if (round.IsNull()) return {};
  BRepAlgoAPI_Cut off(whole, round, CancelRange());
  BRepAlgoAPI_Cut on(round, whole, CancelRange());
  BRepAlgoAPI_Cut filled(whole, body, CancelRange());
  if (!off.IsDone() || !on.IsDone() || !filled.IsDone()) return {};
  TopoDS_Shape out = body;
  for (const bool adds : {false, true}) {
    const TopoDS_Shape piece = adds ? on.Shape() : off.Shape();
    const double size = AdaptiveVolume(piece, 1e-6);
    if (!(size > 1e-9 * r * r * r)) continue;
    // Not what of it is in the notch: that is cut out of what is filled in.
    const double lost = AdaptiveVolume(
        BRepAlgoAPI_Common(piece, filled.Shape(), CancelRange()).Shape(), 1e-6);
    const TopoDS_Shape part =
        adds ? BRepAlgoAPI_Cut(piece, filled.Shape(), CancelRange()).Shape()
             : piece;
    const TopoDS_Shape next =
        adds ? BRepAlgoAPI_Fuse(out, part, CancelRange()).Shape()
             : BRepAlgoAPI_Cut(out, part, CancelRange()).Shape();
    if (next.IsNull()) return {};
    const double moved = adds ? VolumeLost(next, out, 1e-6)
                              : VolumeLost(out, next, 1e-6);
    // MakeFillet ends a round on an arc a little off its wall, which upsets
    // these volumes by a hundredth: then ask what is left standing, or missing.
    if (std::abs(moved - (size - lost)) > 1e-4 * size) {
      const TopoDS_Shape wrong =
          adds ? BRepAlgoAPI_Cut(part, next, CancelRange()).Shape()
               : BRepAlgoAPI_Common(part, next, CancelRange()).Shape();
      if (std::abs(moved - (size - lost)) > 2e-2 * size ||
          AdaptiveVolume(wrong, 1e-6) > 1e-4 * size)
        return {};
    }
    out = next;
  }
  return RequireMergedBevel(out, "fillet", body, true);
}

}  // namespace occ
