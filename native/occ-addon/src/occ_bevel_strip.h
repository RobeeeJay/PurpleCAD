// What the rounds either side of a narrow face share (occ_bevel_strip.cc,
// occ_bevel_foot.cc, occ_bevel_thin.cc).
#pragma once
#include "occ_core.h"

namespace occ {

// The way out of a face at a point of it.
gp_Vec OutOf(const TopoDS_Face& f, const gp_Pnt& p);
gp_Pnt MiddleOf(const TopoDS_Edge& e);
// An edge's other face; null when it hasn't just two.
TopoDS_Face Beyond(const TopTools_ListOfShape& faces, const TopoDS_Shape& f);

// The picks still to be rounded on a body some have been rounded on: each edge
// lying along one of them.
struct Left {
  TopoDS_Edge edge;
  TopoDS_Face a, b;
  double turn;  // from one face's way out to the other's; below 0, inside
};

std::vector<Left> StillSharp(const TopoDS_Shape& body,
                             const std::vector<TopoDS_Edge>& picks);
double Across(const TopoDS_Edge& from, const TopoDS_Edge& to);
// Whether an edge runs along another, or part of it.
bool Along(const TopoDS_Edge& e, const TopoDS_Edge& other);
// The way an edge sets off from one of its ends.
gp_Vec WayFrom(const TopoDS_Edge& e, const TopoDS_Vertex& end);

// An inside corner whose rims stop at it.
struct Foot {
  TopoDS_Edge edge;
  gp_Pnt at;               // one end of it
  gp_Vec along, na, nb;    // to its other end, and its faces' ways out
  double length;
  // At each end: the picked rim that stops there, if one does, and the way out
  // of the face that goes on past it.  `over` where that face stops there too,
  // flush with the rim's side, at an edge nobody picked.
  TopoDS_Edge rim[2];
  gp_Vec floor[2];
  bool over[2] = {false, false};
  // Whether what the ball does at that end is known: Fusion was measured with
  // the floor square to the wall, and at a slant a guess came out as much as a
  // fifth away from what MakeFillet makes.
  bool RollsOver(int end) const {
    return over[end] && std::abs(na.Dot(nb)) < 1e-9;
  }
};

// Inside corners that run on into each other.
struct FootRun {
  std::vector<TopoDS_Edge> edges;
  std::vector<Foot> feet;  // one for each, some with no rim
};

// The picked runs of inside corners that rims stop at; `others` are the rest of
// the picked inside corners.
std::vector<FootRun> FeetOf(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& picks, double r,
                            std::vector<TopoDS_Edge>& others);
// `rounded`, made with all of those corners sharp, with them added: their rims
// rounded at the ends named in `at`, and left sharp at the others.
TopoDS_Shape WithFeet(const TopoDS_Shape& rounded, const TopoDS_Shape& sharp,
                      const TopoDS_Shape& base, const std::vector<Foot>& at,
                      const std::vector<FootRun>& runs, double r);

}  // namespace occ
