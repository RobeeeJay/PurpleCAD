// An inside corner whose rims stop at it: a rib's foot where the floor goes on
// past the rib, or a wall's where its side is flush with what it stands
// against.  Rounded with the corner, such a rim ends in an arc that runs flat
// into the floor, or smoothly into an edge nobody picked, and OCC refuses that,
// makes a patch of its own, or rounds the edge too.  Here the rims are made
// with the corner sharp, and the corner's round is built by itself and added.
#include "occ_bevel_strip.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepPrimAPI_MakeHalfSpace.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <TopTools_MapOfShape.hxx>

namespace occ {

// The way an edge sets off from one of its ends.
gp_Vec WayFrom(const TopoDS_Edge& e, const TopoDS_Vertex& end) {
  const BRepAdaptor_Curve c(e);
  const bool last = BRep_Tool::Parameter(end, e) >
                    0.5 * (c.FirstParameter() + c.LastParameter());
  gp_Pnt p;
  gp_Vec d;
  c.D1(last ? c.LastParameter() : c.FirstParameter(), p, d);
  if (d.Magnitude() < 1e-12) return {};
  d.Normalize();
  return last ? d.Reversed() : d;
}

namespace {

using Shared = TopTools_IndexedDataMapOfShapeListOfShape;

enum class Kind { kFoot, kPlain, kOther };

// What an inside corner is: a foot where a rim stops at either end, between flat
// faces and square to both of those ends.
Kind KindOf(const TopoDS_Edge& edge, const Shared& edgeFaces,
            const Shared& cornerEdges, const TopTools_IndexedMapOfShape& picked,
            double r, Foot& out) {
  const TopTools_ListOfShape& two = edgeFaces.FindFromKey(edge);
  if (two.Extent() != 2) return Kind::kOther;
  const TopoDS_Face a = TopoDS::Face(two.First()), b = TopoDS::Face(two.Last());
  const BRepAdaptor_Curve c(edge);
  if (c.GetType() != GeomAbs_Line ||
      BRepAdaptor_Surface(a).GetType() != GeomAbs_Plane ||
      BRepAdaptor_Surface(b).GetType() != GeomAbs_Plane)
    return Kind::kOther;
  TopoDS_Vertex v[2];
  TopExp::Vertices(edge, v[0], v[1]);
  if (v[0].IsNull() || v[1].IsNull()) return Kind::kOther;
  const gp_Pnt p = BRep_Tool::Pnt(v[0]), q = BRep_Tool::Pnt(v[1]);
  out = Foot{edge, p, gp_Vec(p, q).Normalized(), OutOf(a, p), OutOf(b, p),
             p.Distance(q)};
  bool foot = false;
  for (int k = 0; k < 2; k++) {
    int rims = 0;
    TopTools_MapOfShape seen;  // an edge is listed once for each of its faces
    for (const TopoDS_Shape& s : cornerEdges.FindFromKey(v[k])) {
      if (s.IsSame(edge) || !picked.Contains(s) || !seen.Add(s)) continue;
      const TopoDS_Edge e = TopoDS::Edge(s);
      const TopTools_ListOfShape& fs = edgeFaces.FindFromKey(e);
      const int turn = TurnOf(e, edgeFaces);
      if (fs.Extent() != 2 || turn == 0) return Kind::kOther;
      // Carrying on in the same line as an outside edge, where the floor stops:
      // both rounds end square there.
      const BRepAdaptor_Curve on(e);
      if (on.GetType() == GeomAbs_Line &&
          on.Line().Direction().IsParallel(gp_Dir(out.along), 1e-6))
        continue;
      if (turn < 0) {
        // Round into the next inside corner.  The ball has to be through it
        // half way along.
        const double cosine = WayFrom(edge, v[k]).Dot(WayFrom(e, v[k]));
        if (cosine > 0.9 || r * std::sqrt((1 + cosine) / (1 - cosine)) >
                                out.length / 2 * (1 + 1e-6))
          return Kind::kOther;
        continue;
      }
      const bool onA = fs.First().IsSame(a) || fs.Last().IsSame(a);
      const bool onB = fs.First().IsSame(b) || fs.Last().IsSame(b);
      if (onA == onB) return Kind::kOther;
      const TopoDS_Face top = Beyond(fs, onA ? a : b);
      if (top.IsNull() ||
          std::abs(OutOf(top, k ? q : p).Dot(out.along) - (k ? 1 : -1)) > 1e-6)
        return Kind::kOther;
      rims++;
      // Where the rim goes on round the corner as well, OCC runs along it.
      bool goesOn = false, taken = false;
      const TopoDS_Face& side = onA ? b : a;
      for (const TopoDS_Shape& o : cornerEdges.FindFromKey(v[k])) {
        if (o.IsSame(edge) || o.IsSame(e)) continue;
        bool tops = false, sides = false;
        for (const TopoDS_Shape& f : edgeFaces.FindFromKey(o)) {
          tops = tops || f.IsSame(top);
          sides = sides || f.IsSame(side);
        }
        if (!tops || !sides) continue;
        goesOn = goesOn || TurnOf(TopoDS::Edge(o), edgeFaces) > 0;
        taken = taken || picked.Contains(o);
      }
      if (goesOn && taken) continue;
      if (goesOn && BRepAdaptor_Surface(top).GetType() != GeomAbs_Plane)
        return Kind::kOther;
      out.rim[k] = e;
      out.floor[k] = onA ? out.nb : out.na;
      out.over[k] = goesOn;
      foot = true;
    }
    if (rims > 1) return Kind::kOther;
  }
  return foot ? Kind::kFoot : Kind::kPlain;
}

// How much of the corner goes with one of its ends: half, or as much as a
// round needs where nothing is made at the other.
double ShareOf(const Foot& f, int k, double r) {
  if (!f.rim[1 - k].IsNull()) return f.length / 2;
  return std::max(f.length / 2, std::min(1.2 * r, f.length - 0.1 * r));
}

// The space round the corner from one of its ends that far.
TopoDS_Shape HalfOf(const Foot& f, int k, double r) {
  const gp_Ax2 end(f.at.Translated(f.along * (k ? f.length : 0)),
                   gp_Dir(f.along * (k ? -1 : 1)));
  return BRepPrimAPI_MakeCylinder(end, 8 * r, ShareOf(f, k, r)).Shape();
}

// The half of the corner's round by an end where it is flush with the rim's
// side: Fusion rounds the rim first, and the ball then rolls over that and out
// through the side.  Built from its own torus: MakeFillet takes this corner or
// refuses it, or makes it 1% short, by which copy of the body it is given.
TopoDS_Shape RolledOver(const Foot& f, int k, double r) {
  const gp_Vec& up = f.floor[k];
  const gp_Vec& top = up.IsEqual(f.nb, 1e-9, 1e-9) ? f.na : f.nb;
  const double straight = ShareOf(f, k, r) - r;
  if (!f.RollsOver(k) || straight < -1e-6 * r) return {};
  const gp_Vec in = f.along * (k ? -1 : 1);
  // On the middle of the rim's round.
  const gp_Pnt axis = f.at.Translated(f.along * (k ? f.length : 0) + in * r -
                                      top * r);
  const double h = r * std::sqrt(0.5);
  const gp_Pnt foot = axis.Translated(top * r), high = axis.Translated(top * (2 * r)),
               out = axis.Translated(top * r + up * r),
               mid = high.Translated(up * (r - h) - top * h);
  BRepBuilderAPI_MakeWire section(
      BRepBuilderAPI_MakeEdge(foot, high).Edge(),
      BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(high, mid, out).Value()).Edge(),
      BRepBuilderAPI_MakeEdge(out, foot).Edge());
  if (!section.IsDone()) return {};
  const TopoDS_Face face = BRepBuilderAPI_MakeFace(section.Wire(), true).Face();
  const TopoDS_Shape over =
      BRepAlgoAPI_Common(
          BRepPrimAPI_MakeRevol(
              face, gp_Ax1(axis, gp_Dir(top.Crossed(in.Reversed()))), M_PI / 2)
              .Shape(),
          HalfOf(f, k, r), CancelRange())
          .Shape();
  if (straight < 1e-6 * r) return over;
  return BRepAlgoAPI_Fuse(over, BRepPrimAPI_MakePrism(face, in * straight).Shape(),
                          CancelRange())
      .Shape();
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
    if (f.over[k]) {
      const TopoDS_Shape half = RolledOver(f, k, r);
      if (half.IsNull()) return {};
      const TopoDS_Shape rest =
          BRepAlgoAPI_Cut(piece, HalfOf(f, k, r), CancelRange()).Shape();
      piece = BRepAlgoAPI_Fuse(rest, half, CancelRange()).Shape();
      continue;
    }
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

// The same for a run of inside corners, its rims stopping at some of them.
TopoDS_Shape RunPiece(const TopoDS_Shape& body, const FootRun& run, double r) {
  if (run.feet.size() == 1) return FootPiece(body, run.feet[0], r);
  const TopoDS_Shape filled = RoundPlain(body, run.edges, r);
  if (filled.IsNull()) return {};
  TopoDS_Shape piece = BRepAlgoAPI_Cut(filled, body, CancelRange()).Shape();
  for (const Foot& f : run.feet) {
    if (f.rim[0].IsNull() && f.rim[1].IsNull()) continue;
    const TopoDS_Shape own = FootPiece(body, f, r);
    if (own.IsNull()) return {};
    const gp_Vec out = (f.na + f.nb) * (r / (1 + f.na.Dot(f.nb)));
    for (int k = 0; k < 2; k++) {
      if (f.rim[k].IsNull()) continue;
      // Up to the end the round is this corner's alone.
      const double share = ShareOf(f, k, r);
      const gp_Pnt at = f.at.Translated(f.along * (k ? f.length - share : 0));
      BRepBuilderAPI_MakePolygon round(
          at, at.Translated(out - f.na * r), at.Translated(out),
          at.Translated(out - f.nb * r), true);
      const TopoDS_Shape half =
          BRepPrimAPI_MakePrism(
              BRepBuilderAPI_MakeFace(round.Wire(), true).Face(),
              f.along * share)
              .Shape();
      const TopoDS_Shape rest =
          BRepAlgoAPI_Cut(piece, half, CancelRange()).Shape();
      const TopoDS_Shape ours =
          BRepAlgoAPI_Common(own, HalfOf(f, k, r), CancelRange()).Shape();
      if (rest.IsNull() || ours.IsNull()) return {};
      piece = BRepAlgoAPI_Fuse(rest, ours, CancelRange()).Shape();
    }
  }
  return piece;
}

}  // namespace

std::vector<FootRun> FeetOf(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& picks, double r,
                            std::vector<TopoDS_Edge>& others) {
  Shared edgeFaces, cornerEdges;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedMapOfShape all;
  std::vector<SelectedEdge> inside;
  for (const auto& e : picks) {
    all.Add(e);
    if (edgeFaces.Contains(e) && TurnOf(e, edgeFaces) < 0)
      inside.push_back({e, TopoDS_Face()});
  }
  if (inside.empty()) return {};
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_EDGE, cornerEdges);
  std::vector<FootRun> runs;
  for (const auto& chain : ChainsOf(inside)) {
    FootRun run;
    bool foot = false, other = false;
    for (const auto& se : chain) {
      Foot f;
      const Kind kind = KindOf(se.edge, edgeFaces, cornerEdges, all, r, f);
      foot = foot || kind == Kind::kFoot;
      other = other || kind == Kind::kOther;
      run.edges.push_back(se.edge);
      run.feet.push_back(f);
    }
    if (foot && !other)
      runs.push_back(run);
    else
      others.insert(others.end(), run.edges.begin(), run.edges.end());
  }
  return runs;
}

bool HasFlushFoot(const TopoDS_Shape& body,
                  const std::vector<SelectedEdge>& picked, double r) {
  if (picked.size() > 100) return false;
  std::vector<TopoDS_Edge> picks, others;
  for (const auto& se : picked) picks.push_back(se.edge);
  for (const FootRun& run : FeetOf(body, picks, r, others))
    for (const Foot& f : run.feet)
      if (f.RollsOver(0) || f.RollsOver(1)) return true;
  return false;
}

// `rounded`, made with every foot's corner sharp, with those corners added:
// their rims rounded at the ends named in `at`, and left sharp at the others.
TopoDS_Shape WithFeet(const TopoDS_Shape& rounded, const TopoDS_Shape& sharp,
                      const TopoDS_Shape& base, const std::vector<Foot>& at,
                      const std::vector<FootRun>& runs, double r) {
  TopTools_ListOfShape pieces, onto;
  double most = 0;
  for (FootRun run : runs) {
    for (Foot& foot : run.feet)
      for (int k = 0; k < 2; k++) {
        bool here = false;
        for (const auto& a : at)
          here = here || (a.edge.IsSame(foot.edge) && !a.rim[k].IsNull());
        if (!here) foot.rim[k].Nullify();
      }
    const TopoDS_Shape piece = RunPiece(sharp, run, r);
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
  if (!(added > 0) || added > most * (1 + 1e-5) ||
      VolumeLost(base, whole, 1e-6) < 0)
    return {};
  try {
    return RequireMergedBevel(whole, "fillet", sharp);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(whole, "fillet", sharp, true);
  }
}

}  // namespace occ
