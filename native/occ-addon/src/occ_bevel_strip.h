// What the rounds either side of a narrow face share (occ_bevel_strip.cc,
// occ_bevel_thin.cc).
#pragma once
#include "occ_core.h"

namespace occ {

// The way out of a face at a point of it.
gp_Vec OutOf(const TopoDS_Face& f, const gp_Pnt& p);
gp_Pnt MiddleOf(const TopoDS_Edge& e);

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

}  // namespace occ
