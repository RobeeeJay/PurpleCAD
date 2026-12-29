// Rounds on both edges of a straight wall's top that is less than two of them
// thick.  Fusion makes one after the other, the second ball resting on the edge
// the first left; where one side of the wall is shorter than the radius it
// makes one round, that touches the other side and rests on the short one's far
// edge.
#include "occ_bevel_strip.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <TopTools_MapOfShape.hxx>

namespace occ {

namespace {

// How far a flat face runs on from a point of its edge, up to `most`.
double RunsDown(const TopoDS_Face& wall, const gp_Pnt& p, const gp_Vec& down,
                double most) {
  const TopoDS_Edge line =
      BRepBuilderAPI_MakeEdge(p.Translated(down * (1e-3 * most)),
                              p.Translated(down * most))
          .Edge();
  double least = most;
  for (TopExp_Explorer e(wall, TopAbs_EDGE); e.More(); e.Next()) {
    BRepExtrema_DistShapeShape gap(line, e.Current());
    if (gap.IsDone() && gap.Value() < 1e-7)
      least = std::min(least, p.Distance(gap.PointOnShape1(1)));
  }
  return least;
}

// The top of a wall thinner than two rounds, both its long edges picked.
struct ThinTop {
  TopoDS_Edge e[2];
  gp_Pnt at;                // where the first edge starts
  gp_Vec along, over, up;  // along it, to the other, and out of the top
  double length, width;
  double height[2];  // how far down each side of the wall goes, up to 3 r
};

// The one round over a wall one side of which is shorter than it: the ball
// touches the other side and rests on the far edge of the short one.
TopoDS_Shape OverShortSide(const TopoDS_Shape& body, const ThinTop& t,
                           double r) {
  const int tall = t.height[0] > t.height[1] ? 0 : 1;
  const double h = t.height[1 - tall], w = t.width;
  const double depth = h + std::sqrt(r * r - (w - r) * (w - r));
  if (depth > t.height[tall] - 1e-7) return {};
  auto at = [&](double x, double down) {
    return t.at.Translated(t.over * (tall ? w - x : x) - t.up * down);
  };
  const gp_Pnt touch = at(0, depth), rest = at(w, h);
  BRepBuilderAPI_MakeWire wire(
      BRepBuilderAPI_MakeEdge(touch, at(0, 0)).Edge(),
      BRepBuilderAPI_MakeEdge(at(0, 0), at(w, 0)).Edge(),
      BRepBuilderAPI_MakeEdge(at(w, 0), rest).Edge(),
      BRepBuilderAPI_MakeEdge(
          GC_MakeArcOfCircle(rest, at(r, depth - r), touch).Value())
          .Edge());
  if (!wire.IsDone()) return {};
  const TopoDS_Shape piece =
      BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(wire.Wire(), true).Face(),
                            t.along * t.length)
          .Shape();
  const double due = AdaptiveVolume(piece, 1e-6);
  const TopoDS_Shape out = BRepAlgoAPI_Cut(body, piece, CancelRange()).Shape();
  if (out.IsNull() ||
      std::abs(VolumeLost(body, out, 1e-6) - due) >
          BevelSlack(body, AdaptiveVolume(body, 1e-3), due, 2 * r * t.length))
    return {};
  return out;
}

}  // namespace

TopoDS_Shape FilletThinWall(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked, double r,
                            const std::vector<BevelWay>& ways) {
  if (picked.size() > 40) return {};
  std::vector<TopoDS_Edge> picks;
  for (const auto& se : picked) picks.push_back(se.edge);
  const std::vector<Left> all = StillSharp(body, picks);
  std::vector<ThinTop> tops;
  TopTools_MapOfShape paired;
  auto flat = [](const TopoDS_Face& f) {
    return BRepAdaptor_Surface(f).GetType() == GeomAbs_Plane;
  };
  for (size_t i = 0; i < all.size(); i++)
    for (size_t j = 0; j < i; j++) {
      const Left &x = all[i], &y = all[j];
      for (const TopoDS_Face& top : {x.a, x.b}) {
        if (!top.IsSame(y.a) && !top.IsSame(y.b)) continue;
        TopoDS_Vertex shared;
        if (TopExp::CommonVertex(x.edge, y.edge, shared)) continue;
        const double width =
            std::min(Across(x.edge, y.edge), Across(y.edge, x.edge));
        if (width > 2 * r * (1 - 1e-6)) continue;
        // Straight, side by side, on a flat top with upright flat sides.
        const TopoDS_Face side[2] = {x.a.IsSame(top) ? x.b : x.a,
                                     y.a.IsSame(top) ? y.b : y.a};
        const BRepAdaptor_Curve c(x.edge), d(y.edge);
        if (width < r || c.GetType() != GeomAbs_Line ||
            d.GetType() != GeomAbs_Line || !flat(top) || !flat(side[0]) ||
            !flat(side[1]) || std::abs(x.turn - M_PI / 2) > 1e-6 ||
            std::abs(y.turn - M_PI / 2) > 1e-6 || paired.Contains(x.edge) ||
            paired.Contains(y.edge))
          return {};
        ThinTop t{{x.edge, y.edge}, c.Value(c.FirstParameter())};
        const gp_Vec run(t.at, c.Value(c.LastParameter()));
        t.length = run.Magnitude();
        t.along = run / t.length;
        t.up = OutOf(top, t.at);
        t.over = OutOf(side[1], d.Value(d.FirstParameter()));
        t.width = width;
        const gp_Pnt other = t.at.Translated(t.over * width);
        const gp_Pnt ends[2] = {d.Value(d.FirstParameter()),
                                d.Value(d.LastParameter())};
        const int turned = ends[0].Distance(other) < 1e-6 ? 0 : 1;
        if (ends[turned].Distance(other) > 1e-6 ||
            ends[1 - turned].Distance(other.Translated(run)) > 1e-6)
          return {};
        for (int k = 0; k < 2; k++) {
          double low = 1e300, high = 0;
          for (int n = 0; n < 9; n++) {
            const gp_Pnt p = (k ? other : t.at)
                                 .Translated(run * (0.01 + 0.98 * n / 8.0));
            const double h = RunsDown(side[k], p, t.up.Reversed(), 3 * r);
            low = std::min(low, h);
            high = std::max(high, h);
          }
          if (low < r - 1e-9 && high - low > 1e-6) return {};
          t.height[k] = low;
        }
        // A short side needs the wall's ends cut off square.
        if (std::min(t.height[0], t.height[1]) < r - 1e-9) {
          TopTools_IndexedDataMapOfShapeListOfShape cornerFaces;
          TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_FACE,
                                        cornerFaces);
          for (const TopoDS_Edge& e : t.e)
            for (TopExp_Explorer v(e, TopAbs_VERTEX); v.More(); v.Next()) {
              const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v.Current()));
              const double way = gp_Vec(t.at, p).Dot(t.along) > t.length / 2
                                     ? 1
                                     : -1;
              for (const TopoDS_Shape& f : cornerFaces.FindFromKey(v.Current()))
                if (!f.IsSame(top) && !f.IsSame(side[0]) &&
                    !f.IsSame(side[1]) &&
                    OutOf(TopoDS::Face(f), p).Dot(t.along) * way < 1 - 1e-9)
                  return {};
            }
        }
        paired.Add(x.edge);
        paired.Add(y.edge);
        tops.push_back(t);
      }
    }
  if (tops.empty()) return {};

  // One side of each tall wall and every other pick, then the walls' second
  // sides, whose ball rests on what the first left of the top.
  TopoDS_Shape cur = body;
  std::vector<TopoDS_Edge> first, second;
  for (const auto& t : tops) {
    if (std::min(t.height[0], t.height[1]) < r - 1e-9) {
      cur = OverShortSide(cur, t, r);
      if (cur.IsNull()) return {};
      continue;
    }
    first.push_back(t.e[0]);
    second.push_back(t.e[1]);
  }
  for (const auto& l : all)
    if (!paired.Contains(l.edge)) first.push_back(l.edge);
  for (const auto& [edges, way] :
       {std::pair{first, ways},
        std::pair{second, std::vector<BevelWay>{
                              [&](const TopoDS_Shape& s,
                                  const std::vector<SelectedEdge>& es) {
                                return BevelThroughFace(s, es, r, true);
                              }}}}) {
    if (edges.empty()) continue;
    std::vector<SelectedEdge> now;
    for (const auto& l : StillSharp(cur, edges))
      now.push_back({l.edge, TopoDS_Face()});
    if (now.size() < edges.size()) return {};
    cur = FirstBevel(way, cur, now);
    if (cur.IsNull()) return {};
  }
  return RequireValidBevel(cur, "fillet", body, true);
}

}  // namespace occ
