// One fillet with several radii, each made on the body as it was, sharp, and
// all of them taken off.  Where two rounds cross and the corner's third edge
// stays sharp that is Fusion's body to four decimals.  It is NOT where the
// third edge is rounded too: some of those are one round made on the result of
// the other, and a corner of three different radii is neither.  So the import
// builds both ways and keeps the nearer (src/three/fusionImport/README.md).
#include "occ_core.h"
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepTools.hxx>
#include <Bnd_Box.hxx>

namespace occ {

namespace {

// Points inside a face, and the way out of the solid at each.
std::vector<std::pair<gp_Pnt, gp_Vec>> PointsIn(const TopoDS_Face& f) {
  std::vector<std::pair<gp_Pnt, gp_Vec>> points;
  double u0, u1, v0, v1;
  BRepTools::UVBounds(f, u0, u1, v0, v1);
  const Handle(Geom_Surface) on = BRep_Tool::Surface(f);
  for (const double a : {0.1, 0.5, 0.9})
    for (const double b : {0.1, 0.5, 0.9}) {
      const double u = u0 * (1 - a) + u1 * a, v = v0 * (1 - b) + v1 * b;
      if (BRepClass_FaceClassifier(f, gp_Pnt2d(u, v), 1e-7).State() !=
          TopAbs_IN)
        continue;
      gp_Pnt p;
      gp_Vec du, dv;
      on->D1(u, v, p, du, dv);
      gp_Vec n = du.Crossed(dv);
      if (n.Magnitude() < 1e-14) continue;
      n.Normalize();
      if (f.Orientation() == TopAbs_REVERSED) n.Reverse();
      points.push_back({p, n});
    }
  return points;
}

// What a bevel changed: a box round the faces `s` has and `body` hasn't.  Not
// round the new corners: an arc's round reaches far past its two ends.
struct Change {
  Bnd_Box box;
  bool adds = false;  // some of `s` is where `body` has nothing
};

Change Changed(const TopoDS_Shape& body, const TopoDS_Shape& s) {
  Change change;
  std::vector<gp_Pnt> before;
  TopTools_IndexedMapOfShape corners;
  TopExp::MapShapes(body, TopAbs_VERTEX, corners);
  for (int i = 1; i <= corners.Extent(); i++)
    before.push_back(BRep_Tool::Pnt(TopoDS::Vertex(corners(i))));
  auto isNew = [&](const TopoDS_Shape& v) {
    const gp_Pnt p = BRep_Tool::Pnt(TopoDS::Vertex(v));
    return std::none_of(before.begin(), before.end(), [&](const gp_Pnt& q) {
      return p.SquareDistance(q) < 1e-14;
    });
  };
  BRepClass3d_SolidClassifier in(body);
  for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next()) {
    const TopoDS_Face f = TopoDS::Face(ex.Current());
    bool touched = false;
    for (TopExp_Explorer v(f, TopAbs_VERTEX); v.More() && !touched; v.Next())
      touched = isNew(v.Current());
    if (!touched) continue;
    bool made = false;
    for (const auto& [p, n] : PointsIn(f)) {
      in.Perform(p, 1e-6);
      if (in.State() == TopAbs_ON) continue;
      made = true;
      if (in.State() == TopAbs_OUT) change.adds = true;
    }
    if (made) BRepBndLib::Add(f, change.box);
  }
  return change;
}

// What `s` takes off `body`, worked out in a box round where they differ:
// OCC gives a cut of two bodies that are nearly the same back as the first
// one whole, and what they share as nothing at all.
TopoDS_Shape TakenInBox(const TopoDS_Shape& body, const TopoDS_Shape& s,
                        Bnd_Box box) {
  if (box.IsVoid()) return {};
  // An odd width, so the box's sides miss the body's own faces.
  box.Enlarge(0.0137 + 0.0173 * std::sqrt(box.SquareExtent()));
  const TopoDS_Shape round =
      BRepPrimAPI_MakeBox(box.CornerMin(), box.CornerMax()).Shape();
  const TopoDS_Shape a =
      BRepAlgoAPI_Common(BRepBuilderAPI_Copy(body).Shape(), round, CancelRange())
          .Shape();
  const TopoDS_Shape b =
      BRepAlgoAPI_Common(BRepBuilderAPI_Copy(s).Shape(), round, CancelRange())
          .Shape();
  if (a.IsNull() || b.IsNull()) return {};
  return BRepAlgoAPI_Cut(a, b, CancelRange()).Shape();
}

// What one radius took off the body and what it added.
struct Pieces {
  TopoDS_Shape take, fill;
  double less = 0, more = 0;
};

double Amount(const TopoDS_Shape& s) {
  return s.IsNull() ? 0 : std::abs(AdaptiveVolume(s, 1e-6));
}

Pieces PiecesOf(const TopoDS_Shape& body, const TopoDS_Shape& s,
                double whole) {
  const Bnd_Box box = Changed(body, s).box;
  Pieces p;
  p.take = TakenInBox(body, s, box);
  p.fill = TakenInBox(s, body, box);
  p.less = Amount(p.take);
  p.more = Amount(p.fill);
  const double off = VolumeLost(body, s, 1e-6);
  if (std::abs(p.less - p.more - off) >
      1e-3 * std::max(p.less, p.more) + 1e-8 * whole)
    throw InvalidBevel("the radii don't go together");
  return p;
}

// Radii of which one or more both cut and fill: every cut first, then every
// fill.  Which goes first is only known where no radius's cut touches
// another's fill.
TopoDS_Shape MixedTogether(const TopoDS_Shape& body,
                           const std::vector<TopoDS_Shape>& each,
                           double whole) {
  std::vector<Pieces> all;
  for (const TopoDS_Shape& s : each) all.push_back(PiecesOf(body, s, whole));
  auto solids = [](const TopoDS_Shape& s) {
    TopTools_ListOfShape l;
    if (s.IsNull()) return l;
    const TopoDS_Shape own = BRepBuilderAPI_Copy(s).Shape();
    for (TopExp_Explorer e(own, TopAbs_SOLID); e.More(); e.Next())
      l.Append(e.Current());
    return l;
  };
  TopTools_ListOfShape takes, fills;
  for (size_t i = 0; i < all.size(); i++) {
    for (size_t j = 0; j < all.size(); j++) {
      if (i == j || all[i].take.IsNull() || all[j].fill.IsNull()) continue;
      for (const TopoDS_Shape& a : solids(all[i].take))
        for (const TopoDS_Shape& b : solids(all[j].fill)) {
          BRepExtrema_DistShapeShape gap(a, b);
          if (!gap.IsDone() || gap.Value() < 1e-5)
            throw InvalidBevel("the radii don't go together");
        }
    }
    for (const TopoDS_Shape& a : solids(all[i].take)) takes.Append(a);
    for (const TopoDS_Shape& b : solids(all[i].fill)) fills.Append(b);
  }
  TopoDS_Shape result = BRepBuilderAPI_Copy(body).Shape();
  if (!takes.IsEmpty())
    result = BalancedBoolean(BooleanKind::Cut, solids(result), takes, 1e-7);
  if (!result.IsNull() && !fills.IsEmpty())
    result = BalancedBoolean(BooleanKind::Union, solids(result), fills, 1e-7);
  if (result.IsNull()) throw InvalidBevel("the radii don't go together");
  return result;
}

}  // namespace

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
  struct Taking {
    TopoDS_Shape shape;
    double less;
    Bnd_Box box;
  };
  std::vector<TopoDS_Shape> fills;
  std::vector<Taking> taking;
  double most = 0, sum = 0, filled = 0;
  bool alike = false, mixed = false;
  for (const TopoDS_Shape& s : each) {
    const TopoDS_Shape fill =
        BalancedBoolean(BooleanKind::Cut, list(s), list(body), 1e-7);
    double more = !fill.IsNull() && solids(fill)
                      ? std::abs(AdaptiveVolume(fill, 1e-6))
                      : 0;
    if (more > 0.99 * std::abs(AdaptiveVolume(s, 1e-6))) {
      if (Changed(body, s).adds) {
        mixed = true;
        break;
      }
      alike = true;
      more = 0;
    }
    const double less = more + VolumeLost(body, s, 1e-6);
    const bool adds = more > 1e-9 * whole, takes = less > 1e-7 * whole;
    // Which of a cut and a fill goes first where one bevel does both isn't
    // known.
    if (adds && takes) {
      mixed = true;
      break;
    }
    if (adds) {
      fills.push_back(fill);
      filled += more;
      continue;
    }
    most = std::max(most, less);
    sum += less;
    taking.push_back({s, less, {}});
  }
  if (mixed) {
    const TopoDS_Shape one = MixedTogether(body, each, whole);
    try {
      return RequireMergedBevel(one, what, body);
    } catch (const InvalidBevel&) {
      return RequireValidBevel(one, what, body, true);
    }
  }
  if (alike) {
    // The one that changes the most first, and the others taken off it, their
    // boxes having the less in them.
    for (Taking& t : taking) t.box = Changed(body, t.shape).box;
    std::sort(taking.begin(), taking.end(),
              [](const Taking& a, const Taking& b) {
                return !a.box.IsVoid() &&
                       (b.box.IsVoid() ||
                        a.box.SquareExtent() > b.box.SquareExtent());
              });
  }
  for (const Taking& t : taking) {
    if (result.IsNull()) {
      result = t.shape;
    } else if (alike) {
      const TopoDS_Shape piece = TakenInBox(body, t.shape, t.box);
      auto left = [&] {
        const TopoDS_Shape in =
            BRepAlgoAPI_Common(BRepBuilderAPI_Copy(result).Shape(),
                               BRepBuilderAPI_Copy(piece).Shape(),
                               CancelRange())
                .Shape();
        return in.IsNull() ? 0 : std::abs(AdaptiveVolume(in, 1e-6));
      };
      // All of what this radius takes has to be in the piece, and none of it
      // in the body afterwards.
      if (piece.IsNull() || !solids(piece) ||
          std::abs(std::abs(AdaptiveVolume(piece, 1e-6)) - t.less) >
              0.01 * t.less)
        throw InvalidBevel("the radii don't go together");
      result =
          BalancedBoolean(BooleanKind::Cut, list(result), list(piece), 1e-7);
      if (!result.IsNull() && left() > 0.01 * t.less)
        throw InvalidBevel("the radii don't go together");
    } else {
      result = BalancedBoolean(BooleanKind::Common, list(result),
                               list(t.shape), 1e-7);
    }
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
    return RequireMergedBevel(result, what, body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(result, what, body, true);
  }
}

}  // namespace occ
