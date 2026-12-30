// Runs of picks one after another, each on a block of the body cut out round
// it, rounded there and put back.  OCC can break a face that several rounds end
// on, all at once or in turn, where each of them is sound by itself; put back
// like this, the body and the block share only the block's flat sides.
#include "occ_bevel_strip.h"
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepExtrema_DistShapeShape.hxx>

namespace occ {
namespace {

TopTools_ListOfShape SolidsOf(const TopoDS_Shape& s) {
  TopTools_ListOfShape out;
  for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next())
    out.Append(BRepBuilderAPI_Copy(ex.Current()).Shape());
  return out;
}

std::vector<TopoDS_Edge> EdgesOf(const std::vector<SelectedEdge>& chain) {
  std::vector<TopoDS_Edge> out;
  for (const auto& se : chain) out.push_back(se.edge);
  return out;
}

// Rounds nearer than this each take some of what the other needs, and which
// comes first decides what is left.
bool Near(const std::vector<TopoDS_Edge>& a, const std::vector<TopoDS_Edge>& b,
          double r) {
  for (const TopoDS_Edge& e : a) {
    Bnd_Box room;
    BRepBndLib::Add(e, room);
    room.Enlarge(2.5 * r);
    for (const TopoDS_Edge& f : b) {
      Bnd_Box other;
      BRepBndLib::Add(f, other);
      if (room.IsOut(other)) continue;
      BRepExtrema_DistShapeShape gap(e, f);
      if (!gap.IsDone() || gap.Value() < 2.5 * r) return true;
    }
  }
  return false;
}

// One run rounded on its block; null when it can't be, or doesn't go back.
TopoDS_Shape InBlock(const TopoDS_Shape& body,
                     const std::vector<TopoDS_Edge>& run, double r,
                     const BevelWay& hard) {
  Bnd_Box around;
  double reach = r;
  for (const Left& l : StillSharp(body, run)) {
    BRepBndLib::AddOptimal(l.edge, around, false, false);
    reach = std::max(reach, r * std::tan(std::abs(l.turn) / 2));
  }
  if (around.IsVoid() || reach > 10 * r) return {};
  around.SetGap(0);
  // Odd widths, so the block's sides miss the body's own faces.
  around.Enlarge(3.137 * r + 1.31 * (reach - r));
  const TopoDS_Shape block =
      BRepPrimAPI_MakeBox(around.CornerMin(), around.CornerMax()).Shape();
  TopTools_ListOfShape tool;
  tool.Append(block);
  const TopoDS_Shape was =
      BalancedBoolean(BooleanKind::Common, SolidsOf(body), tool, 0);
  const TopoDS_Shape far =
      BalancedBoolean(BooleanKind::Cut, SolidsOf(body), tool, 0);
  if (was.IsNull() || far.IsNull()) return {};
  std::vector<TopoDS_Edge> edges;
  std::vector<SelectedEdge> picks;
  for (const Left& l : StillSharp(was, run)) {
    edges.push_back(l.edge);
    picks.push_back({l.edge, TopoDS_Face()});
  }
  if (edges.empty()) return {};
  TopoDS_Shape now = RoundPlain(was, edges, r);
  if (now.IsNull()) now = hard(was, picks);
  if (now.IsNull()) now = RoundOtherwise(was, edges, r);
  if (now.IsNull()) return {};
  const TopTools_ListOfShape rest = SolidsOf(far);
  const TopoDS_Shape made =
      rest.IsEmpty()
          ? now
          : BalancedBoolean(BooleanKind::Union, rest, SolidsOf(now), 1e-7);
  if (made.IsNull()) return {};
  const double lost = VolumeLost(was, now, 1e-7);
  const double got = LostWithin(around, body, made, std::abs(lost));
  if (!(std::abs(got - lost) <=
        1e-3 * std::abs(lost) + 1e-9 + Loosest(body) * r * r))
    return {};
  try {
    return RequireMergedBevel(made, "fillet", body, true);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(made, "fillet", body, true);
  }
}

}  // namespace

TopoDS_Shape FilletInBlocks(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked, double r,
                            const BevelWay& hard) {
  const auto chains = ChainsOf(picked);
  if (chains.size() < 2) return {};
  std::vector<std::vector<TopoDS_Edge>> runs;
  for (const auto& chain : chains) runs.push_back(EdgesOf(chain));
  for (size_t i = 0; i < runs.size(); i++)
    for (size_t j = 0; j < i; j++)
      if (Near(runs[i], runs[j], r)) return {};
  TopoDS_Shape cur = body;
  for (const auto& run : runs) {
    if (CancelRequested()) return {};
    cur = InBlock(cur, run, r, hard);
    if (cur.IsNull()) return {};
  }
  return cur;
}

}  // namespace occ
