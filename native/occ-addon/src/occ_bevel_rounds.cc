// A round on an edge that ends where earlier rounds meet.  OCC's ball has to
// stop dead in such a corner, and MakeFillet gives up: round two edges of a box
// at a corner, then the third by as much, and it refuses.  Fusion comes to what
// rounding them together gives, the largest radius first.  So near the edge the
// earlier rounds are taken off, all of them made again with this one, and what
// that takes off (or fills in) is done to the body.
#include "occ_core.h"
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepLProp_SLProps.hxx>
#include <TopTools_MapOfShape.hxx>
#include <GeomAPI_ProjectPointOnCurve.hxx>

namespace occ {
namespace {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

// The radius a face is rounded to, 0 when it isn't a round: one of its
// curvatures is the same all over, and across it lies the arc of the ball.
// `across` is that direction at (u, v).
double RoundAt(const BRepAdaptor_Surface& s, double u, double v, gp_Dir* across) {
  BRepLProp_SLProps at(s, u, v, 2, 1e-9);
  if (!at.IsCurvatureDefined()) return 0;
  const double a = std::abs(at.MinCurvature()), b = std::abs(at.MaxCurvature());
  const double k = std::max(a, b);
  if (!(k > 1e-9)) return 0;
  if (across && !at.IsUmbilic()) {
    gp_Dir most, least;
    at.CurvatureDirections(most, least);
    *across = b >= a ? most : least;
  }
  return 1 / k;
}

double RadiusOf(const TopoDS_Face& f) {
  const BRepAdaptor_Surface s(f);
  if (s.GetType() == GeomAbs_Plane) return 0;
  double r = 0;
  for (const double p : {0.5, 0.2, 0.8})
    for (const double q : {0.5, 0.2, 0.8}) {
      const double here = RoundAt(
          s, s.FirstUParameter() + p * (s.LastUParameter() - s.FirstUParameter()),
          s.FirstVParameter() + q * (s.LastVParameter() - s.FirstVParameter()),
          nullptr);
      if (r == 0) r = here;
      if (!(here > 0) || std::abs(here - r) > 1e-3 * r) return 0;
    }
  return r;
}

gp_Pnt Middle(const TopoDS_Edge& e, double t = 0.5) {
  const BRepAdaptor_Curve c(e);
  return c.Value(c.FirstParameter() * (1 - t) + c.LastParameter() * t);
}

// Whether two faces run smoothly into each other over an edge.
bool Smooth(const TopoDS_Edge& e, const TopoDS_Face& a, const TopoDS_Face& b) {
  for (const double t : {0.5, 0.2, 0.8}) {
    gp_Dir n, m;
    if (!NormalAlongEdge(a, e, t, n) || !NormalAlongEdge(b, e, t, m) ||
        n.Angle(m) > 1e-2)
      return false;
  }
  return true;
}

// Whether an edge of a round lies across it, where the next stretch of the
// round joins on, rather than along it, where it runs out onto a wall.
bool LiesAcross(const TopoDS_Edge& e, const TopoDS_Face& round) {
  double f, l;
  const Handle(Geom2d_Curve) on = BRep_Tool::CurveOnSurface(e, round, f, l);
  if (on.IsNull()) return false;
  const gp_Pnt2d uv = on->Value((f + l) / 2);
  gp_Dir across;
  if (RoundAt(BRepAdaptor_Surface(round), uv.X(), uv.Y(), &across) == 0)
    return false;
  const BRepAdaptor_Curve c(e);
  gp_Pnt p;
  gp_Vec along;
  c.D1((c.FirstParameter() + c.LastParameter()) / 2, p, along);
  return along.Magnitude() > 1e-12 &&
         std::abs(gp_Dir(along) * across) > std::sqrt(0.5);
}

TopoDS_Face Other(const EdgeFaces& edgeFaces, const TopoDS_Shape& e,
                  const TopoDS_Shape& f) {
  if (edgeFaces.Contains(e))
    for (const TopoDS_Shape& g : edgeFaces.FindFromKey(e))
      if (!g.IsSame(f)) return TopoDS::Face(g);
  return TopoDS_Face();
}

bool Borders(const EdgeFaces& edgeFaces, const TopoDS_Shape& e,
             const TopoDS_Shape& f) {
  for (const TopoDS_Shape& g : edgeFaces.FindFromKey(e))
    if (g.IsSame(f)) return true;
  return false;
}

struct EarlierRound {
  TopoDS_Face face;
  double radius;
};

// The rounds that meet at the picks' ends, as far as they run on smoothly.
// Empty when there are none, or an end is something this can't answer for.
std::vector<EarlierRound> RoundsAtEnds(const TopoDS_Shape& body,
                                       const std::vector<SelectedEdge>& picked,
                                       const std::vector<SelectedEdge>& across,
                                       double r) {
  EdgeFaces edgeFaces, cornerEdges;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_EDGE, cornerEdges);
  std::map<int, std::vector<TopoDS_Edge>> at;
  TopTools_IndexedMapOfShape corners, chosen;
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge) ||
        edgeFaces.FindFromKey(se.edge).Extent() != 2)
      return {};
    chosen.Add(se.edge);
    for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next()) {
      auto& here = at[corners.Add(v.Current())];
      if (here.empty() || !here.back().IsSame(se.edge)) here.push_back(se.edge);
    }
  }
  std::vector<EarlierRound> out;
  TopTools_IndexedMapOfShape seen;
  auto add = [&](const TopoDS_Face& f, double radius) {
    if (seen.Add(f) == (int)out.size() + 1) out.push_back({f, radius});
  };
  for (const auto& [corner, edges] : at) {
    if (edges.size() != 1) continue;
    const TopTools_ListOfShape& two = edgeFaces.FindFromKey(edges[0]);
    const TopoDS_Face wall[2] = {TopoDS::Face(two.First()),
                                 TopoDS::Face(two.Last())};
    // The round that runs out onto one of the pick's walls at a corner.
    auto roundOnto = [&](const TopoDS_Face& onto, const TopoDS_Shape& v) {
      for (const TopoDS_Shape& s : cornerEdges.FindFromKey(v)) {
        const TopoDS_Edge e = TopoDS::Edge(s);
        if (chosen.Contains(e) || BRep_Tool::Degenerated(e) ||
            !Borders(edgeFaces, e, onto))
          continue;
        const TopoDS_Face f = Other(edgeFaces, e, onto);
        if (!f.IsNull() && Smooth(e, onto, f) && RadiusOf(f) > 0 &&
            !LiesAcross(e, f))
          return f;
      }
      return TopoDS_Face();
    };
    TopoDS_Face round[2] = {roundOnto(wall[0], corners(corner)),
                            roundOnto(wall[1], corners(corner))};
    // With walls that curve or lean, one of two runs out a little further on,
    // where the other's edge along the wall ends.
    for (int i = 0; i < 2; i++) {
      if (round[i].IsNull() || !round[1 - i].IsNull()) continue;
      for (const TopoDS_Shape& s : cornerEdges.FindFromKey(corners(corner))) {
        const TopoDS_Edge e = TopoDS::Edge(s);
        if (chosen.Contains(e) || !Borders(edgeFaces, e, round[i]) ||
            !Borders(edgeFaces, e, wall[1 - i]))
          continue;
        for (TopExp_Explorer v(e, TopAbs_VERTEX); v.More(); v.Next())
          if (!v.Current().IsSame(corners(corner)) &&
              BRep_Tool::Pnt(TopoDS::Vertex(v.Current()))
                      .Distance(BRep_Tool::Pnt(
                          TopoDS::Vertex(corners(corner)))) < 2 * r)
            round[1 - i] = roundOnto(wall[1 - i], v.Current());
      }
    }
    const double a = round[0].IsNull() ? 0 : RadiusOf(round[0]);
    const double b = round[1].IsNull() ? 0 : RadiusOf(round[1]);
    if (!a && !b) continue;
    const double off = 1e-3 * r;
    if (a && b ? std::abs(a - b) > off || a > r + off
               : std::abs(std::max(a, b) - r) > off)
      return {};
    // One round alone at the end and the pick could go on over it, round the
    // corner.  Fusion stops it there when that is as far as the picks go.
    if (!a || !b) {
      const int i = a ? 0 : 1;
      if (std::none_of(across.begin(), across.end(), [&](const auto& se) {
            return Borders(edgeFaces, se.edge, round[i]) &&
                   Borders(edgeFaces, se.edge, wall[1 - i]);
          }))
        return {};
    }
    for (int i = 0; i < 2; i++)
      if (!round[i].IsNull()) add(round[i], RadiusOf(round[i]));
  }
  // Each as far as it goes on smoothly in the next stretch.
  for (size_t i = 0; i < out.size(); i++) {
    const EarlierRound from = out[i];
    for (TopExp_Explorer e(from.face, TopAbs_EDGE); e.More(); e.Next()) {
      const TopoDS_Edge edge = TopoDS::Edge(e.Current());
      const TopoDS_Face next = Other(edgeFaces, edge, from.face);
      if (next.IsNull() || !Smooth(edge, from.face, next) ||
          !LiesAcross(edge, from.face))
        continue;
      const double radius = RadiusOf(next);
      if (std::abs(radius - from.radius) < 1e-3 * r) add(next, from.radius);
    }
  }
  return out;
}

// The edges of `s` that lie along `e`.
std::vector<TopoDS_Edge> AlongEdge(const TopoDS_Shape& s,
                                   const TopoDS_Edge& e) {
  std::vector<TopoDS_Edge> out;
  double f, l;
  const Handle(Geom_Curve) line = BRep_Tool::Curve(e, f, l);
  if (line.IsNull()) return out;
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(s, TopAbs_EDGE, edges);
  for (int i = 1; i <= edges.Extent(); i++) {
    const TopoDS_Edge x = TopoDS::Edge(edges(i));
    if (BRep_Tool::Degenerated(x)) continue;
    bool on = true;
    for (const double t : {0.5, 0.1, 0.9}) {
      GeomAPI_ProjectPointOnCurve near(Middle(x, t), line);
      on = on && near.NbPoints() > 0 && near.LowerDistance() < 1e-5;
    }
    if (on) out.push_back(x);
  }
  return out;
}

double Gap(const TopoDS_Shape& s, const gp_Pnt& p) {
  BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(p).Vertex(), s);
  return d.IsDone() ? d.Value() : 1e9;
}

TopTools_ListOfShape Solids(const TopoDS_Shape& s) {
  TopTools_ListOfShape out;
  for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next())
    out.Append(ex.Current());
  return out;
}

// A piece of a body, with the earlier rounds near the picks on it.
struct Corner {
  TopoDS_Shape was, sharp;
  std::vector<SelectedEdge> picks;
  std::vector<EarlierRound> rounds;
  double lo[3], hi[3];

  // Whether a point is on a side of the box the piece was cut out by.
  bool OnSide(const gp_Pnt& p, double t) const {
    for (int i = 0; i < 3; i++)
      if (p.Coord(i + 1) < lo[i] + t || p.Coord(i + 1) > hi[i] - t) return true;
    return false;
  }
};

// The body within `margin` of the picks, and the same without the rounds.
bool TakeRoundsOff(const TopoDS_Shape& body,
                   const std::vector<SelectedEdge>& picked,
                   const std::vector<SelectedEdge>& across, double r,
                   double margin, Corner* out) {
  Bnd_Box around;
  for (const auto& se : picked)
    BRepBndLib::AddOptimal(se.edge, around, false, false);
  around.SetGap(0);
  around.Enlarge(margin);
  around.Get(out->lo[0], out->lo[1], out->lo[2], out->hi[0], out->hi[1],
             out->hi[2]);
  TopTools_ListOfShape whole, box;
  whole.Append(body);
  box.Append(BRepPrimAPI_MakeBox(gp_Pnt(out->lo[0], out->lo[1], out->lo[2]),
                                 gp_Pnt(out->hi[0], out->hi[1], out->hi[2]))
                 .Shape());
  const TopoDS_Shape near =
      BalancedBoolean(BooleanKind::Common, whole, box, 1e-7);
  if (near.IsNull()) return false;
  // The lump the picks are on.
  for (const TopoDS_Shape& lump : Solids(near)) {
    std::vector<SelectedEdge> on;
    for (const auto& se : picked) {
      const SelectedEdge s = SamePickIn(lump, se);
      if (!s.edge.IsNull()) on.push_back(s);
    }
    if (on.size() == picked.size()) out->was = lump, out->picks = on;
  }
  if (out->was.IsNull()) return false;
  std::vector<SelectedEdge> over;
  for (const auto& se : across) {
    over.push_back(SamePickIn(out->was, se));
    if (over.back().edge.IsNull()) return false;
  }
  out->rounds = RoundsAtEnds(out->was, out->picks, over, r);
  if (out->rounds.empty() || out->rounds.size() > 40) return false;

  std::vector<TopoDS_Face> faces;
  for (const auto& q : out->rounds) faces.push_back(q.face);
  if (!ClosesQuickly(out->was, faces)) return false;
  BRepAlgoAPI_Defeaturing undo;
  undo.SetShape(out->was);
  for (const auto& f : faces) undo.AddFaceToRemove(f);
  undo.SetRunParallel(false);
  undo.Build(CancelRange());
  if (!undo.IsDone() || undo.HasErrors() || undo.HasWarnings()) return false;
  const TopTools_ListOfShape one = Solids(undo.Shape());
  if (one.Extent() != 1) return false;
  out->sharp = one.First();
  return BRepCheck_Analyzer(out->sharp).IsValid();
}

struct Rounded {
  TopoDS_Edge edge;
  double radius;
};

// The edges to round on the piece without its rounds: the picks, and those
// that came back when the rounds went, each at the radius it had.
std::vector<Rounded> EdgesToRound(const Corner& c, double r, double margin) {
  std::vector<Rounded> out;
  TopTools_IndexedMapOfShape taken;
  for (const auto& se : c.picks)
    for (const TopoDS_Edge& e : AlongEdge(c.sharp, se.edge))
      if (Gap(se.edge, Middle(e)) < margin &&
          taken.Add(e) == (int)out.size() + 1)
        out.push_back({e, r});
  if (out.size() < c.picks.size()) return {};
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(c.sharp, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const TopoDS_Shape skin = TopExp_Explorer(c.was, TopAbs_SHELL).Current();
  for (int i = 1; i <= edgeFaces.Extent(); i++) {
    const TopoDS_Edge e = TopoDS::Edge(edgeFaces.FindKey(i));
    if (BRep_Tool::Degenerated(e) || taken.Contains(e)) continue;
    const gp_Pnt p = Middle(e);
    if (c.OnSide(p, 1e-6) || Gap(skin, p) < 1e-4 * r) continue;
    double radius = 0, least = 1e9;
    for (const auto& q : c.rounds) {
      const double d = Gap(q.face, p);
      if (d < least) least = d, radius = q.radius;
    }
    out.push_back({e, radius});
  }
  return out;
}

// All of one radius at once, the largest first.
TopoDS_Shape RoundAll(const TopoDS_Shape& sharp,
                      const std::vector<Rounded>& edges, double r) {
  std::vector<double> sizes;
  for (const auto& e : edges)
    if (std::none_of(sizes.begin(), sizes.end(), [&](double s) {
          return std::abs(s - e.radius) < 1e-3 * r;
        }))
      sizes.push_back(e.radius);
  std::sort(sizes.rbegin(), sizes.rend());
  TopoDS_Shape made = sharp;
  for (const double size : sizes) {
    TopTools_IndexedMapOfShape with;
    for (const auto& e : edges)
      if (std::abs(e.radius - size) < 1e-3 * r)
        for (const TopoDS_Edge& x : AlongEdge(made, e.edge)) with.Add(x);
    if (with.IsEmpty()) return {};
    BRepFilletAPI_MakeFillet mk(made, ChFi3d_Rational);
    for (int i = 1; i <= with.Extent(); i++) mk.Add(size, TopoDS::Edge(with(i)));
    mk.Build(CancelRange());
    if (!mk.IsDone() || !GoesOneWay(made, mk.Shape(), RoundedBy(mk), size))
      return {};
    const TopTools_ListOfShape one =
        Solids(RequireValidBevel(mk.Shape(), "fillet", made, true));
    if (one.Extent() != 1) return {};
    made = one.First();
  }
  return made;
}

TopoDS_Shape RoundTogether(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked,
                           const std::vector<SelectedEdge>& across, double r,
                           double margin) {
  Corner c;
  if (!TakeRoundsOff(body, picked, across, r, margin, &c)) return {};
  const std::vector<Rounded> edges = EdgesToRound(c, r, margin);
  if (edges.empty()) return {};
  TopoDS_Shape made = RoundAll(c.sharp, edges, r);
  if (made.IsNull()) return {};
  // What that did to the corner is done to the body.  On a copy: the two share
  // the faces no round touched, and OCC took a fifth of the corner to be in
  // neither.
  made = BRepBuilderAPI_Copy(made).Shape();
  // Taken off, then added.
  double volume[2] = {0, 0};
  TopTools_ListOfShape parts[2];
  for (int i = 0; i < 2; i++) {
    TopTools_ListOfShape from, less;
    from.Append(i ? made : c.was);
    less.Append(i ? c.was : made);
    const TopoDS_Shape left =
        BalancedBoolean(BooleanKind::Cut, from, less, 1e-7);
    if (left.IsNull()) return {};
    for (const TopoDS_Shape& s : Solids(left)) {
      // Rounds all made again at once can meet otherwise at their far ends
      // than they did, so only the pieces at the picks count.  Held against a
      // piece's shell: asked about the solid, OCC first looks whether the edge
      // is inside it, and said so of one 0.6 away.
      const TopoDS_Shape skin = TopExp_Explorer(s, TopAbs_SHELL).Current();
      if (std::none_of(c.picks.begin(), c.picks.end(), [&](const auto& se) {
            BRepExtrema_DistShapeShape d(se.edge, skin);
            return d.IsDone() && d.Value() < 1e-6;
          }))
        continue;
      // One out at the sides runs on past them.
      Bnd_Box reach;
      BRepBndLib::AddOptimal(s, reach, false, false);
      if (c.OnSide(reach.CornerMin(), 1e-4) || c.OnSide(reach.CornerMax(), 1e-4))
        return {};
      volume[i] += std::abs(AdaptiveVolume(s, 1e-6));
      parts[i].Append(s);
    }
  }
  const bool cut = volume[0] > volume[1];
  const double change = std::max(volume[0], volume[1]);
  if (!(change > 0) || std::min(volume[0], volume[1]) > 1e-3 * change)
    return {};
  TopTools_ListOfShape whole;
  whole.Append(body);
  const TopoDS_Shape out =
      BalancedBoolean(cut ? BooleanKind::Cut : BooleanKind::Union, whole,
                      parts[cut ? 0 : 1], 1e-7);
  if (out.IsNull()) return {};
  const double lost = VolumeLost(body, out, 1e-7) * (cut ? 1 : -1);
  if (std::abs(lost - change) > 1e-3 * change) return {};
  return RequireValidBevel(out, "fillet", body, true);
}

}  // namespace

TopoDS_Shape FilletWithRounds(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& all, double r) {
  // Fusion carries a pick on along the crease between two rounds at its end,
  // and over a round as wide as itself.  Neither edge is there once the rounds
  // are off.
  std::vector<SelectedEdge> picked, across;
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& se : all) {
    if (!edgeFaces.Contains(se.edge)) return {};
    const TopTools_ListOfShape& two = edgeFaces.FindFromKey(se.edge);
    const TopoDS_Face f = TopoDS::Face(two.First()), g = TopoDS::Face(two.Last());
    const double a = RadiusOf(f), b = RadiusOf(g), off = 1e-3 * r;
    if (a > 0 && b > 0 && std::abs(a - b) < off && a < r + off) continue;
    if ((std::abs(a - r) < off && LiesAcross(se.edge, f)) ||
        (std::abs(b - r) < off && LiesAcross(se.edge, g)))
      across.push_back(se);
    else
      picked.push_back(se);
  }
  if (picked.empty() || picked.size() > 60 ||
      RoundsAtEnds(body, picked, across, r).empty())
    return {};
  // The nearer the box, the less of the body is in it to go wrong.
  for (const double margin : {1.7, 3.1, 6.3}) try {
      const TopoDS_Shape made =
          RoundTogether(body, picked, across, r, margin * r);
      if (!made.IsNull()) return made;
    } catch (const std::exception&) {
    }
  return {};
}

}  // namespace occ
