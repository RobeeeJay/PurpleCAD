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
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <TopTools_MapOfShape.hxx>
#include <BRepPrimAPI_MakeHalfSpace.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>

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

// Whether an edge runs along another, or part of it.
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

}  // namespace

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

namespace {

TopoDS_Shape RoundPlain(const TopoDS_Shape& body,
                        const std::vector<TopoDS_Edge>& edges, double r) {
  try {
    // Trying runs OCC can't make is the plan here, and one can fault: without
    // this the fault ends the whole op, not the try.
    OCC_CATCH_SIGNALS
    BRepFilletAPI_MakeFillet mk(body, ChFi3d_Rational);
    for (const auto& e : edges) mk.Add(r, e);
    mk.Build(CancelRange());
    if (!mk.IsDone()) return {};
    return RequireValidBevel(mk.Shape(), "fillet", body, true);
  } catch (const Standard_Failure&) {
    return {};
  } catch (const InvalidBevel&) {
    return {};
  }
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

// An inside corner whose rims stop at it: a rib's foot, say, where the floor
// goes on past the rib.  Rounded with the corner, such a rim ends in an arc
// that runs flat into the floor, which OCC can't make at any size.
struct Foot {
  TopoDS_Edge edge;
  gp_Pnt at;               // one end of it
  gp_Vec along, na, nb;    // to its other end, and its faces' ways out
  double length;
  // At each end: the picked rim that stops there, if one does, and the way out
  // of the face that goes on past it.
  TopoDS_Edge rim[2];
  gp_Vec floor[2];
};

// Whether the corner is a foot, between flat faces and square to both ends.
bool IsFoot(const TopoDS_Shape& body, const Left& l,
            const TopTools_IndexedMapOfShape& picked, Foot& out) {
  const BRepAdaptor_Curve c(l.edge);
  if (c.GetType() != GeomAbs_Line ||
      BRepAdaptor_Surface(l.a).GetType() != GeomAbs_Plane ||
      BRepAdaptor_Surface(l.b).GetType() != GeomAbs_Plane)
    return false;
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces, cornerEdges;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_EDGE, cornerEdges);
  TopoDS_Vertex v[2];
  TopExp::Vertices(l.edge, v[0], v[1]);
  if (v[0].IsNull() || v[1].IsNull()) return false;
  const gp_Pnt p = BRep_Tool::Pnt(v[0]), q = BRep_Tool::Pnt(v[1]);
  out = Foot{l.edge, p, gp_Vec(p, q).Normalized(), OutOf(l.a, p),
             OutOf(l.b, p), p.Distance(q)};
  bool foot = false;
  for (int k = 0; k < 2; k++) {
    int rims = 0;
    TopTools_MapOfShape seen;  // an edge is listed once for each of its faces
    for (const TopoDS_Shape& e : cornerEdges.FindFromKey(v[k])) {
      if (e.IsSame(l.edge) || !picked.Contains(e) || !seen.Add(e)) continue;
      const TopTools_ListOfShape& fs = edgeFaces.FindFromKey(e);
      if (fs.Extent() != 2) return false;
      const bool onA = fs.First().IsSame(l.a) || fs.Last().IsSame(l.a);
      const bool onB = fs.First().IsSame(l.b) || fs.Last().IsSame(l.b);
      if (onA == onB) return false;
      const TopoDS_Face top = Beyond(fs, onA ? l.a : l.b);
      if (top.IsNull() ||
          std::abs(OutOf(top, k ? q : p).Dot(out.along) - (k ? 1 : -1)) > 1e-6)
        return false;
      rims++;
      // Where the rim goes on round the corner as well, OCC runs along it.
      bool goesOn = false;
      const TopoDS_Shape side = onA ? l.b : l.a;
      for (const TopoDS_Shape& o : cornerEdges.FindFromKey(v[k])) {
        if (o.IsSame(l.edge) || o.IsSame(e)) continue;
        bool tops = false, sides = false;
        for (const TopoDS_Shape& f : edgeFaces.FindFromKey(o)) {
          tops = tops || f.IsSame(top);
          sides = sides || f.IsSame(side);
        }
        if (!tops || !sides) continue;
        for (const Left& at : StillSharp(body, {TopoDS::Edge(o)}))
          goesOn = goesOn || at.turn > 0;
      }
      if (goesOn) continue;
      out.rim[k] = TopoDS::Edge(e);
      out.floor[k] = onA ? out.nb : out.na;
      foot = true;
    }
    if (rims > 1) return false;
  }
  return foot;
}

// The corner's round, its rims rounded too, down to a radius into the body:
// what to add to the body whose rims were rounded with the corner sharp.
TopoDS_Shape FootPiece(const TopoDS_Shape& body, const Foot& f, double r) {
  const double cosTurn = f.na.Dot(f.nb);
  if (cosTurn < -0.4) return {};
  const TopoDS_Shape filled = RoundPlain(body, {f.edge}, r);
  if (filled.IsNull()) return {};
  const gp_Pnt axis =
      f.at.Translated((f.na + f.nb) * (r / (1 + cosTurn)));
  // From one face's foot of the round to the other's.
  gp_Vec from = f.na.Reversed();
  gp_Dir turn(from.Crossed(f.nb.Reversed()));
  const double angle = f.na.Angle(f.nb);
  auto at = [&](double out, double up) {
    return axis.Translated(from * out + f.along * up);
  };
  auto turned = [&](const TopoDS_Wire& w) {
    return BRepPrimAPI_MakeRevol(BRepBuilderAPI_MakeFace(w, true).Face(),
                                 gp_Ax1(axis, turn), angle)
        .Shape();
  };
  BRepBuilderAPI_MakePolygon all(at(r, 0), at(2 * r, 0), at(2 * r, f.length),
                                 at(r, f.length), true);
  TopoDS_Shape piece =
      BRepAlgoAPI_Common(filled, turned(all.Wire()), CancelRange()).Shape();
  for (int k = 0; k < 2 && !piece.IsNull(); k++) {
    if (f.rim[k].IsNull()) continue;
    const double end = k ? f.length : 0, in = k ? -r : r;
    // The straight round also took the wedge between the turned one and the
    // floor, where the top is flat out to the floor.
    const gp_Vec& floorOut = f.floor[k];
    const gp_Vec& side = floorOut.IsEqual(f.nb, 1e-9, 1e-9) ? f.na : f.nb;
    const gp_Vec up = f.along * end;
    const gp_Pnt touch = axis.Translated(side * -r + up);
    const gp_Pnt corner = f.at.Translated(up);
    gp_Vec down = f.along.Crossed(floorOut);
    down *= -r / down.Dot(side);
    BRepBuilderAPI_MakePolygon wedge(touch, touch.Translated(side * -r),
                                     corner.Translated(down), corner, true);
    const TopoDS_Shape flat =
        BRepAlgoAPI_Common(
            filled,
            BRepPrimAPI_MakePrism(
                BRepBuilderAPI_MakeFace(wedge.Wire(), true).Face(),
                f.along * in)
                .Shape(),
            CancelRange())
            .Shape();
    piece = BRepAlgoAPI_Fuse(piece, flat, CancelRange()).Shape();
    const gp_Pnt a = at(r, end), b = at(2 * r, end), c = at(r, end + in);
    const double h = r * (1 - std::sqrt(0.5));
    const gp_Pnt mid = at(r + h, end + (k ? -h : h));
    BRepBuilderAPI_MakeWire w(
        BRepBuilderAPI_MakeEdge(a, b).Edge(),
        BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(b, mid, c).Value()).Edge(),
        BRepBuilderAPI_MakeEdge(c, a).Edge());
    if (!w.IsDone()) return {};
    // The floor's own body stays, however near the round comes to it.
    const gp_Pln floor(f.at, gp_Dir(f.floor[k]));
    const TopoDS_Shape above =
        BRepPrimAPI_MakeHalfSpace(BRepBuilderAPI_MakeFace(floor).Face(),
                                  f.at.Translated(f.floor[k] * r))
            .Solid();
    const TopoDS_Shape off =
        BRepAlgoAPI_Common(turned(w.Wire()), above, CancelRange()).Shape();
    piece = BRepAlgoAPI_Cut(piece, off, CancelRange()).Shape();
  }
  return piece;
}

// `rounded`, made with every foot's corner sharp, with those corners added:
// their rims rounded at the ends named in `at`, and left sharp at the others.
TopoDS_Shape WithFeet(const TopoDS_Shape& rounded, const TopoDS_Shape& sharp,
                      const TopoDS_Shape& base, const std::vector<Foot>& at,
                      const std::vector<Foot>& feet, double r) {
  TopTools_ListOfShape pieces, onto;
  double most = 0;
  for (Foot foot : feet) {
    for (int k = 0; k < 2; k++) {
      bool here = false;
      for (const auto& a : at)
        here = here || (a.edge.IsSame(foot.edge) && !a.rim[k].IsNull());
      if (!here) foot.rim[k].Nullify();
    }
    const TopoDS_Shape piece = FootPiece(sharp, foot, r);
    if (piece.IsNull()) return {};
    for (TopExp_Explorer e(piece, TopAbs_SOLID); e.More(); e.Next())
      pieces.Append(e.Current());
    most += AdaptiveVolume(piece, 1e-6);
  }
  for (TopExp_Explorer e(rounded, TopAbs_SOLID); e.More(); e.Next())
    onto.Append(e.Current());
  const TopoDS_Shape whole =
      BalancedBoolean(BooleanKind::Union, onto, pieces, 1e-7);
  if (whole.IsNull()) return {};
  const double added = -VolumeLost(rounded, whole, 1e-6);
  // Not past the body with its corners rounded and its rims sharp.
  if (!(added > 0) || added > most || VolumeLost(base, whole, 1e-6) < 0)
    return {};
  try {
    return RequireValidBevel(UnifyWithinATurn(whole).shape, "fillet", sharp);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(whole, "fillet", sharp, true);
  }
}

}  // namespace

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
  TopTools_IndexedMapOfShape all;
  for (const auto& e : picks) all.Add(e);
  std::vector<Foot> feet;
  std::vector<TopoDS_Edge> inside, first;
  for (const auto& l : StillSharp(body, picks)) {
    if (l.turn > 0) continue;
    inside.push_back(l.edge);
    Foot foot;
    if (IsFoot(body, l, all, foot))
      feet.push_back(foot);
    else
      first.push_back(l.edge);
  }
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
  for (int c = 1; c <= n; c++)
    for (int k = 1; k <= runs.NbEdges(c); k++) {
      const TopoDS_Vertex at =
          BRepBuilderAPI_MakeVertex(MiddleOf(runs.Edge(c, k))).Vertex();
      for (const auto& o : others) {
        BRepExtrema_DistShapeShape gap(at, o);
        if (gap.IsDone() && gap.Value() < 1e-7) return {};
      }
    }
  // Runs each side of a wall twice the radius thick: neither can be made on
  // the other's result, which leaves it a face exactly as wide as itself.
  std::vector<std::vector<int>> facing(n + 1);
  bool any = false;
  for (size_t i = 0; i < rims.size(); i++)
    for (size_t j = 0; j < i; j++) {
      const Left &x = rims[i], &y = rims[j];
      const bool same = x.a.IsSame(y.a) || x.a.IsSame(y.b) ||
                        x.b.IsSame(y.a) || x.b.IsSame(y.b);
      if (!same) continue;
      TopoDS_Vertex shared;
      if (TopExp::CommonVertex(x.edge, y.edge, shared)) continue;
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
  std::vector<int> side(n + 1, 0);
  for (int c = 1; c <= n; c++) {
    if (side[c]) continue;
    side[c] = 1;
    std::vector<int> next{c};
    while (!next.empty()) {
      const int at = next.back();
      next.pop_back();
      for (const int o : facing[at]) {
        if (side[o] == side[at]) return {};
        if (side[o]) continue;
        side[o] = -side[at];
        next.push_back(o);
      }
    }
  }
  // The runs to make together: those of one side that share a corner, which
  // only comes out right made at once.  `at` are the feet they stop at.
  struct Group {
    std::vector<TopoDS_Edge> edges;
    std::vector<Foot> at;
  };
  std::vector<Group> onBase, onSharp;
  for (const int s : {1, -1}) {
    std::vector<SelectedEdge> edges;
    for (const auto& e : across) edges.push_back({e, TopoDS_Face()});
    for (const auto& l : rims)
      if (side[runs.Contour(l.edge)] == s)
        edges.push_back({l.edge, TopoDS_Face()});
    for (const auto& chain : ChainsOf(edges)) {
      Group group;
      for (const auto& se : chain) group.edges.push_back(se.edge);
      for (Foot foot : feet) {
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
