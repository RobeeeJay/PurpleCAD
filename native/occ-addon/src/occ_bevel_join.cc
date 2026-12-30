// Putting back together a fillet made in parts (occ_bevel_parts.cc).  A cut or
// a join of two bodies that are the same nearly everywhere can hand one of them
// back whole, or leave a piece standing, so each place's own volume is checked.
#include "occ_bevel_parts.h"
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepExtrema_DistShapeShape.hxx>

namespace occ {
namespace {

// What a place changes on the rounded rest, and the room it is in.
struct Change {
  TopTools_ListOfShape off, on;
  Bnd_Box room;
  double lost = 0;
  double moved = 0;  // taken and put back together
  double slack = 0;  // how far out measuring it can be
};

// OCC widens the tolerances of what it is given.
TopTools_ListOfShape Copies(const TopoDS_Shape& s) {
  TopTools_ListOfShape l;
  for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next())
    l.Append(BRepBuilderAPI_Copy(ex.Current()).Shape());
  return l;
}

// Adds a shape's solids to a list and the room they are in; their volume.
double Collect(const TopoDS_Shape& s, TopTools_ListOfShape& to, Bnd_Box& room) {
  double v = 0;
  if (s.IsNull()) return v;
  for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next()) {
    to.Append(ex.Current());
    BRepBndLib::Add(ex.Current(), room);
    v += std::abs(AdaptiveVolume(ex.Current(), 1e-7));
  }
  return v;
}

// What rounding a place took off the body there and what it put on, its own
// side of each notch at its stops included.
bool ChangeOf(const PickedRuns& runs, const PickPlace& p, double r, Change* c) {
  const double lost = VolumeLost(p.was, p.now, 1e-7);
  // A body whose own faces don't quite meet measures no better than that.
  c->slack = 1e-9 + Loosest(p.was) * r * r;
  bool found = false;
  for (const double fuzzy : {1e-7, 1e-6, 1e-5, 1e-4}) {
    c->off.Clear();
    c->on.Clear();
    c->room = Bnd_Box();
    const double taken = Collect(
        BalancedBoolean(BooleanKind::Cut, Copies(p.was), Copies(p.now), fuzzy),
        c->off, c->room);
    const double added = Collect(
        BalancedBoolean(BooleanKind::Cut, Copies(p.now), Copies(p.was), fuzzy),
        c->on, c->room);
    if (std::abs(taken - added - lost) > 1e-3 * (taken + added) + c->slack)
      continue;
    c->lost = taken - added;
    c->moved = taken + added;
    found = true;
    break;
  }
  if (!found) return false;
  TopTools_ListOfShape blocks;
  for (const PickStop& s : p.stops) blocks.Append(runs.Block(s, s.inward));
  if (!blocks.IsEmpty()) {
    // Cut out of the rest as they were, and put back as the place has them.
    TopTools_ListOfShape were;
    const double out = Collect(
        BalancedBoolean(BooleanKind::Common, Copies(p.was), blocks, 1e-7), were,
        c->room);
    c->lost -= out;
    c->moved += out;
    Collect(BalancedBoolean(BooleanKind::Common, Copies(p.now), blocks, 1e-7),
            c->on, c->room);
  }
  // An odd width, so the box's sides miss the body's own faces.
  c->room.Enlarge(0.0637 * r);
  return true;
}

TopoDS_Shape With(const TopoDS_Shape& on, const TopTools_ListOfShape& off,
                  const TopTools_ListOfShape& more, double fuzzy) {
  TopoDS_Shape made = on;
  if (!off.IsEmpty())
    made = BalancedBoolean(BooleanKind::Cut, Copies(made), off, fuzzy);
  if (!made.IsNull() && !more.IsEmpty())
    made = BalancedBoolean(BooleanKind::Union, Copies(made), more, fuzzy);
  return made;
}

bool Fits(const Change& c, const TopoDS_Shape& was, const TopoDS_Shape& made) {
  return !made.IsNull() && std::abs(LostWithin(c.room, was, made, c.moved) -
                                    c.lost) <= 1e-3 * c.moved + c.slack;
}

// The room of a place, cut off flat at its stops; null when that leaves some of
// its picks outside, or some other round comes into it.
TopoDS_Shape RoomOf(const PickedRuns& runs, const PickPlace& p,
                    const std::vector<PickPlace>& places,
                    const std::vector<std::pair<int, TopoDS_Edge>>& rest,
                    double r) {
  TopoDS_Shape room =
      BRepPrimAPI_MakeBox(p.room.CornerMin(), p.room.CornerMax()).Shape();
  const double far = 2 * std::sqrt(p.room.SquareExtent());
  for (const PickStop& stop : p.stops) {
    const PickRun& run = runs.Runs()[stop.run];
    gp_Pnt at;
    gp_Vec on;
    run.curve.D1(run.ParameterAt(stop.s), at, on);
    const gp_Ax2 beyond(at, gp_Dir(stop.inward > 0 ? -on : on));
    const gp_Pnt corner = at.Translated(-far * gp_Vec(beyond.XDirection()) -
                                        far * gp_Vec(beyond.YDirection()));
    room = BRepAlgoAPI_Cut(
               room, BRepPrimAPI_MakeBox(gp_Ax2(corner, beyond.Direction(),
                                                beyond.XDirection()),
                                         2 * far, 2 * far, far)
                         .Shape())
               .Shape();
    if (room.IsNull()) return {};
  }
  auto gap = [&](const gp_Pnt& q) {
    BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(q).Vertex(), room);
    return d.IsDone() ? d.Value() : 0.0;
  };
  double wide = r;
  for (const PickSpan& s : p.spans) {
    wide = std::max({wide, runs.Reach(s.run, 0), runs.Reach(s.run, 1)});
    const PickRun& run = runs.Runs()[s.run];
    for (int k = 0; k <= 16; k++)
      if (gap(run.curve.Value(
              run.ParameterAt(s.from + (s.to - s.from) * k / 16))) > 1e-6)
        return {};
  }
  auto clear = [&](int run, const BRepAdaptor_Curve& c) {
    for (int k = 0; k <= 16; k++) {
      const gp_Pnt q = c.Value(
          c.FirstParameter() + (c.LastParameter() - c.FirstParameter()) * k / 16);
      bool own = false;
      for (const PickStop& s : p.stops) {
        const PickRun& at = runs.Runs()[s.run];
        own = own || (s.run == run && at.curve.Value(at.ParameterAt(s.s))
                                              .Distance(q) < 2 * wide);
      }
      if (!own && gap(q) < 1.05 * wide) return false;
    }
    return true;
  };
  for (const auto& [run, edge] : rest)
    if (!clear(run, BRepAdaptor_Curve(edge))) return {};
  for (const PickPlace& other : places)
    if (&other != &p)
      for (const PickSpan& s : other.spans)
        if (!clear(s.run, BRepAdaptor_Curve(runs.EdgeOf(s)))) return {};
  return room;
}

// `on` with a whole place put in for what is in its room.  Only the room's own
// flat sides are shared, where the bits a round takes off or adds lie on the
// body's faces, which OCC can lose on a loosely built body.
TopoDS_Shape Swapped(const TopoDS_Shape& on, const TopoDS_Shape& room,
                     const PickPlace& p, double r) {
  const TopoDS_Shape out =
      BalancedBoolean(BooleanKind::Cut, Copies(on), Copies(room), 0);
  const TopoDS_Shape were =
      BalancedBoolean(BooleanKind::Common, Copies(on), Copies(room), 0);
  const TopoDS_Shape in =
      BalancedBoolean(BooleanKind::Common, Copies(p.now), Copies(room), 0);
  if (out.IsNull() || were.IsNull() || in.IsNull()) return {};
  const double lost = AdaptiveVolume(were, 1e-7) - AdaptiveVolume(in, 1e-7);
  const double slack = 1e-3 * r * r * r + 1e-9 + Loosest(p.was) * r * r;
  for (const double fuzzy : {1e-7, 1e-6, 1e-5}) {
    const TopoDS_Shape made =
        BalancedBoolean(BooleanKind::Union, Copies(out), Copies(in), fuzzy);
    if (!made.IsNull() &&
        std::abs(LostWithin(p.room, on, made, std::abs(lost)) - lost) <= slack)
      return made;
  }
  return {};
}

}  // namespace

TopoDS_Shape JoinPlaces(const PickedRuns& runs,
                        const std::vector<PickPlace>& places,
                        const std::vector<std::pair<int, TopoDS_Edge>>& rest,
                        const TopoDS_Shape& rounded, double r) {
  std::vector<Change> changes(places.size());
  std::vector<bool> known(places.size());
  bool all = true;
  for (size_t i = 0; i < places.size(); i++)
    all = (known[i] = ChangeOf(runs, places[i], r, &changes[i])) && all;
  if (all) {
    // Rooms that overlap are measured as one.
    std::vector<Change> each = changes;
    for (size_t i = 0; i < each.size(); i++)
      for (size_t j = 0; j < each.size(); j++)
        if (i != j && !each[i].room.IsOut(each[j].room)) {
          each[i].room.Add(each[j].room);
          each[i].lost += each[j].lost;
          each[i].moved += each[j].moved;
          each[i].slack += each[j].slack;
          each.erase(each.begin() + j);
          i = 0, j = (size_t)-1;
        }
    TopTools_ListOfShape off, on;
    for (const Change& c : changes) {
      for (const TopoDS_Shape& s : c.off) off.Append(s);
      for (const TopoDS_Shape& s : c.on) on.Append(s);
    }
    const TopoDS_Shape made = With(rounded, off, on, 1e-7);
    if (std::all_of(each.begin(), each.end(),
                    [&](const Change& c) { return Fits(c, rounded, made); }))
      return made;
  }
  // One after another.
  TopoDS_Shape made = rounded;
  for (size_t i = 0; i < places.size(); i++) {
    if (CancelRequested()) return {};
    TopoDS_Shape next;
    for (const double fuzzy : {1e-7, 1e-6, 1e-5}) {
      if (!known[i]) break;
      next = With(made, changes[i].off, changes[i].on, fuzzy);
      if (Fits(changes[i], made, next)) break;
      next.Nullify();
    }
    if (next.IsNull()) {
      const TopoDS_Shape room = RoomOf(runs, places[i], places, rest, r);
      if (!room.IsNull()) next = Swapped(made, room, places[i], r);
    }
    if (next.IsNull()) return {};
    made = next;
  }
  return made;
}

}  // namespace occ
