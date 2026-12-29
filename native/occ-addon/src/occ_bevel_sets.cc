// One fillet with several radii, each made on the body as it was, sharp, and
// all of them taken off.  Where two rounds cross and the corner's third edge
// stays sharp that is Fusion's body to four decimals.  It is NOT where the
// third edge is rounded too: some of those are one round made on the result of
// the other, and a corner of three different radii is neither.  So the import
// builds both ways and keeps the nearer (src/three/fusionImport/README.md).
#include "occ_core.h"
#include <BRepBuilderAPI_Copy.hxx>

namespace occ {

TopoDS_Shape BevelsTogether(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Shape>& each,
                            const char* what) {
  const double whole = std::abs(AdaptiveVolume(body, 1e-6));
  auto list = [](const TopoDS_Shape& s) {
    TopTools_ListOfShape l;
    // On copies: a boolean widens the tolerances of what it is given.
    const TopoDS_Shape own = BRepBuilderAPI_Copy(s).Shape();
    for (TopExp_Explorer e(own, TopAbs_SOLID); e.More(); e.Next())
      l.Append(e.Current());
    return l;
  };
  auto solids = [&](const TopoDS_Shape& s) { return !list(s).IsEmpty(); };

  TopoDS_Shape result;
  std::vector<TopoDS_Shape> fills;
  double most = 0, sum = 0, filled = 0;
  for (const TopoDS_Shape& s : each) {
    const TopoDS_Shape fill =
        BalancedBoolean(BooleanKind::Cut, list(s), list(body), 1e-7);
    const double more = !fill.IsNull() && solids(fill)
                            ? std::abs(AdaptiveVolume(fill, 1e-6))
                            : 0;
    const double less = more + VolumeLost(body, s, 1e-6);
    const bool adds = more > 1e-9 * whole, takes = less > 1e-7 * whole;
    // Which of a cut and a fill goes first where one bevel does both isn't
    // known.
    if (adds && takes) throw InvalidBevel("one radius both cuts and fills");
    if (adds) {
      fills.push_back(fill);
      filled += more;
      continue;
    }
    most = std::max(most, less);
    sum += less;
    result = result.IsNull() ? s
                             : BalancedBoolean(BooleanKind::Common,
                                               list(result), list(s), 1e-7);
    if (result.IsNull() || !solids(result))
      throw InvalidBevel("the radii don't go together");
  }
  if (result.IsNull()) result = body;
  // They overlap where they meet, so together they take less than the sum and
  // no less than the largest.
  const double off = VolumeLost(body, result, 1e-6), slack = 1e-6 * whole;
  if (off < most - slack || off > sum + slack)
    throw InvalidBevel("the radii don't go together");
  for (const TopoDS_Shape& fill : fills) {
    result = BalancedBoolean(BooleanKind::Union, list(result), list(fill), 1e-7);
    if (result.IsNull()) throw InvalidBevel("the radii don't go together");
  }
  if (!fills.empty()) {
    const double got = -VolumeLost(body, result, 1e-6);
    if (got > filled - off + slack || got < -off)
      throw InvalidBevel("the radii don't go together");
  }
  try {
    return RequireValidBevel(UnifyWithinATurn(result).shape, what, body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(result, what, body, true);
  }
}

}  // namespace occ
