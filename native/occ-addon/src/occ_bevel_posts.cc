// Rounds along the edge of a flat wall that something stands on: a rib, a post,
// or the next wall coming out at an inside corner.  Fusion's round goes on as if
// the wall were clear, and what stands on it is left standing, its sides run on
// down through the round.  Where such a side cuts the wall down to nothing
// beside the edge, MakeFillet has no wall to roll on and refuses.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeVertex.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepGProp.hxx>
#include <BRep_Builder.hxx>
#include <Bnd_Box.hxx>
#include <GProp_GProps.hxx>
#include <gp_Ax3.hxx>

namespace occ {
namespace {

using EdgeFaces = TopTools_IndexedDataMapOfShapeListOfShape;

// A patch of a flat face: its corner, and its two sides from there.
struct Patch {
  gp_Pnt at;
  gp_Vec x, y;
  gp_Dir up;
};

// The sides of what stands on a patch, less those of the slab it was taken out
// of: the normals of the flat ones and the axes of the round ones.
struct Sides {
  std::vector<gp_Dir> flat, round;
  bool other = false;  // some are neither
};

Sides SidesOf(const TopoDS_Shape& standing, const Patch& on) {
  Sides sides;
  for (TopExp_Explorer f(standing, TopAbs_FACE); f.More(); f.Next()) {
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() == GeomAbs_Cylinder) {
      sides.round.push_back(s.Cylinder().Axis().Direction());
      continue;
    }
    if (s.GetType() != GeomAbs_Plane) {
      sides.other = true;
      continue;
    }
    const gp_Dir n = s.Plane().Axis().Direction();
    if (n.IsParallel(on.up, 1e-7)) continue;
    bool cut = false;
    for (const gp_Vec& side : {on.x, on.y}) {
      const double t = gp_Vec(on.at, s.Plane().Location()).Dot(gp_Dir(side));
      cut = cut || (n.IsParallel(gp_Dir(side), 1e-9) &&
                    (std::abs(t) < 1e-9 ||
                     std::abs(t - side.Magnitude()) < 1e-9));
    }
    if (!cut) sides.flat.push_back(n);
  }
  return sides;
}

bool RunAlong(const Sides& sides, const gp_Dir& way) {
  for (const gp_Dir& n : sides.flat)
    if (std::abs(n.Dot(way)) > 1e-7) return false;
  for (const gp_Dir& a : sides.round)
    if (!a.IsParallel(way, 1e-7)) return false;
  return true;
}

// The way what stands on a patch rises from it: along all its flat sides and
// round ones.  False when there is no one such way.
bool RisesAlong(const Sides& sides, const Patch& on, gp_Dir& way) {
  if (sides.other) return false;
  way = on.up;
  if (!sides.round.empty()) {
    way = sides.round[0];
  } else {
    double most = 1e-6;
    for (size_t a = 0; a < sides.flat.size(); a++)
      for (size_t b = 0; b < a; b++) {
        const gp_Vec across =
            gp_Vec(sides.flat[a]).Crossed(gp_Vec(sides.flat[b]));
        if (across.Magnitude() > most) most = across.Magnitude(), way = across;
      }
    if (most == 1e-6 && !sides.flat.empty())
      way = gp_Vec(on.up) - gp_Vec(sides.flat[0]) * on.up.Dot(sides.flat[0]);
  }
  if (way.Dot(on.up) < 0) way.Reverse();
  return RunAlong(sides, way) && way.Dot(on.up) > 0.5;
}

// What of `body` is over a patch, up to `high`, in a slab leaning `way`.
TopoDS_Shape Over(const TopoDS_Shape& body, const Patch& on, double r,
                  double high, const gp_Dir& way) {
  const gp_Vec rise = gp_Vec(way) * (1 / way.Dot(on.up));
  // Leaning, what is over the patch's edge is beside it further down.
  const gp_Vec dx(on.x.Normalized()), dy(on.y.Normalized());
  const double mx = r * std::abs(rise.Dot(dx)), my = r * std::abs(rise.Dot(dy));
  const gp_Pnt a = on.at.Translated(dx * -mx - dy * my);
  const gp_Vec x = on.x + dx * (2 * mx), y = on.y + dy * (2 * my);
  BRepBuilderAPI_MakePolygon foot(a, a.Translated(x), a.Translated(x + y),
                                  a.Translated(y), true);
  const TopoDS_Shape slab =
      BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(foot.Wire(), true).Face(),
                            rise * high)
          .Shape();
  return BRepAlgoAPI_Common(body, slab, CancelRange()).Shape();
}

// The faces a shape stands on a patch with.
std::vector<TopoDS_Face> FeetOf(const TopoDS_Shape& standing, const Patch& on) {
  std::vector<TopoDS_Face> feet;
  for (TopExp_Explorer f(standing, TopAbs_FACE); f.More(); f.Next()) {
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() == GeomAbs_Plane &&
        s.Plane().Axis().Direction().IsParallel(on.up, 1e-9) &&
        std::abs(gp_Vec(on.at, s.Plane().Location()).Dot(gp_Vec(on.up))) < 1e-9)
      feet.push_back(TopoDS::Face(f.Current()));
  }
  return feet;
}

// The foot of what stands on a patch, extruded `deep` down through it the way
// it rises.
TopoDS_Shape CarriedDown(const TopoDS_Shape& standing, const Patch& on,
                         const gp_Dir& way, double deep) {
  TopoDS_Shape down;
  for (const TopoDS_Face& f : FeetOf(standing, on)) {
    const TopoDS_Shape foot =
        BRepPrimAPI_MakePrism(f, gp_Vec(way) * (-deep / way.Dot(on.up)))
            .Shape();
    down = down.IsNull()
               ? foot
               : BRepAlgoAPI_Fuse(down, foot, CancelRange()).Shape();
  }
  return down;
}

// The flat wall all the picks are on, with something standing on it within the
// round's reach of one of them; null when there is none.
TopoDS_Face WallOf(const std::vector<SelectedEdge>& picked,
                   const EdgeFaces& edgeFaces, double r) {
  for (const TopoDS_Shape& f : edgeFaces.FindFromKey(picked[0].edge)) {
    const TopoDS_Face wall = TopoDS::Face(f);
    if (BRepAdaptor_Surface(wall).GetType() != GeomAbs_Plane) continue;
    bool all = true;
    for (const auto& se : picked) {
      const TopTools_ListOfShape& two = edgeFaces.FindFromKey(se.edge);
      all = all && two.Extent() == 2 &&
            (two.First().IsSame(wall) != two.Last().IsSame(wall)) &&
            TurnOf(se.edge, edgeFaces) > 0;
    }
    if (!all) continue;
    for (TopExp_Explorer e(wall, TopAbs_EDGE); e.More(); e.Next()) {
      const TopoDS_Edge edge = TopoDS::Edge(e.Current());
      if (TurnOf(edge, edgeFaces) >= 0) continue;
      for (const auto& se : picked) {
        BRepExtrema_DistShapeShape gap(edge, se.edge);
        if (gap.IsDone() && gap.Value() < r) return wall;
      }
    }
  }
  return {};
}

// Whether a flat wall goes as far down from a pick as the ball touches it.  One
// that something stands at the foot of all along, nearer than that, isn't
// covered by a post: Fusion's ball rests on that foot.
bool DeepEnough(const TopoDS_Face& wall, const TopoDS_Edge& pick,
                const EdgeFaces& edgeFaces, double r) {
  const TopTools_ListOfShape& two = edgeFaces.FindFromKey(pick);
  const TopoDS_Face other =
      TopoDS::Face(two.First().IsSame(wall) ? two.Last() : two.First());
  gp_Dir n, m;
  if (!NormalAlongEdge(wall, pick, 0.5, n) ||
      !NormalAlongEdge(other, pick, 0.5, m) || n.IsParallel(m, 1e-6))
    return false;
  const BRepAdaptor_Curve c(pick);
  const gp_Pnt mid = c.Value((c.FirstParameter() + c.LastParameter()) / 2);
  const gp_Dir down(gp_Vec(n) * n.Dot(m) - gp_Vec(m));
  const double reach = r * std::tan(n.Angle(m) / 2) * (1 - 1e-6);
  for (TopExp_Explorer e(wall, TopAbs_EDGE); e.More(); e.Next()) {
    const BRepAdaptor_Curve side(TopoDS::Edge(e.Current()));
    for (int k = 0; k <= 8; k++) {
      const gp_Pnt p = side.Value(
          side.FirstParameter() +
          (side.LastParameter() - side.FirstParameter()) * k / 8);
      // Of a bent pick, how far off it is; along a straight one's line.
      const double deep =
          c.GetType() == GeomAbs_Line
              ? gp_Vec(mid, p).Dot(gp_Vec(down))
              : BRepExtrema_DistShapeShape(
                    BRepBuilderAPI_MakeVertex(p).Vertex(), pick)
                    .Value();
      if (deep >= reach) return true;
    }
  }
  return false;
}

TopTools_ListOfShape OneOf(const TopoDS_Shape& s) {
  TopTools_ListOfShape l;
  l.Append(BRepBuilderAPI_Copy(s).Shape());
  return l;
}

// The side lengths of the box round a shape in a frame, and its near corner.
void Measure(const TopoDS_Shape& s, const gp_Ax3& frame, gp_Pnt* least,
             gp_Pnt* most) {
  gp_Trsf to;
  to.SetTransformation(frame);
  Bnd_Box box;
  BRepBndLib::AddOptimal(BRepBuilderAPI_Transform(s, to, true).Shape(), box,
                         false, false);
  box.SetGap(0);
  *least = box.CornerMin();
  *most = box.CornerMax();
}

// The body with nothing in front of a flat wall's plane, and what the picks on
// the wall's rim have become there.
struct ClearWall {
  TopoDS_Shape body;
  std::vector<SelectedEdge> rim;
};

bool Clear(const TopoDS_Shape& body, const TopoDS_Face& wall, const gp_Dir& up,
           const std::vector<SelectedEdge>& picked, ClearWall& out) {
  const gp_Ax3 frame(BRepAdaptor_Surface(wall).Plane().Location(), up);
  gp_Pnt a, b;
  Measure(body, frame, &a, &b);
  const double size = a.Distance(b);
  const gp_Pnt corner(a.X() - size, a.Y() - size, 0);
  gp_Trsf back;
  back.SetTransformation(frame, gp_Ax3());
  const TopoDS_Shape front = BRepBuilderAPI_Transform(
      BRepPrimAPI_MakeBox(corner, b.X() - a.X() + 2 * size,
                          b.Y() - a.Y() + 2 * size, size + b.Z())
          .Shape(),
      back, true);
  const TopoDS_Shape clear =
      BalancedBoolean(BooleanKind::Cut, OneOf(body), OneOf(front), 1e-7);
  if (clear.IsNull()) return false;
  out.body = UnifyWithinATurn(clear).shape;
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(out.body, TopAbs_EDGE, edges);
  for (const auto& se : picked) {
    const auto left = LeftOf(se.edge, edges);
    if (left.empty()) return false;
    for (const auto& e : left)
      if (std::none_of(out.rim.begin(), out.rim.end(), [&](const auto& had) {
            return had.edge.IsSame(e.edge);
          }))
        out.rim.push_back(e);
  }
  return true;
}

// The lumps of a strip that touch a pick.
TopTools_ListOfShape LumpsAt(const TopoDS_Shape& strip,
                             const std::vector<SelectedEdge>& picked) {
  TopTools_ListOfShape at;
  for (TopExp_Explorer ex(strip, TopAbs_SOLID); ex.More(); ex.Next())
    for (const auto& se : picked) {
      BRepExtrema_DistShapeShape gap(se.edge, ex.Current());
      if (!gap.IsDone() || gap.Value() > 1e-7) continue;
      at.Append(ex.Current());
      break;
    }
  return at;
}

// The body less those lumps of `strip` that touch a pick.  Past what stands on
// a wall the clear wall's rim goes on, and its round with it; that much of it
// isn't the picks'.
TopoDS_Shape Without(const TopoDS_Shape& body, const TopoDS_Shape& strip,
                     const std::vector<SelectedEdge>& picked, double r) {
  const TopTools_ListOfShape take = LumpsAt(strip, picked);
  double due = 0, length = 0;
  for (const TopoDS_Shape& lump : take)
    due += std::abs(AdaptiveVolume(lump, 1e-7));
  if (take.IsEmpty()) return {};
  for (const auto& se : picked) {
    GProp_GProps g;
    BRepGProp::LinearProperties(se.edge, g);
    length += g.Mass();
  }
  const TopoDS_Shape made =
      BalancedBoolean(BooleanKind::Cut, OneOf(body), take, 1e-7);
  if (made.IsNull() ||
      std::abs(VolumeLost(body, made, 1e-7) - due) >
          BevelSlack(body, AdaptiveVolume(body, 1e-3), due, 2 * r * length))
    return {};
  try {
    return RequireMergedBevel(made, "fillet", body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(made, "fillet", body);
  }
}

}  // namespace

TopoDS_Shape FilletWallsApart(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopTools_IndexedMapOfShape picks;
  for (const auto& se : picked) {
    if (!edgeFaces.Contains(se.edge) ||
        edgeFaces.FindFromKey(se.edge).Extent() != 2 ||
        TurnOf(se.edge, edgeFaces) <= 0)
      return {};
    picks.Add(se.edge);
  }
  // The one face they all go round, and the flat walls beyond them.
  struct Wall {
    TopoDS_Face face;
    gp_Dir up;
    std::vector<SelectedEdge> picked;
  };
  std::vector<Wall> walls;
  for (const TopoDS_Shape& top : edgeFaces.FindFromKey(picked[0].edge)) {
    walls.clear();
    bool all = true;
    for (const auto& se : picked) {
      const TopTools_ListOfShape& two = edgeFaces.FindFromKey(se.edge);
      const bool first = two.First().IsSame(top);
      if (first == two.Last().IsSame(top)) all = false;
      const TopoDS_Face wall = TopoDS::Face(first ? two.Last() : two.First());
      const BRepAdaptor_Surface s(wall);
      Wall w{wall, gp_Dir(), {se}};
      if (!all || s.GetType() != GeomAbs_Plane ||
          !NormalAlongEdge(wall, se.edge, 0.5, w.up)) {
        all = false;
        break;
      }
      auto same = std::find_if(walls.begin(), walls.end(), [&](const Wall& o) {
        return o.up.IsEqual(w.up, 1e-7) &&
               BRepAdaptor_Surface(o.face).Plane().Distance(
                   s.Plane().Location()) < 1e-7;
      });
      if (same == walls.end())
        walls.push_back(w);
      else
        same->picked.push_back(se);
    }
    if (all && walls.size() > 1) break;
    walls.clear();
  }
  if (walls.size() < 2 || walls.size() > 6) return {};
  // Only inside corners between them: there the body is all the walls' slabs
  // together, and so is the rounded one.
  EdgeFaces corners;
  for (const auto& se : picked)
    TopExp::MapShapesAndUniqueAncestors(se.edge, TopAbs_VERTEX, TopAbs_EDGE,
                                        corners);
  EdgeFaces around;
  TopExp::MapShapesAndUniqueAncestors(body, TopAbs_VERTEX, TopAbs_EDGE, around);
  std::vector<size_t> joined(walls.size());
  for (size_t w = 0; w < walls.size(); w++) joined[w] = w;
  auto wallOf = [&](const TopoDS_Shape& e) {
    for (size_t w = 0; w < walls.size(); w++)
      for (const auto& se : walls[w].picked)
        if (se.edge.IsSame(e)) return w;
    return walls.size();
  };
  for (int c = 1; c <= corners.Extent(); c++) {
    if (corners(c).Extent() < 2) continue;
    if (corners(c).Extent() > 2) return {};
    const size_t from = joined[wallOf(corners(c).First())],
                 to = joined[wallOf(corners(c).Last())];
    for (size_t& w : joined)
      if (w == from) w = to;
    int inside = 0;
    for (const TopoDS_Shape& e : around.FindFromKey(corners.FindKey(c)))
      if (!picks.Contains(e)) {
        const int turn = TurnOf(TopoDS::Edge(e), edgeFaces);
        if (turn > 0) return {};
        inside += turn < 0;
      }
    if (inside != 1) return {};
  }
  // The top and bottom of a rim face away from each other and meet nowhere.
  for (const size_t w : joined)
    if (w != joined[0]) return {};

  // A rib standing in front of them all is in no wall's slab, and would go with
  // what the rounds take.
  std::vector<ClearWall> slabs(walls.size());
  TopoDS_Shape beyond = body;
  for (size_t w = 0; w < walls.size(); w++) {
    if (!Clear(body, walls[w].face, walls[w].up, walls[w].picked, slabs[w]))
      return {};
    if (!beyond.IsNull())
      beyond = BalancedBoolean(BooleanKind::Cut, OneOf(beyond),
                               OneOf(slabs[w].body), 1e-7);
  }
  if (!beyond.IsNull() && AdaptiveVolume(beyond, 1e-6) > 1e-6 * r * r * r)
    return {};
  // One slab at a time: taken off together, two that meet on a spline face
  // failed (BOPAlgo_AlertBuilderFailed).
  TopoDS_Shape strip = body;
  for (const ClearWall& clear : slabs) {
    const TopoDS_Shape made = fillet(clear.body, clear.rim);
    if (made.IsNull()) return {};
    strip = BalancedBoolean(BooleanKind::Cut, OneOf(strip), OneOf(made), 1e-7);
    if (strip.IsNull()) return {};
  }
  return Without(body, strip, picked, r);
}

TopoDS_Shape FilletPastPosts(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const BevelWay& fillet) {
  EdgeFaces edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& se : picked)
    if (!edgeFaces.Contains(se.edge)) return {};
  const TopoDS_Face wall = WallOf(picked, edgeFaces, r);
  if (wall.IsNull()) return {};
  for (const auto& se : picked)
    if (!DeepEnough(wall, se.edge, edgeFaces, r)) return {};
  gp_Dir up;
  if (!NormalAlongEdge(wall, picked[0].edge, 0.5, up)) return {};
  ClearWall clear;
  if (!Clear(body, wall, up, picked, clear)) return {};
  {
    // Something still on it would be taken off again and again.
    EdgeFaces now;
    TopExp::MapShapesAndAncestors(clear.body, TopAbs_EDGE, TopAbs_FACE, now);
    const TopoDS_Face left = WallOf(clear.rim, now, r);
    gp_Dir same;
    if (!left.IsNull() &&
        (!NormalAlongEdge(left, clear.rim[0].edge, 0.5, same) ||
         same.IsParallel(up, 1e-3)))
      return {};
  }
  const TopoDS_Shape rounded = fillet(clear.body, clear.rim);
  if (rounded.IsNull()) return {};
  TopoDS_Shape strip = BalancedBoolean(BooleanKind::Cut, OneOf(clear.body),
                                       OneOf(rounded), 1e-7);
  if (strip.IsNull()) return {};

  // What stands beside the picks, not all along the clear wall's rim, unless
  // their round goes on that far.
  const gp_Ax3 frame(BRepAdaptor_Surface(wall).Plane().Location(), up);
  gp_Trsf back;
  back.SetTransformation(frame, gp_Ax3());
  gp_Pnt near, far, a, b;
  BRep_Builder builder;
  TopoDS_Compound all;
  builder.MakeCompound(all);
  for (const auto& se : picked) builder.Add(all, se.edge);
  Measure(all, frame, &near, &far);
  Measure(strip, frame, &a, &b);
  a.SetX(std::max(a.X(), near.X() - 2 * r));
  a.SetY(std::max(a.Y(), near.Y() - 2 * r));
  b.SetX(std::min(b.X(), far.X() + 2 * r));
  b.SetY(std::min(b.Y(), far.Y() + 2 * r));
  // A little wider, to see which of it goes on beyond the strip.
  const double wider = 0.0371 * r;
  TopTools_ListOfShape top;
  for (TopExp_Explorer f(strip, TopAbs_FACE); f.More(); f.Next()) {
    const BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    if (s.GetType() == GeomAbs_Plane &&
        s.Plane().Axis().Direction().IsParallel(up, 1e-7) &&
        s.Plane().Distance(frame.Location()) < 1e-7)
      top.Append(f.Current());
  }
  auto footed = [&](const std::vector<TopoDS_Face>& feet) {
    for (const TopoDS_Face& f : feet) {
      BRepAlgoAPI_Cut off;
      off.SetArguments(OneOf(f));
      off.SetTools(top);
      off.Build(CancelRange());
      GProp_GProps left;
      if (!off.IsDone() || off.Shape().IsNull()) return false;
      BRepGProp::SurfaceProperties(off.Shape(), left);
      if (left.Mass() > 1e-3 * r * wider) return true;
    }
    return false;
  };
  if (top.IsEmpty()) return {};
  for (int tries = 0; tries < 8; tries++) {
    TopoDS_Shape kept;
    if (!StandingOn(
            body, gp_Pnt(a.X() - wider, a.Y() - wider, 0).Transformed(back),
            gp_Vec(frame.XDirection()) * (b.X() - a.X() + 2 * wider),
            gp_Vec(frame.YDirection()) * (b.Y() - a.Y() + 2 * wider), up, r,
            footed, kept) ||
        kept.IsNull())
      return {};
    const TopoDS_Shape left =
        BalancedBoolean(BooleanKind::Cut, OneOf(strip), OneOf(kept), 1e-7);
    if (left.IsNull()) return left;
    TopoDS_Compound taken;
    builder.MakeCompound(taken);
    for (const TopoDS_Shape& lump : LumpsAt(left, picked))
      builder.Add(taken, lump);
    if (taken.NbChildren() == 0) return {};
    gp_Pnt c, d;
    Measure(taken, frame, &c, &d);
    if (c.X() > a.X() - wider && c.Y() > a.Y() - wider &&
        d.X() < b.X() + wider && d.Y() < b.Y() + wider)
      return Without(body, left, picked, r);
    a = gp_Pnt(std::min(a.X(), c.X()), std::min(a.Y(), c.Y()), 0);
    b = gp_Pnt(std::max(b.X(), d.X()), std::max(b.Y(), d.Y()), 0);
  }
  return {};
}

bool StandingOn(
    const TopoDS_Shape& body, const gp_Pnt& corner, const gp_Vec& x,
    const gp_Vec& y, const gp_Dir& up, double r,
    const std::function<bool(const std::vector<TopoDS_Face>&)>& footed,
    TopoDS_Shape& kept) {
  const Patch on{corner, x, y, up};
  // Of a post that rises the same all the way, twice the height holds twice as
  // much.  A low one may be so only near the face, its top being rounded.
  for (const double high : {0.5 * r, 0.1 * r}) {
    gp_Dir way = up;
    for (const bool leaning : {false, true}) {
      const TopoDS_Shape some = Over(body, on, r, high / 2, way),
                         all = Over(body, on, r, high, way);
      const double v = some.IsNull() ? 0 : AdaptiveVolume(some, 1e-6);
      if (v < 1e-9 * r * x.Magnitude() * y.Magnitude()) {
        if (leaning) break;
        return true;
      }
      // One that leans over as a whole holds twice as much too.
      const Sides sides = SidesOf(all, on);
      if (std::abs(AdaptiveVolume(all, 1e-6) - 2 * v) <= 1e-4 * v &&
          RunAlong(sides, way)) {
        // What stands wholly on the strip a round takes goes with it, in Fusion.
        for (TopExp_Explorer lump(all, TopAbs_SOLID); lump.More(); lump.Next())
          if (!footed(FeetOf(lump.Current(), on))) return false;
        kept = CarriedDown(all, on, way, 1.5 * r);
        return !kept.IsNull();
      }
      if (leaning || !RisesAlong(sides, on, way) || way.IsEqual(up, 1e-9))
        break;
    }
  }
  return false;
}

}  // namespace occ
