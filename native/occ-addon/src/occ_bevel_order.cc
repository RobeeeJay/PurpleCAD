// A fillet whose picks come to corners where inside and outside edges meet.
// The edge that is the odd one out at such a corner is rounded first, and the
// others then run on smoothly over its round.  That is the corner MakeFillet
// makes too when it can, and Fusion always; but MakeFillet refuses it in a
// network of many, and a refusal there is mostly for this.
//
// And one whose picks are on a post as well as on the edge it stands over: the
// post's are rounded first, and it is the rounded post that the round along
// the edge leaves standing.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_MakeVertex.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepTools.hxx>
#include <Bnd_Box.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <Geom_Surface.hxx>
#include <functional>
#include <numeric>

namespace occ {
int TurnOf(const TopoDS_Edge& edge, const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  const TopTools_ListOfShape& two = edgeFaces.FindFromKey(edge);
  if (two.Extent() != 2) return 0;
  const TopoDS_Face a = TopoDS::Face(two.First()), b = TopoDS::Face(two.Last());
  gp_Dir na, nb;
  if (!NormalAlongEdge(a, edge, 0.5, na) || !NormalAlongEdge(b, edge, 0.5, nb) ||
      na.Angle(nb) < 1e-3)
    return 0;
  const BRepAdaptor_Curve c(edge);
  gp_Pnt p;
  gp_Vec along;
  c.D1((c.FirstParameter() + c.LastParameter()) / 2, p, along);
  TopExp_Explorer on(a, TopAbs_EDGE);
  while (on.More() && !on.Current().IsSame(edge)) on.Next();
  if (!on.More()) return 0;
  if (on.Current().Orientation() == TopAbs_REVERSED) along.Reverse();
  return gp_Vec(na).Crossed(gp_Vec(nb)).Dot(along) > 0 ? 1 : -1;
}

std::vector<SelectedEdge> LeftOf(const TopoDS_Edge& pick,
                                 const TopTools_IndexedMapOfShape& edges) {
  std::vector<SelectedEdge> left;
  const BRepAdaptor_Curve c(pick);
  TopTools_IndexedMapOfShape have;
  for (int k = 1; k < 16; k++) {
    const gp_Pnt p = c.Value(c.FirstParameter() +
                             (c.LastParameter() - c.FirstParameter()) * k / 16);
    const TopoDS_Vertex v = BRepBuilderAPI_MakeVertex(p).Vertex();
    for (int i = 1; i <= edges.Extent(); i++) {
      const TopoDS_Edge e = TopoDS::Edge(edges(i));
      if (BRep_Tool::Degenerated(e) || have.Contains(e)) continue;
      Bnd_Box box;
      BRepBndLib::Add(e, box);
      box.Enlarge(1e-5);
      if (box.IsOut(p)) continue;
      BRepExtrema_DistShapeShape gap(v, e);
      // Inside the edge: one that only starts here is another's round.
      if (!gap.IsDone() || gap.Value() > 1e-6 || gap.NbSolution() < 1 ||
          gap.SupportTypeShape2(1) != BRepExtrema_IsOnEdge)
        continue;
      have.Add(e);
      left.push_back({e, TopoDS_Face()});
    }
  }
  return left;
}

namespace {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

// `first` rounded, then what is left of `then` on the result.
TopoDS_Shape InOrder(const TopoDS_Shape& body,
                     const std::vector<SelectedEdge>& first,
                     const std::vector<SelectedEdge>& then,
                     const BevelWay& fillet) {
  const TopoDS_Shape rounded = fillet(body, first);
  if (rounded.IsNull()) return {};
  EdgeFaces after;
  TopExp::MapShapesAndAncestors(rounded, TopAbs_EDGE, TopAbs_FACE, after);
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(rounded, TopAbs_EDGE, edges);
  std::vector<SelectedEdge> rest;
  for (const auto& se : then) {
    const auto left = LeftOf(se.edge, edges);
    if (left.empty()) return {};
    rest.insert(rest.end(), left.begin(), left.end());
  }
  return fillet(rounded, WithSmoothNeighbours(rest, after));
}

// Whether `post`, an edge of something that stands on a wall beside `edge`,
// comes down to the wall within the round's reach of the edge.  What stands
// right up to the edge parts it in two, and both of those are among `picked`.
bool StandsOver(const TopoDS_Edge& post, const TopoDS_Edge& edge,
                const std::vector<SelectedEdge>& picked,
                const EdgeFaces& edgeFaces, double r) {
  const BRepAdaptor_Curve c(post), on(edge);
  if (on.GetType() != GeomAbs_Line) return false;
  gp_Pnt a = on.Value(on.FirstParameter()), b = on.Value(on.LastParameter());
  for (const auto& se : picked) {
    const BRepAdaptor_Curve next(se.edge);
    if (se.edge.IsSame(edge) || next.GetType() != GeomAbs_Line ||
        !next.Line().Direction().IsParallel(on.Line().Direction(), 1e-7))
      continue;
    const gp_Pnt p = next.Value(next.FirstParameter()),
                 q = next.Value(next.LastParameter());
    if (p.Distance(b) < 1e-6)
      b = q;
    else if (q.Distance(a) < 1e-6)
      a = p;
    else if (q.Distance(b) < 1e-6)
      b = p;
    else if (p.Distance(a) < 1e-6)
      a = q;
  }
  const double length = a.Distance(b);
  const gp_Vec along(on.Line().Direction());
  for (const bool last : {false, true}) {
    gp_Pnt p;
    gp_Vec away;
    c.D1(last ? c.LastParameter() : c.FirstParameter(), p, away);
    if (last) away.Reverse();
    const double t = gp_Vec(a, p).Dot(along);
    if (away.Magnitude() < 1e-12 || t < 1e-6 || t > length - 1e-6 ||
        gp_Vec(a, p).Crossed(along).Magnitude() > r * (1 - 1e-6))
      continue;
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(edge)) {
      const BRepAdaptor_Surface s(TopoDS::Face(f));
      gp_Dir n;
      if (s.GetType() == GeomAbs_Plane && s.Plane().Distance(p) < 1e-6 &&
          NormalAlongEdge(TopoDS::Face(f), edge, 0.5, n) &&
          gp_Dir(away) * n > 0.5)
        return true;
    }
  }
  return false;
}

}  // namespace

TopoDS_Shape FilletOddFirst(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked,
                            const BevelWay& fillet) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedMapOfShape picks;
  for (const auto& se : picked)
    if (edgeFaces.Contains(se.edge)) picks.Add(se.edge);
  std::vector<int> turn(picks.Extent() + 1);
  EdgeFaces corners;
  for (int i = 1; i <= picks.Extent(); i++) {
    turn[i] = TurnOf(TopoDS::Edge(picks(i)), edgeFaces);
    TopExp::MapShapesAndUniqueAncestors(picks(i), TopAbs_VERTEX, TopAbs_EDGE,
                                        corners);
  }
  std::vector<bool> odd(turn.size()), others(turn.size());
  bool any = false;
  for (int i = 1; i <= corners.Extent(); i++) {
    std::vector<int> at[2];
    for (const TopoDS_Shape& e : corners(i)) {
      const int k = picks.FindIndex(e);
      if (turn[k]) at[turn[k] > 0].push_back(k);
    }
    if (at[0].empty() || at[1].empty() || at[0].size() + at[1].size() < 3)
      continue;
    if (at[0].size() == at[1].size()) return {};
    const int few = at[1].size() < at[0].size();
    if (at[few].size() != 1) return {};
    odd[at[few][0]] = true;
    for (const int k : at[1 - few]) others[k] = true;
    any = true;
  }
  if (!any) return {};
  std::vector<SelectedEdge> first, then;
  for (const auto& se : picked) {
    const int k = picks.FindIndex(se.edge);
    if (!k) return {};
    // The odd one out at one end and not at the other: neither can go first.
    if (odd[k] && others[k]) return {};
    (odd[k] ? first : then).push_back(se);
  }
  return InOrder(body, first, then, fillet);
}

TopoDS_Shape FilletPostsFirst(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  std::vector<bool> post(picked.size()), under(picked.size());
  for (size_t i = 0; i < picked.size(); i++) {
    if (!edgeFaces.Contains(picked[i].edge)) return {};
    for (size_t j = 0; j < picked.size(); j++)
      if (i != j && edgeFaces.Contains(picked[j].edge) &&
          StandsOver(picked[j].edge, picked[i].edge, picked, edgeFaces, r))
        post[j] = under[i] = true;
  }
  // All the picks on a post go together, and none that isn't on it.
  EdgeFaces corners;
  for (const auto& se : picked)
    TopExp::MapShapesAndUniqueAncestors(se.edge, TopAbs_VERTEX, TopAbs_EDGE,
                                        corners);
  for (bool more = true; more;) {
    more = false;
    for (int c = 1; c <= corners.Extent(); c++) {
      bool on = false;
      for (size_t i = 0; i < picked.size(); i++)
        on = on || (post[i] && corners(c).Contains(picked[i].edge));
      for (size_t i = 0; on && i < picked.size(); i++)
        if (!post[i] && !under[i] && corners(c).Contains(picked[i].edge))
          post[i] = more = true;
    }
  }
  std::vector<SelectedEdge> first, then;
  for (size_t i = 0; i < picked.size(); i++) {
    if (post[i] && under[i]) return {};
    (post[i] ? first : then).push_back(picked[i]);
  }
  if (first.empty() || then.empty()) return {};
  return InOrder(body, first, then, fillet);
}

namespace {

// The picks parted where they don't run smoothly on into one another; none
// where three of them end at a corner, which takes a piece of ball, or where
// an inside and an outside edge meet.
std::vector<std::vector<SelectedEdge>> RunsOf(
    const std::vector<SelectedEdge>& picked, const EdgeFaces& edgeFaces) {
  std::vector<int> run(picked.size());
  std::iota(run.begin(), run.end(), 0);
  EdgeFaces corners;
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge)) return {};
    TopExp::MapShapesAndUniqueAncestors(se.edge, TopAbs_VERTEX, TopAbs_EDGE,
                                        corners);
  }
  for (int c = 1; c <= corners.Extent(); c++) {
    const TopoDS_Vertex at = TopoDS::Vertex(corners.FindKey(c));
    std::vector<size_t> here;
    std::vector<gp_Vec> away;
    for (size_t i = 0; i < picked.size(); i++) {
      if (!corners(c).Contains(picked[i].edge)) continue;
      TopoDS_Vertex v0, v1;
      TopExp::Vertices(picked[i].edge, v0, v1);
      if (v0.IsSame(v1)) continue;
      const BRepAdaptor_Curve curve(picked[i].edge);
      gp_Pnt p;
      gp_Vec d;
      const bool first = v0.IsSame(at);
      curve.D1(first ? curve.FirstParameter() : curve.LastParameter(), p, d);
      if (d.Magnitude() < 1e-12) return {};
      here.push_back(i);
      away.push_back(first ? d : d.Reversed());
    }
    if (here.size() > 2) return {};
    if (here.size() < 2) continue;
    if (away[0].Angle(away[1]) > M_PI - 1e-2) {
      const int from = run[here[1]], to = run[here[0]];
      for (int& r : run)
        if (r == from) r = to;
    } else if (TurnOf(picked[here[0]].edge, edgeFaces) !=
               TurnOf(picked[here[1]].edge, edgeFaces)) {
      return {};
    }
  }
  std::map<int, std::vector<SelectedEdge>> runs;
  for (size_t i = 0; i < picked.size(); i++) runs[run[i]].push_back(picked[i]);
  std::vector<std::vector<SelectedEdge>> out;
  for (auto& [_, edges] : runs) out.push_back(std::move(edges));
  return out;
}

// Points inside a face, and the way it faces there.
std::vector<std::pair<gp_Pnt, gp_Dir>> PointsOn(const TopoDS_Face& face) {
  std::vector<std::pair<gp_Pnt, gp_Dir>> out;
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  const BRepAdaptor_Surface s(face);
  BRepClass_FaceClassifier in;
  for (int i = 1; i < 6; i++)
    for (int j = 1; j < 6; j++) {
      const gp_Pnt2d at(u0 + (u1 - u0) * i / 6, v0 + (v1 - v0) * j / 6);
      in.Perform(face, at, 1e-9);
      if (in.State() != TopAbs_IN) continue;
      gp_Pnt p;
      gp_Vec du, dv;
      s.D1(at.X(), at.Y(), p, du, dv);
      const gp_Vec n = du.Crossed(dv);
      if (n.Magnitude() > 1e-14) out.push_back({p, gp_Dir(n)});
    }
  return out;
}

// Whether every face of `made` that the body hadn't got lies on one of the
// surfaces `known`.
bool LiesOn(const TopoDS_Shape& made, const TopTools_IndexedMapOfShape& had,
            const TopTools_IndexedMapOfShape& known, double tolerance) {
  std::vector<Handle(Geom_Surface)> surfaces;
  for (const TopoDS_Shape& f : known)
    surfaces.push_back(BRep_Tool::Surface(TopoDS::Face(f)));
  TopTools_IndexedMapOfShape faces;
  TopExp::MapShapes(made, TopAbs_FACE, faces);
  for (const TopoDS_Shape& f : faces) {
    if (had.Contains(f)) continue;
    for (const auto& [p, n] : PointsOn(TopoDS::Face(f))) {
      bool on = false;
      for (const auto& s : surfaces) {
        GeomAPI_ProjectPointOnSurf foot(p, s);
        if (foot.NbPoints() == 0 || foot.LowerDistance() > tolerance) continue;
        double u, v;
        foot.LowerDistanceParameters(u, v);
        gp_Pnt q;
        gp_Vec du, dv;
        s->D1(u, v, q, du, dv);
        const gp_Vec m = du.Crossed(dv);
        on = m.Magnitude() > 1e-14 && gp_Dir(m).IsParallel(n, 0.01);
        if (on) break;
      }
      if (!on) return false;
    }
  }
  return true;
}

// Whether an edge lies along one of a body's.
bool LiesAlong(const TopoDS_Edge& e, const TopoDS_Shape& body) {
  const BRepAdaptor_Curve c(e);
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(body, TopAbs_EDGE, edges);
  for (const TopoDS_Shape& s : edges) {
    const TopoDS_Edge had = TopoDS::Edge(s);
    if (BRep_Tool::Degenerated(had)) continue;
    Bnd_Box box;
    BRepBndLib::Add(had, box);
    box.Enlarge(1e-5);
    bool along = true;
    for (const double t : {0.5, 0.2, 0.8}) {
      const gp_Pnt p =
          c.Value(c.FirstParameter() * (1 - t) + c.LastParameter() * t);
      if (!along || box.IsOut(p)) {
        along = false;
        break;
      }
      BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                     had);
      along = gap.IsDone() && gap.Value() < 1e-6;
    }
    if (along) return true;
  }
  return false;
}

}  // namespace

TopoDS_Shape FilletRunsInTurn(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const auto runs = RunsOf(picked, edgeFaces);
  if (runs.size() < 2 || runs.size() > 4) return {};
  // Each by itself, and the surfaces that makes.
  TopTools_IndexedMapOfShape had, known;
  TopExp::MapShapes(body, TopAbs_FACE, had);
  std::vector<TopoDS_Shape> alone;
  for (const auto& run : runs) {
    alone.push_back(fillet(body, run));
    if (alone.back().IsNull()) continue;  // only after another, perhaps
    TopTools_IndexedMapOfShape faces;
    TopExp::MapShapes(alone.back(), TopAbs_FACE, faces);
    for (const TopoDS_Shape& f : faces)
      if (!had.Contains(f)) known.Add(f);
  }
  // One after another.  Of the orders that go, the one whose rounds follow the
  // body best: first the two that end on a curve, say, and the round between
  // them then rolls on over that curve, as in Fusion, where rounded first it
  // runs straight on into it.
  std::vector<bool> done(runs.size());
  TopoDS_Shape best;
  double least = r;
  std::function<void(const TopoDS_Shape&, size_t)> then =
      [&](const TopoDS_Shape& on, size_t count) {
    // A round rolled over the end of an earlier one touches that and not the
    // body, and is not what the two leave made together.
    if (count == runs.size()) {
      if (!LiesOn(on, had, known, 2e-3 * r) && !RollsTrue(body, on, r, 2e-3))
        return;
      const double into = RollsInto(body, on, r);
      if (into >= least - 1e-3 * r) return;
      best = on;
      least = into;
      return;
    }
    TopTools_IndexedMapOfShape edges;
    TopExp::MapShapes(on, TopAbs_EDGE, edges);
    EdgeFaces now;
    TopExp::MapShapesAndAncestors(on, TopAbs_EDGE, TopAbs_FACE, now);
    for (size_t i = 0; i < runs.size(); i++) {
      if (done[i] || least < 1e-3 * r || CancelRequested()) continue;
      TopoDS_Shape next = count ? TopoDS_Shape() : alone[i];
      if (count) {
        std::vector<SelectedEdge> left;
        for (const auto& se : runs[i])
          for (const auto& e : LeftOf(se.edge, edges)) left.push_back(e);
        // An earlier round's end that carries the edge on goes with it, as for
        // InOrder: taken off, the two are rounded together.  Not an edge of
        // the body's own that this end runs smoothly down into: nobody picked
        // that, and MakeFillet would round it as well.
        std::vector<SelectedEdge> with, own;
        for (const auto& se : WithSmoothNeighbours(left, now)) {
          const bool picked =
              std::any_of(left.begin(), left.end(), [&](const auto& l) {
                return l.edge.IsSame(se.edge);
              });
          (picked || !LiesAlong(se.edge, body) ? with : own).push_back(se);
        }
        if (!left.empty()) next = fillet(on, with);
        if (!next.IsNull() && !own.empty()) {
          TopTools_IndexedMapOfShape after;
          TopExp::MapShapes(next, TopAbs_EDGE, after);
          for (const auto& se : own)
            if (LeftOf(se.edge, after).empty()) next.Nullify();
        }
      }
      if (next.IsNull()) continue;
      done[i] = true;
      then(next, count + 1);
      done[i] = false;
    }
  };
  then(body, 0);
  return best;
}

}  // namespace occ
