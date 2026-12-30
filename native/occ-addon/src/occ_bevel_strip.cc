// Rounds on both edges of a face too narrow to leave any of it.  Where the
// faces beyond lean towards each other, Fusion's ball rolls over an edge that
// is picked too and never touches the face between: that face goes, and one
// round joins the two beyond it.  Where they are parallel the ball can't touch
// both: twice the radius apart the two rounds just meet, and nearer, each is
// made on what the other left (occ_bevel_thin.cc).
#include "occ_bevel_strip.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <TopTools_MapOfShape.hxx>
#include <numeric>

namespace occ {

// The way out of the body at `p` on one of its faces, or no length.
gp_Vec OutOf(const TopoDS_Face& f, const gp_Pnt& p) {
  GeomAPI_ProjectPointOnSurf at(p, BRep_Tool::Surface(f));
  if (at.NbPoints() < 1 || at.LowerDistance() > 1e-5) return {};
  double u, v;
  at.LowerDistanceParameters(u, v);
  gp_Pnt q;
  gp_Vec du, dv;
  BRep_Tool::Surface(f)->D1(u, v, q, du, dv);
  gp_Vec n = du.Crossed(dv);
  if (n.Magnitude() < 1e-14) return {};
  n.Normalize();
  return f.Orientation() == TopAbs_REVERSED ? n.Reversed() : n;
}

gp_Pnt MiddleOf(const TopoDS_Edge& e) {
  const BRepAdaptor_Curve c(e);
  return c.Value(0.5 * (c.FirstParameter() + c.LastParameter()));
}

// An edge's other face; null when it hasn't just two.
TopoDS_Face Beyond(const TopTools_ListOfShape& faces, const TopoDS_Shape& f) {
  if (faces.Extent() != 2) return {};
  const bool first = faces.First().IsSame(f);
  if (first == faces.Last().IsSame(f)) return {};
  return TopoDS::Face(first ? faces.Last() : faces.First());
}

namespace {

// The faces a round of `r` swallows, each with the two it joins.
struct Strip {
  TopoDS_Face face, a, b;
  double corner;  // how far off those two meet
};

}  // namespace

TopoDS_Shape FilletOverStrip(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const std::vector<BevelWay>& ways) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedDataMapOfShapeListOfShape on;  // a face's picked edges
  for (const auto& se : picked)
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge)) {
      if (!on.Contains(f)) on.Add(f, TopTools_ListOfShape());
      bool had = false;
      for (const TopoDS_Shape& e : on.FindFromKey(f)) had |= e.IsSame(se.edge);
      if (!had) on.ChangeFromKey(f).Append(se.edge);
    }

  std::vector<Strip> strips;
  int outside = 0;
  for (int i = 1; i <= on.Extent(); i++) {
    const TopoDS_Face f = TopoDS::Face(on.FindKey(i));
    for (const TopoDS_Shape& x : on(i)) {
      const TopoDS_Edge ex = TopoDS::Edge(x);
      const TopoDS_Face a = Beyond(edgeFaces.FindFromKey(ex), f);
      if (a.IsNull()) continue;
      const gp_Pnt p = MiddleOf(ex);
      const gp_Vec na = OutOf(a, p), nf = OutOf(f, p);
      if (na.Magnitude() < 0.5 || nf.Magnitude() < 0.5) continue;
      for (const TopoDS_Shape& y : on(i)) {
        if (y.IsSame(x)) break;  // each pair once
        const TopoDS_Edge ey = TopoDS::Edge(y);
        const TopoDS_Face b = Beyond(edgeFaces.FindFromKey(ey), f);
        if (b.IsNull() || b.IsSame(a)) continue;
        BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                       ey);
        if (!gap.IsDone() || gap.NbSolution() < 1) continue;
        const gp_Pnt q = gap.PointOnShape2(1);
        const gp_Vec across(p, q);
        const gp_Vec nb = OutOf(b, q), ng = OutOf(f, q);
        if (across.Magnitude() < 1e-7 || nb.Magnitude() < 0.5 ||
            ng.Magnitude() < 0.5)
          continue;
        // Edges that meet have a nearest point at their corner.
        const BRepAdaptor_Curve along(ex);
        gp_Pnt o;
        gp_Vec t;
        along.D1(0.5 * (along.FirstParameter() + along.LastParameter()), o, t);
        if (std::abs(across.Normalized().Dot(t.Normalized())) > 0.05) continue;
        const double ta = nf.Angle(na), tb = ng.Angle(nb);
        // Out over both edges, or in at both.
        const double sa = across.Dot(na), sb = -across.Dot(nb);
        if (std::abs(sa) < 1e-9 || std::abs(sb) < 1e-9 || sa * sb < 0) continue;
        if (ta + tb > M_PI - 0.02) continue;  // they never meet
        if (r * (std::tan(ta / 2) + std::tan(tb / 2)) <
            across.Magnitude() + 1e-7)
          continue;
        const int way = sa < 0 ? 1 : -1;
        if (outside && way != outside) return {};
        outside = way;
        for (const auto& s : strips)
          if (s.face.IsSame(f)) return {};
        strips.push_back({f, a, b,
                          across.Magnitude() * std::sin(ta) * std::sin(tb) /
                              std::sin(ta + tb)});
      }
    }
  }
  if (strips.empty() || strips.size() > 20) return {};

  std::vector<TopoDS_Face> faces;
  for (const auto& s : strips) faces.push_back(s.face);
  if (!ClosesQuickly(body, faces)) return {};
  BRepAlgoAPI_Defeaturing close;
  close.SetShape(body);
  for (const auto& f : faces) close.AddFaceToRemove(f);
  close.SetRunParallel(false);
  close.SetToFillHistory(true);
  close.Build(CancelRange());
  if (!close.IsDone() || close.HasErrors() || close.HasWarnings()) return {};
  const TopoDS_Shape sharp = close.Shape();

  // The edges to round there: where the faces beyond now meet, and the other
  // picks.  One that ran across a strip's end went with it.
  auto now = [&](const TopoDS_Shape& s) {
    TopTools_ListOfShape to;
    if (close.IsDeleted(s)) return to;
    to = close.Modified(s);
    if (to.IsEmpty()) to.Append(s);
    return to;
  };
  TopTools_IndexedMapOfShape there, wanted;
  TopExp::MapShapes(sharp, TopAbs_EDGE, there);
  TopTools_MapOfShape gone;
  for (const auto& s : strips) {
    TopTools_IndexedMapOfShape ea, eb;
    for (const TopoDS_Shape& f : now(s.a)) TopExp::MapShapes(f, TopAbs_EDGE, ea);
    for (const TopoDS_Shape& f : now(s.b)) TopExp::MapShapes(f, TopAbs_EDGE, eb);
    bool met = false;
    for (int k = 1; k <= ea.Extent(); k++) {
      if (!eb.Contains(ea(k)) || !there.Contains(ea(k))) continue;
      BRepExtrema_DistShapeShape gap(ea(k), s.face);
      if (!gap.IsDone() || gap.Value() > 1.1 * s.corner + 1e-6) continue;
      wanted.Add(ea(k));
      met = true;
    }
    if (!met) return {};
    for (TopExp_Explorer e(s.face, TopAbs_EDGE); e.More(); e.Next())
      gone.Add(e.Current());
  }
  for (const auto& se : picked) {
    if (gone.Contains(se.edge)) continue;
    bool kept = false;
    for (const TopoDS_Shape& e : now(se.edge))
      if (there.Contains(e)) {
        wanted.Add(e);
        kept = true;
      }
    if (!kept) return {};
  }
  std::vector<SelectedEdge> edges;
  for (int k = 1; k <= wanted.Extent(); k++)
    edges.push_back({TopoDS::Edge(wanted(k)), TopoDS_Face()});
  // FilletAlong first, as for the body itself (FilletOne).
  TopoDS_Shape round = FirstBevel(
      {[&](const TopoDS_Shape& s, const std::vector<SelectedEdge>& es) {
        return FilletAlong(s, es, r);
      }},
      sharp, edges);
  if (round.IsNull()) round = FirstBevel(ways, sharp, edges);
  if (round.IsNull()) return {};

  // Nothing of the corner run on past the strip may be left: where the round
  // doesn't reach it, the ball would have rested on the strip after all.
  auto beyond = [&](const TopoDS_Shape& a, const TopoDS_Shape& b) {
    BRepAlgoAPI_Cut cut(a, b, CancelRange());
    return cut.IsDone() ? std::abs(AdaptiveVolume(cut.Shape(), 1e-6)) : 1e300;
  };
  const double corner = std::abs(outside > 0 ? VolumeLost(sharp, body, 1e-7)
                                             : VolumeLost(body, sharp, 1e-7));
  if (!(corner > 0)) return {};
  const double left =
      outside > 0 ? beyond(round, body) : beyond(body, round);
  // A concave pick elsewhere adds material of its own.
  if (left > 1e-3 * corner) {
    if (edges.size() == strips.size()) return {};
    const double plain =
        outside > 0 ? beyond(round, sharp) : beyond(sharp, round);
    if (std::abs(left - plain) > 1e-3 * corner) return {};
  }
  return RequireValidBevel(round, "fillet", body, true);
}

namespace {

double LengthOf(const TopoDS_Edge& e) {
  GProp_GProps g;
  BRepGProp::LinearProperties(e, g);
  return g.Mass();
}


}  // namespace

bool Along(const TopoDS_Edge& e, const TopoDS_Edge& other) {
  const BRepAdaptor_Curve c(e);
  for (const double t : {0.1, 0.5, 0.85}) {
    const gp_Pnt p =
        c.Value(c.FirstParameter() * (1 - t) + c.LastParameter() * t);
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   other);
    if (!gap.IsDone() || gap.Value() > 1e-6) return false;
  }
  return true;
}

std::vector<Left> StillSharp(const TopoDS_Shape& body,
                             const std::vector<TopoDS_Edge>& picks) {
  std::vector<Left> out;
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (int i = 1; i <= edgeFaces.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(edgeFaces.FindKey(i));
    if (BRep_Tool::Degenerated(e) || edgeFaces(i).Extent() != 2) continue;
    const BRepAdaptor_Curve c(e);
    bool along = false;
    for (const TopoDS_Edge& pick : picks) along = along || Along(e, pick);
    if (!along) continue;
    Left l{e, TopoDS::Face(edgeFaces(i).First()),
           TopoDS::Face(edgeFaces(i).Last()), 0};
    gp_Pnt p;
    gp_Vec t;
    c.D1(0.5 * (c.FirstParameter() + c.LastParameter()), p, t);
    const gp_Vec na = OutOf(l.a, p), nb = OutOf(l.b, p);
    if (na.Magnitude() < 0.5 || nb.Magnitude() < 0.5) continue;
    l.turn = na.Angle(nb);
    if (l.turn < 1e-3) continue;  // smooth already
    // Which way the first face lies from the edge.
    gp_Vec in = na.Crossed(t).Normalized();
    const double step = 1e-3 * std::min(1.0, LengthOf(e));
    auto off = [&](const gp_Vec& v) {
      BRepExtrema_DistShapeShape gap(
          BRepBuilderAPI_MakeVertex(p.Translated(v * step)).Vertex(), l.a);
      return gap.IsDone() ? gap.Value() : 1e300;
    };
    if (off(in.Reversed()) < off(in)) in.Reverse();
    if (in.Dot(nb) > 0) l.turn = -l.turn;
    out.push_back(l);
  }
  return out;
}

// The least distance straight across from one edge to another; huge where
// neither runs beside the other.
double Across(const TopoDS_Edge& from, const TopoDS_Edge& to) {
  const BRepAdaptor_Curve c(from);
  double least = 1e300;
  for (int k = 1; k < 40; k++) {
    gp_Pnt p;
    gp_Vec t;
    c.D1(c.FirstParameter() +
             (c.LastParameter() - c.FirstParameter()) * k / 40.0,
         p, t);
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(), to);
    if (!gap.IsDone() || gap.NbSolution() < 1 || gap.Value() > least) continue;
    if (gap.SupportTypeShape2(1) != BRepExtrema_IsOnEdge) continue;
    const gp_Vec over(p, gap.PointOnShape2(1));
    if (over.Magnitude() > 1e-9 &&
        std::abs(over.Normalized().Dot(t.Normalized())) < 1e-3)
      least = gap.Value();
  }
  return least;
}

TopoDS_Shape RoundPlain(const TopoDS_Shape& body,
                        const std::vector<TopoDS_Edge>& edges, double r,
                        std::unique_ptr<BRepFilletAPI_MakeFillet>* last) {
  AsItWas was(body);
  try {
    // Trying runs OCC can't make is the plan here, and one can fault: without
    // this the fault ends the whole op, not the try.
    OCC_CATCH_SIGNALS
    auto mk = std::make_unique<BRepFilletAPI_MakeFillet>(body, ChFi3d_Rational);
    for (const auto& e : edges) mk->Add(r, e);
    mk->Build(CancelRange());
    const TopoDS_Shape made = mk->IsDone() ? mk->Shape() : TopoDS_Shape();
    const std::vector<TopoDS_Edge> all = RoundedBy(*mk);
    if (last) *last = std::move(mk);
    if (made.IsNull()) return {};
    const TopoDS_Shape sound = RequireValidBevel(made, "fillet", body, true);
    if (!GoesOneWay(body, sound, all, r)) return {};
    return was.Made(sound);
  } catch (const Standard_Failure&) {
    return {};
  } catch (const InvalidBevel&) {
    return {};
  }
}

// MakeFillet's surfaces are rational, and fitting one can fail where a
// polynomial one, fitted closer to the ball, comes out: along an edge of a
// spline face, or a short piece of a run cut off at a slant.  It walks a run
// both ways from the first edge it is given, too, and started from an edge at
// the end of one it can miss that end.  Either can also stop a round short
// behind a flat of its own, and call it done.
TopoDS_Shape RoundOtherwise(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& edges, double r) {
  std::vector<TopoDS_Edge> middles;
  bool longer = false;
  {
    BRepFilletAPI_MakeFillet runs(body, ChFi3d_Rational);
    for (const auto& e : edges) runs.Add(r, e);
    for (int i = 1; i <= runs.NbContours(); i++) {
      const int n = runs.NbEdges(i);
      middles.push_back(runs.Edge(i, (n + 1) / 2));
      longer = longer || n > 2;
    }
  }
  for (const auto& [polynomial, fromMiddle] :
       {std::pair{true, false}, {true, true}, {false, true}}) {
    if (fromMiddle && !longer) continue;
    if (CancelRequested()) return {};
    AsItWas was(body);
    try {
      OCC_CATCH_SIGNALS
      BRepFilletAPI_MakeFillet mk(
          body, polynomial ? ChFi3d_Polynomial : ChFi3d_Rational);
      if (polynomial) mk.SetParams(1e-2, 1e-4, 1e-5, 1e-5, 1e-5, 1e-3);
      for (const auto& e : fromMiddle ? middles : edges) mk.Add(r, e);
      mk.Build(CancelRange());
      if (!mk.IsDone() || !RollsTrue(body, mk.Shape(), r, 0.1) ||
          !GoesOneWay(body, mk.Shape(), RoundedBy(mk), r))
        continue;
      return was.Made(RequireValidBevel(mk.Shape(), "fillet", body, true));
    } catch (const Standard_Failure&) {
    } catch (const InvalidBevel&) {
    }
  }
  return {};
}

// All of these at once, or failing that one chain after another, each on the
// result of the last.  Never one run of a chain at a time: which comes first
// then decides what is left at their corner, and a glasses case came out sound,
// 0.001% off, with one of its four corners sharp.
TopoDS_Shape RoundRuns(const TopoDS_Shape& body,
                       const std::vector<TopoDS_Edge>& picks, double r) {
  auto chains = [&](const TopoDS_Shape& s) {
    std::vector<SelectedEdge> edges;
    for (const auto& l : StillSharp(s, picks))
      edges.push_back({l.edge, TopoDS_Face()});
    return ChainsOf(edges);
  };
  auto edgesOf = [](const std::vector<SelectedEdge>& chain) {
    std::vector<TopoDS_Edge> out;
    for (const auto& se : chain) out.push_back(se.edge);
    return out;
  };
  const auto start = chains(body);
  std::vector<TopoDS_Edge> all;
  for (const auto& chain : start)
    for (const auto& se : chain) all.push_back(se.edge);
  if (all.empty()) return body;
  const TopoDS_Shape once = RoundPlain(body, all, r);
  if (!once.IsNull()) return chains(once).empty() ? once : TopoDS_Shape();
  if (start.size() < 2) return {};
  TopoDS_Shape made[2];
  for (int back = 0; back < 2; back++) {
    TopoDS_Shape cur = body;
    for (size_t k = 0; k < start.size(); k++) {
      const auto& chain = start[back ? start.size() - 1 - k : k];
      std::vector<TopoDS_Edge> here;
      for (const auto& l : StillSharp(cur, edgesOf(chain)))
        here.push_back(l.edge);
      if (here.empty()) return {};
      cur = RoundPlain(cur, here, r);
      if (cur.IsNull()) return {};
    }
    if (!chains(cur).empty()) return {};
    made[back] = cur;
  }
  // Chains near enough to meet depend on the order as well.
  const double off = std::abs(VolumeLost(made[0], made[1], 1e-7));
  return off < 1e-6 * std::abs(VolumeLost(body, made[0], 1e-7)) ? made[0]
                                                                : TopoDS_Shape();
}

TopoDS_Shape FilletBySides(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r) {
  if (picked.size() > 100) return {};
  std::vector<TopoDS_Edge> picks;
  for (const auto& se : picked) picks.push_back(se.edge);
  // An outside and an inside edge either side of a face too narrow for both
  // rounds, a step's riser: Fusion makes the outside one on the riser itself,
  // and the inside one rests on that.
  const std::vector<Left> start = StillSharp(body, picks);
  bool riser = false, corner = false;
  for (const auto& x : start)
    for (const auto& y : start) {
      if (x.turn < 0 || y.turn > 0) continue;
      TopoDS_Vertex shared;
      if (TopExp::CommonVertex(x.edge, y.edge, shared)) {
        corner = true;
        continue;
      }
      if (!x.a.IsSame(y.a) && !x.a.IsSame(y.b) && !x.b.IsSame(y.a) &&
          !x.b.IsSame(y.b))
        continue;
      const double needed =
          r * (std::tan(x.turn / 2) + std::tan(-y.turn / 2));
      riser = riser || std::min(Across(x.edge, y.edge),
                                Across(y.edge, x.edge)) < needed * (1 - 1e-6);
    }
  if (riser) {
    if (corner) return {};
    std::vector<TopoDS_Edge> outer, inner;
    for (const auto& l : start) (l.turn > 0 ? outer : inner).push_back(l.edge);
    const TopoDS_Shape once = RoundRuns(body, outer, r);
    const TopoDS_Shape both =
        once.IsNull() ? once : RoundRuns(once, inner, r);
    if (both.IsNull()) return {};
    return RequireValidBevel(both, "fillet", body, true);
  }
  // Inside corners first: the rims then run round them smoothly.  `sharp` has
  // those left where a rim stops at one, `base` has none.
  std::vector<TopoDS_Edge> first;
  const std::vector<FootRun> feet = FeetOf(body, picks, r, first);
  std::vector<TopoDS_Edge> inside = first;
  for (const FootRun& run : feet)
    inside.insert(inside.end(), run.edges.begin(), run.edges.end());
  const TopoDS_Shape base = inside.empty() ? body : RoundRuns(body, inside, r);
  if (base.IsNull()) return {};
  const TopoDS_Shape sharp = feet.empty()   ? base
                             : first.empty() ? body
                                             : RoundRuns(body, first, r);
  if (sharp.IsNull()) return {};
  std::vector<Left> rims;
  // The short edges across a wall's end go with both its rims.  Rounded before
  // them they leave a corner of the round's own radius, which OCC can't take a
  // rim round; with them it is a piece of ball.
  std::vector<TopoDS_Edge> across;
  for (const auto& l : StillSharp(sharp, picks)) {
    if (l.turn < 0) continue;  // a foot
    if (LengthOf(l.edge) < 2 * r * (1 + 1e-6))
      across.push_back(l.edge);
    else
      rims.push_back(l);
  }
  if (rims.empty()) return {};
  BRepFilletAPI_MakeFillet runs(sharp, ChFi3d_Rational);
  for (const auto& l : rims) runs.Add(r, l.edge);
  const int n = runs.NbContours();
  // Rounding the inside corners can make a rim smooth with an edge nobody
  // picked, and OCC then goes on along that.  What Fusion does there isn't
  // known, only that it takes its smooth chains from the body as it was.
  TopTools_MapOfShape known;
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& se : WithSmoothNeighbours(picked, edgeFaces))
    known.Add(se.edge);
  std::vector<TopoDS_Edge> others;
  for (TopExp_Explorer e(body, TopAbs_EDGE); e.More(); e.Next())
    if (known.Add(e.Current()) &&
        !BRep_Tool::Degenerated(TopoDS::Edge(e.Current())))
      others.push_back(TopoDS::Edge(e.Current()));
  auto takesOthers = [&](BRepFilletAPI_MakeFillet& mk) {
    for (int c = 1; c <= mk.NbContours(); c++)
      for (int k = 1; k <= mk.NbEdges(c); k++) {
        const TopoDS_Vertex at =
            BRepBuilderAPI_MakeVertex(MiddleOf(mk.Edge(c, k))).Vertex();
        for (const auto& o : others) {
          BRepExtrema_DistShapeShape gap(at, o);
          if (gap.IsDone() && gap.Value() < 1e-7) return true;
        }
      }
    return false;
  };
  if (takesOthers(runs)) return {};
  // Runs each side of a wall twice the radius thick: neither can be made on
  // the other's result, which leaves it a face exactly as wide as itself.
  std::vector<std::vector<int>> facing(n + 1);
  // Runs that meet at a corner, and whether it is an inside one.
  struct Meeting {
    int one, other;
    bool inside;
  };
  std::vector<Meeting> meetings;
  bool any = false;
  for (size_t i = 0; i < rims.size(); i++)
    for (size_t j = 0; j < i; j++) {
      const Left &x = rims[i], &y = rims[j];
      const bool same = x.a.IsSame(y.a) || x.a.IsSame(y.b) ||
                        x.b.IsSame(y.a) || x.b.IsSame(y.b);
      if (!same) continue;
      TopoDS_Vertex shared;
      if (TopExp::CommonVertex(x.edge, y.edge, shared)) {
        const TopoDS_Face& on = x.a.IsSame(y.a) || x.a.IsSame(y.b) ? x.a : x.b;
        const gp_Pnt at = BRep_Tool::Pnt(shared);
        const gp_Vec into = WayFrom(x.edge, shared) + WayFrom(y.edge, shared);
        meetings.push_back(
            {runs.Contour(x.edge), runs.Contour(y.edge),
             into.Magnitude() < 1e-3 ||
                 BRepClass_FaceClassifier(on, at.Translated(into * (0.01 * r)),
                                          1e-7)
                         .State() == TopAbs_OUT});
        continue;
      }
      const double gap =
          std::min(Across(x.edge, y.edge), Across(y.edge, x.edge));
      if (gap > 2 * r * (1 + 1e-6)) continue;
      // Any nearer and Fusion's second round rests on what the first left.
      if (gap < 2 * r * (1 - 1e-5)) return {};
      const int cx = runs.Contour(x.edge), cy = runs.Contour(y.edge);
      if (cx == cy || !cx || !cy) return {};
      facing[cx].push_back(cy);
      facing[cy].push_back(cx);
      any = true;
    }
  if (!any && inside.empty()) return {};
  // Runs that meet go together: made apart each stops at the corner, which at
  // an inside one leaves a nub.  At an outside one they cross, and can go apart
  // where a run would face itself.
  std::vector<int> whole(n + 1);
  auto gathered = [&](bool insideOnly) {
    std::iota(whole.begin(), whole.end(), 0);
    for (const Meeting& m : meetings)
      if (m.inside || !insideOnly)
        std::replace(whole.begin(), whole.end(), int(whole[m.one]),
                     int(whole[m.other]));
    for (int c = 1; c <= n; c++)
      for (const int o : facing[c])
        if (whole[c] == whole[o]) return false;
    return true;
  };
  if (!gathered(false) && !gathered(true)) return {};
  // As many sides as it takes for none to face another of its own: three for
  // two slots side by side and the outline round them.
  std::vector<int> side(n + 1, -1);
  int sides = 0;
  for (int c = 1; c <= n; c++) {
    if (side[c] >= 0) continue;
    std::vector<bool> taken(n + 1);
    for (int k = 1; k <= n; k++)
      if (whole[k] == whole[c])
        for (const int o : facing[k])
          if (side[o] >= 0) taken[side[o]] = true;
    const int own =
        int(std::find(taken.begin(), taken.end(), false) - taken.begin());
    for (int k = 1; k <= n; k++)
      if (whole[k] == whole[c]) side[k] = own;
    sides = std::max(sides, own + 1);
  }
  // The runs to make together: those of one side that share a corner, which
  // only comes out right made at once.  `at` are the feet they stop at.
  struct Group {
    std::vector<TopoDS_Edge> edges;
    std::vector<Foot> at;
  };
  std::vector<Group> onBase, onSharp;
  for (int s = 0; s < sides; s++) {
    std::vector<SelectedEdge> edges;
    for (const auto& e : across) edges.push_back({e, TopoDS_Face()});
    for (const auto& l : rims)
      if (side[runs.Contour(l.edge)] == s)
        edges.push_back({l.edge, TopoDS_Face()});
    for (const auto& chain : ChainsOf(edges)) {
      Group group;
      for (const auto& se : chain) group.edges.push_back(se.edge);
      // An edge across a wall whose rims are both on other sides.
      if (std::none_of(rims.begin(), rims.end(), [&](const Left& l) {
            return std::any_of(
                chain.begin(), chain.end(),
                [&](const SelectedEdge& se) { return se.edge.IsSame(l.edge); });
          }))
        continue;
      for (const FootRun& run : feet)
        for (Foot foot : run.feet) {
          bool here = false;
          for (auto& rim : foot.rim) {
            if (rim.IsNull()) continue;
            bool in = false;
            for (const auto& e : group.edges) in = in || Along(e, rim);
            if (!in) rim.Nullify();
            here = here || in;
          }
          if (here) group.at.push_back(foot);
        }
      (group.at.empty() ? onBase : onSharp).push_back(group);
    }
  }
  for (const Group& group : onBase) {
    BRepFilletAPI_MakeFillet mk(base, ChFi3d_Rational);
    for (const Left& l : StillSharp(base, group.edges)) mk.Add(r, l.edge);
    if (takesOthers(mk)) return {};
  }
  // As many as will go on one body, and the rest on the body as it was again:
  // rims get in each other's way where walls meet, too.
  std::vector<TopoDS_Shape> each;
  auto layers = [&](const TopoDS_Shape& from, std::vector<Group> groups) {
    while (!groups.empty()) {
      TopoDS_Shape cur;
      std::vector<Group> later;
      std::vector<Foot> at;
      for (const auto& group : groups) {
        const TopoDS_Shape next =
            RoundRuns(cur.IsNull() ? from : cur, group.edges, r);
        if (next.IsNull()) {
          later.push_back(group);
          continue;
        }
        cur = next;
        at.insert(at.end(), group.at.begin(), group.at.end());
      }
      if (cur.IsNull()) return false;
      if (!feet.empty() && from.IsSame(sharp)) cur = WithFeet(cur, sharp, base, at, feet, r);
      if (cur.IsNull()) return false;
      each.push_back(cur);
      groups = later;
    }
    return true;
  };
  if (!layers(base, onBase) || !layers(sharp, onSharp)) return {};
  if (each.size() == 1) return RequireValidBevel(each[0], "fillet", body, true);
  return BevelsTogether(base, each, "fillet");
}

}  // namespace occ
