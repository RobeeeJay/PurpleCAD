// A fillet OCC refuses as a whole for what is at one or two places along it.
// The picks are cut through either side of each such place, square to them
// (occ_bevel_places.cc).  What is left is rounded in one go, each place by
// itself on a piece of the body, where the other ways can be tried on it, and
// the parts put together (occ_bevel_join.cc).
#include "occ_bevel_parts.h"
#include "occ_bevel_strip.h"
#include <BRepBndLib.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <set>

namespace occ {
namespace {

// The body with every place's side of its stops cut away, and what is left of
// the picks on it.
struct Notched {
  TopoDS_Shape shape;
  std::vector<TopoDS_Edge> edges;
  std::vector<int> runs;       // each edge's pick
  std::vector<double> middle;  // and how far along it the edge is
  bool fine = true;
};

class Parts {
 public:
  Parts(const TopoDS_Shape& body, const std::vector<SelectedEdge>& picked,
        double r, const BevelWay& hard, const BevelWay& careful)
      : body_(body),
        picked_(picked),
        r_(r),
        hard_(hard),
        careful_(careful),
        runs_(body, picked, r) {}

  TopoDS_Shape Build() {
    if (!runs_.Fine()) return {};
    // MakeFillet has a patch of its own for a corner a rim's round rolls over,
    // 5% of the radius off, and nothing to say about it.
    const auto feet = FlushFeet();
    if (feet.empty()) return BuildFrom();
    const PickedRuns all = runs_;
    return FirstBevel(
        {[&](const TopoDS_Shape&, const std::vector<SelectedEdge>&) {
           return runs_.SetAside(feet) ? BuildFrom() : TopoDS_Shape();
         },
         [&](const TopoDS_Shape&, const std::vector<SelectedEdge>&) {
           runs_ = all;
           return BuildFrom();
         }},
        body_, picked_);
  }

 private:
  TopoDS_Shape BuildFrom() {
    if (careful_) {
      inTheWay_ = runs_.InTheWay();
      if (!runs_.SetAside(inTheWay_)) return {};
    }
    for (int tries = 0; tries < 24; tries++) {
      if (CancelRequested()) return {};
      std::vector<PickPlace> places = runs_.Places();
      bool more = false;
      for (PickPlace& p : places) {
        if (!Make(p)) return {};
        more = runs_.SetAsideNear(p) || more;
      }
      if (more) continue;
      const Notched rest = Rest(places);
      if (!rest.fine) return {};
      std::vector<std::pair<int, double>> faults;  // on a run, how far along
      const TopoDS_Shape rounded =
          rest.edges.empty() ? rest.shape : RoundRest(rest, &faults);
      if (!rounded.IsNull()) {
        std::vector<std::pair<int, TopoDS_Edge>> edges;
        for (size_t i = 0; i < rest.edges.size(); i++)
          edges.push_back({rest.runs[i], rest.edges[i]});
        const TopoDS_Shape made = JoinPlaces(runs_, places, edges, rounded, r_);
        return made.IsNull() ? made : Sound(made);
      }
      // Nothing to blame: each run is sound by itself, and they break something
      // they share.
      if (faults.empty()) return FilletInBlocks(body_, picked_, r_, hard_);
      if (!runs_.SetAside(faults)) return {};
    }
    return {};
  }

  std::vector<std::pair<int, double>> FlushFeet() const {
    std::vector<TopoDS_Edge> picks, others;
    for (const auto& se : picked_) picks.push_back(se.edge);
    std::vector<std::pair<int, double>> at;
    for (const FootRun& run : FeetOf(body_, picks, r_, others))
      for (const Foot& f : run.feet)
        for (const int k : {0, 1})
          if (f.RollsOver(k))
            if (const int corner = runs_.CornerAt(
                    f.at.Translated(f.along * (k ? f.length : 0))))
              at.push_back(runs_.EndAt(corner));
    return at;
  }

  // `from` with blocks cut away on the inner or outer side of the stops, and
  // the pieces of the picks left on it whose middles `keep`.
  Notched CutThrough(const TopoDS_Shape& from,
                     const std::vector<std::vector<TopoDS_Edge>>& own,
                     const std::vector<PickStop>& stops, bool inner,
                     const std::function<bool(int, double)>& keep,
                     double expected) const {
    Notched out;
    TopTools_ListOfShape whole, blocks;
    whole.Append(from);
    for (const PickStop& s : stops) {
      const TopoDS_Shape b = runs_.Block(s, inner ? s.inward : -s.inward);
      if (b.IsNull()) {
        out.fine = false;
        return out;
      }
      blocks.Append(b);
    }
    BRepAlgoAPI_Cut cut;
    if (blocks.IsEmpty()) {
      out.shape = from;
    } else {
      cut.SetArguments(whole);
      cut.SetTools(blocks);
      cut.SetNonDestructive(true);
      cut.Build(CancelRange());
      if (!cut.IsDone() || cut.HasErrors() || cut.Shape().IsNull()) {
        out.fine = false;
        return out;
      }
      out.shape = cut.Shape();
    }
    TopTools_IndexedMapOfShape left;
    TopExp::MapShapes(out.shape, TopAbs_EDGE, left);
    double length = 0;
    for (size_t i = 0; i < runs_.Runs().size(); i++) {
      TopTools_ListOfShape pieces;
      for (const TopoDS_Edge& e :
           own.empty() ? std::vector<TopoDS_Edge>{runs_.Runs()[i].pick.edge}
                       : own[i]) {
        TopTools_ListOfShape now;
        if (!blocks.IsEmpty()) now = cut.Modified(e);
        if (now.IsEmpty() && left.Contains(e)) now.Append(e);
        pieces.Append(now);
      }
      for (const TopoDS_Shape& s : pieces) {
        if (!left.Contains(s)) continue;
        const TopoDS_Edge piece = TopoDS::Edge(left(left.FindIndex(s)));
        const BRepAdaptor_Curve c(piece);
        const double middle = runs_.AlongRun(
            (int)i, c.Value((c.FirstParameter() + c.LastParameter()) / 2));
        if (!keep((int)i, middle)) continue;
        out.edges.push_back(piece);
        out.runs.push_back((int)i);
        out.middle.push_back(middle);
        length += GCPnts_AbscissaPoint::Length(c);
      }
    }
    // A block that cuts into another pick, or its wall, leaves some of it out.
    out.fine = std::abs(length - expected) <= 1e-4 * r_ + 1e-6 * expected;
    return out;
  }

  Notched Rest(const std::vector<PickPlace>& places) const {
    std::vector<PickStop> stops;
    double length = 0;
    for (const PickRun& run : runs_.Runs()) length += run.length;
    for (const PickPlace& p : places) {
      stops.insert(stops.end(), p.stops.begin(), p.stops.end());
      for (const PickSpan& s : p.spans) length -= s.to - s.from;
    }
    return CutThrough(
        body_, {}, stops, true,
        [&](int run, double s) { return !runs_.IsAside(run, s); }, length);
  }

  // The piece of the body round a place, cut through at the far side of its
  // stops, and its picks rounded there.  The same place comes up try after try.
  bool Make(PickPlace& p, bool plain = false) {
    std::vector<double> key{(double)plain};
    for (const PickSpan& s : p.spans) {
      key.push_back(s.run);
      key.push_back(s.from);
      key.push_back(s.to);
    }
    auto known = made_.find(key);
    // Made plainly already, or refused so, it isn't tried that way again.
    key[0] = true;
    const auto plainly = made_.find(key);
    key[0] = plain;
    if (known == made_.end() && plainly != made_.end() &&
        !plainly->second.now.IsNull())
      known = plainly;
    if (known != made_.end()) {
      p = known->second;
    } else {
      MakeNew(p, plain, plainly != made_.end());
      made_[key] = p;
    }
    return !p.now.IsNull();
  }

  void MakeNew(PickPlace& p, bool plain, bool refusedPlain) {
    Bnd_Box around;
    double length = 0, wide = r_;
    for (const PickSpan& s : p.spans) {
      BRepBndLib::AddOptimal(runs_.EdgeOf(s), around, false, false);
      length += s.to - s.from;
      wide = std::max({wide, runs_.Reach(s.run, 0), runs_.Reach(s.run, 1)});
    }
    around.SetGap(0);
    // Odd numbers, so that the box misses the body's own faces.
    around.Enlarge(3.137 * r_ + 1.31 * (wide - r_));
    p.room = around;
    // A round can run on past its picks, past a low step to the wall's end say.
    for (int tries = 0; tries < 6; tries++) {
      MakeInRoom(p, length, plain, refusedPlain);
      if (p.now.IsNull() || !Widened(p)) return;
      p.now.Nullify();
    }
  }

  // The sides of its room a place's round went out through, moved further off;
  // false when it stayed inside.
  bool Widened(PickPlace& p) const {
    double side[2][3];
    p.room.Get(side[0][0], side[0][1], side[0][2], side[1][0], side[1][1],
               side[1][2]);
    auto on = [&](const TopoDS_Shape& s, int end, int axis) {
      double area = 0;
      for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next()) {
        const BRepAdaptor_Surface at(TopoDS::Face(ex.Current()));
        if (at.GetType() != GeomAbs_Plane) continue;
        const gp_Pln plane = at.Plane();
        if (std::abs(plane.Axis().Direction().Coord(axis + 1)) < 1 - 1e-12 ||
            std::abs(plane.Location().Coord(axis + 1) - side[end][axis]) > 1e-7)
          continue;
        GProp_GProps props;
        BRepGProp::SurfaceProperties(ex.Current(), props);
        area += props.Mass();
      }
      return area;
    };
    bool any = false;
    double wider[2][3];
    for (int axis = 0; axis < 3; axis++)
      for (int end = 0; end < 2; end++) {
        wider[end][axis] = side[end][axis];
        if (std::abs(on(p.was, end, axis) - on(p.now, end, axis)) <
            1e-6 * r_ * r_)
          continue;
        const double more = side[1][axis] - side[0][axis];
        wider[end][axis] += end ? more : -more;
        any = true;
      }
    if (any)
      p.room.Update(wider[0][0], wider[0][1], wider[0][2], wider[1][0],
                    wider[1][1], wider[1][2]);
    return any;
  }

  void MakeInRoom(PickPlace& p, double length, bool plain, bool refusedPlain) {
    const Bnd_Box& around = p.room;
    TopTools_ListOfShape whole, box;
    whole.Append(body_);
    box.Append(
        BRepPrimAPI_MakeBox(around.CornerMin(), around.CornerMax()).Shape());
    BRepAlgoAPI_Common near;
    near.SetArguments(whole);
    near.SetTools(box);
    near.SetNonDestructive(true);
    near.Build(CancelRange());
    if (!near.IsDone() || near.HasErrors() || near.Shape().IsNull()) return;
    TopTools_IndexedMapOfShape left;
    TopExp::MapShapes(near.Shape(), TopAbs_EDGE, left);
    // An edge that leaves the box and comes back is in several pieces.
    std::vector<std::vector<TopoDS_Edge>> own(runs_.Runs().size());
    std::set<int> mine;
    for (const PickSpan& s : p.spans) mine.insert(s.run);
    for (const int i : mine) {
      const TopoDS_Edge& e = runs_.Runs()[i].pick.edge;
      TopTools_ListOfShape pieces = near.Modified(e);
      if (pieces.IsEmpty() && left.Contains(e)) pieces.Append(e);
      for (const TopoDS_Shape& piece : pieces)
        own[i].push_back(TopoDS::Edge(piece));
    }
    const Notched cut = CutThrough(
        near.Shape(), own, p.stops, false,
        [&](int run, double s) {
          for (const PickSpan& a : p.spans)
            if (a.run == run && s > a.from && s < a.to) return true;
          return false;
        },
        length);
    if (!cut.fine || cut.edges.empty()) return;
    // The lump the picks are on, or lumps: the two sides of a slot.
    BRep_Builder bb;
    TopoDS_Compound was, now;
    bb.MakeCompound(was);
    bb.MakeCompound(now);
    size_t found = 0;
    for (TopExp_Explorer ex(cut.shape, TopAbs_SOLID); ex.More(); ex.Next()) {
      TopTools_IndexedMapOfShape has;
      TopExp::MapShapes(ex.Current(), TopAbs_EDGE, has);
      std::vector<SelectedEdge> here;
      for (const TopoDS_Edge& e : cut.edges)
        if (has.Contains(e)) here.push_back({e, TopoDS_Face()});
      if (here.empty()) continue;
      const TopoDS_Shape made = MakeLump(ex.Current(), here, plain,
                                         refusedPlain, Crowded(p.spans));
      if (made.IsNull()) return;
      bb.Add(was, ex.Current());
      bb.Add(now, made);
      found += here.size();
    }
    if (found != cut.edges.size()) return;
    p.was = was;
    p.now = now;
  }

  // Whether a place is one with a hole or a post in the way.
  bool Crowded(const std::vector<PickSpan>& spans) const {
    for (const PickSpan& s : spans)
      for (const auto& [run, at] : inTheWay_)
        if (run == s.run && at > s.from && at < s.to) return true;
    return false;
  }

  TopoDS_Shape MakeLump(const TopoDS_Shape& on,
                        const std::vector<SelectedEdge>& picks, bool plain,
                        bool refusedPlain, bool crowded) {
    std::vector<TopoDS_Edge> edges;
    for (const auto& se : picks) edges.push_back(se.edge);
    TopoDS_Shape made;
    // Beside a hole MakeFillet goes wrong without a word.
    if (crowded) return plain ? made : careful_(on, picks);
    const bool flush = HasFlushFoot(on, picks, r_);
    if (flush && plain) return made;
    if (!refusedPlain && !flush) made = RoundPlain(on, edges, r_);
    if (made.IsNull() && !plain) made = hard_(on, picks);
    if (made.IsNull() && !plain) made = RoundOtherwise(on, edges, r_);
    return made;
  }

  // Whether what is round a corner is rounded by itself.
  bool FineAlone(int corner) {
    const auto known = fineAlone_.find(corner);
    if (known != fineAlone_.end()) return known->second;
    std::vector<PickPlace> one = runs_.PlaceAt(corner);
    return fineAlone_[corner] = one.size() == 1 && Make(one[0], true);
  }

  // The rest in one go; where it fails, the places to blame.
  TopoDS_Shape RoundRest(const Notched& rest,
                         std::vector<std::pair<int, double>>* faults) {
    std::unique_ptr<BRepFilletAPI_MakeFillet> last;
    const TopoDS_Shape once = RoundPlain(rest.shape, rest.edges, r_, &last);
    if (!once.IsNull() || !last) return once;
    BRepFilletAPI_MakeFillet& mk = *last;
    std::set<int> bad;
    for (int i = 1; i <= mk.NbFaultyVertices(); i++)
      if (const int v = runs_.CornerAt(BRep_Tool::Pnt(mk.FaultyVertex(i))))
        bad.insert(v);
    TopTools_IndexedMapOfShape index;
    for (const TopoDS_Edge& e : rest.edges) index.Add(e);
    // A run of edges that failed, each corner of it, and if they're all fine
    // the middle of its longest edge.
    auto blame = [&](int contour) {
      bool found = false;
      double longest = 0;
      std::pair<int, double> middle;
      std::set<int> seen;
      for (int j = 1; j <= mk.NbEdges(contour); j++) {
        const int k = index.FindIndex(mk.Edge(contour, j));
        if (!k) continue;
        const int run = rest.runs[k - 1];
        const double length =
            GCPnts_AbscissaPoint::Length(BRepAdaptor_Curve(rest.edges[k - 1]));
        if (length > longest)
          longest = length, middle = {run, rest.middle[k - 1]};
        for (int end = 0; end < 2; end++) {
          const double s = end ? runs_.Runs()[run].length : 0;
          if (std::abs(s - rest.middle[k - 1]) > 0.5001 * length) continue;
          const int v = runs_.Runs()[run].ends[end];
          if (!seen.insert(v).second || FineAlone(v)) continue;
          bad.insert(v);
          found = true;
        }
      }
      if (!found && longest > 5 * r_) faults->push_back(middle);
    };
    if (bad.empty())
      for (int i = 1; i <= mk.NbFaultyContours(); i++)
        // Its corner patches count as well, and asking one for its edges crashes.
        if (const int contour = mk.FaultyContour(i);
            contour && contour <= mk.NbContours())
          blame(contour);
    if (bad.empty() && faults->empty())
      for (int i = 1; i <= mk.NbContours() && i <= 60; i++) blame(i);
    for (const int v : bad) faults->push_back(runs_.EndAt(v));
    if (faults->empty()) return RoundOtherwise(rest.shape, rest.edges, r_);
    return {};
  }

  TopoDS_Shape Sound(const TopoDS_Shape& made) const {
    return RequireMergedBevel(made, "fillet", body_, true);
  }

  const TopoDS_Shape body_;
  const std::vector<SelectedEdge> picked_;
  const double r_;
  const BevelWay hard_;
  const BevelWay careful_;
  std::vector<std::pair<int, double>> inTheWay_;
  PickedRuns runs_;
  std::map<int, bool> fineAlone_;
  std::map<std::vector<double>, PickPlace> made_;
};

}  // namespace

TopoDS_Shape FilletInParts(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r,
                           const BevelWay& hard, const BevelWay& careful) {
  return Parts(body, picked, r, hard, careful).Build();
}

}  // namespace occ
