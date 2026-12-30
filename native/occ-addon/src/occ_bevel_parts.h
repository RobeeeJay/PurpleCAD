// Shared by the files that make a fillet in parts: where its picks are cut
// through (occ_bevel_places.cc) and carry on over a notch (occ_bevel_gaps.cc),
// the rounding of each part (occ_bevel_parts.cc) and putting them together
// (occ_bevel_join.cc); and by the one that sweeps a round (occ_bevel_swept.cc).
#pragma once
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <functional>

namespace occ {

// A pick, measured along its length.
struct PickRun {
  SelectedEdge pick;
  BRepAdaptor_Curve curve;
  double length = 0;
  int ends[2] = {0, 0};  // its corners, by number
  // The face on each side, and those it runs smoothly on into near the pick.
  std::vector<TopoDS_Face> walls[2];

  double ParameterAt(double s) const;
  double LengthTo(double u) const;
};

struct PickSpan {
  int run;
  double from, to;
  bool operator<(const PickSpan& o) const {
    return std::tie(run, from, to) < std::tie(o.run, o.from, o.to);
  }
};

// The two walls beside a point of an edge.
struct Walls {
  gp_Pnt p;
  gp_Dir along;    // the edge's own way
  gp_Vec into[2];  // across each face, away from the edge
  double reach;    // to where the ball rests on them
};
bool WallsAt(const PickRun& run, double s,
             const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
             double r, Walls* w);
// Whether the wall on one side of a pick is one surface for as far as `reach`
// across it.  An earlier round it runs smoothly on into is no part of it.
bool FlatAcross(const PickRun& run, int side, double reach,
                const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces);
// The move along a line or round a circle, by a length either way; false for
// any other curve.
bool MoveAlong(const BRepAdaptor_Curve& c, double by, gp_Trsf* move);
// Whether anything stands between the edge these walls make and the ball
// beside it.
bool HeldInStrip(const Walls& w, double r,
                 const std::function<bool(const gp_Pnt&)>& holds);

// Where a pick is cut through: at `s`, with the set-aside part on the side
// `inward` points to, 1 for further along the edge.
struct PickStop {
  int run;
  double s;
  int inward;
};

// Picks round one place, and the piece of the body they are on, before and
// after they were rounded.
struct PickPlace {
  std::vector<PickSpan> spans;
  std::vector<PickStop> stops;
  Bnd_Box room;
  TopoDS_Shape was, now;
};

// A notch between two picks that go on into each other over it: its corners, the
// edges that aren't there, and whether the ball still rests on a wall over it.
// On either side, the pick, its end there and how far that goes on to meet the
// other's.
struct PickGap {
  TopoDS_Shape from, to;
  std::vector<TopoDS_Edge> over;
  bool rests;
  int run[2];
  bool end[2];
  double on[2];
};

// The picks of one fillet, and which stretches of them are set aside to be
// rounded by themselves.
class PickedRuns {
 public:
  using Aside = std::vector<std::vector<PickSpan>>;  // by run

  PickedRuns(const TopoDS_Shape& body, const std::vector<SelectedEdge>& picked,
             double r);

  // False when a pick isn't an edge between two faces.
  bool Fine() const { return fine_; }
  const std::vector<PickRun>& Runs() const { return runs_; }
  const Aside& SetAsideNow() const { return aside_; }
  const std::vector<PickGap>& Gaps() const { return gaps_; }
  const TopTools_IndexedDataMapOfShapeListOfShape& FacesOfEdges() const {
    return edgeFaces_;
  }
  TopoDS_Shape Filled(const TopoDS_Shape& body,
                      const std::vector<PickGap>& gaps) const;

  // The place a point of a run is at goes aside: true if that is any more
  // than already was.
  bool SetAside(const std::vector<std::pair<int, double>>& points);
  // And every pick the finished round of a place comes too near.
  bool SetAsideNear(const PickPlace& rounded);

  std::vector<std::pair<int, double>> InTheWay() const;

  std::vector<PickPlace> Places() const { return PlacesOf(aside_); }
  // The one place round a corner, whatever is set aside.
  std::vector<PickPlace> PlaceAt(int corner);

  bool IsAside(int run, double s) const;
  // The corner a point is at, 0 for none, and a run's end there.
  int CornerAt(const gp_Pnt& p) const;
  std::pair<int, double> EndAt(int corner) const;

  double AlongRun(int run, const gp_Pnt& p) const;
  TopoDS_Edge EdgeOf(const PickSpan& s) const;
  // How far from its edge a run's round goes, at one end or the other.
  double Reach(int run, int end) const;
  // A block across a pick at a stop, on the side given, wide enough to hold
  // the round's section and thin enough to touch nothing else.
  TopoDS_Shape Block(const PickStop& stop, int side) const;

 private:
  void JoinOverNotches(const TopoDS_Shape& body);
  double Clearance(int corner) const;
  void Add(int run, double from, double to);
  double StopFrom(int run, int end, double least) const;
  bool CanStop(int run, double s) const;
  void Grow(int corner);
  void SetAsideAt(int run, double s);
  void Gather();
  bool Beyond(const std::vector<PickStop>& stops, const gp_Pnt& q) const;
  std::vector<PickSpan> NotAside(int run) const;
  bool Shared(int a, int b, const gp_Pnt& p) const;
  std::vector<PickPlace> PlacesOf(const Aside& aside) const;

  double r_;
  bool fine_ = true;
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces_;
  std::vector<PickRun> runs_;
  TopTools_IndexedMapOfShape corners_;
  std::vector<int> same_;  // each corner's number, the same across a notch
  std::vector<PickGap> gaps_;
  std::vector<std::vector<std::pair<int, int>>> at_;  // run and end, by corner
  Aside aside_;
};

// The rounded rest of a body, cut through at the places' stops, with the
// places put back as they were rounded; null when they don't come together.
TopoDS_Shape JoinPlaces(const PickedRuns& runs,
                        const std::vector<PickPlace>& places,
                        const std::vector<std::pair<int, TopoDS_Edge>>& rest,
                        const TopoDS_Shape& rounded, double r);

}  // namespace occ
