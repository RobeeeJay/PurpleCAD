// A bevel that runs into something: a hole nearer the edge than its distance,
// a side shorter than it, a step rising out of the face.  MakeChamfer and
// MakeFillet refuse it; Fusion builds the bevel as if the face carried on, and
// takes only what lies under the face.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <ElSLib.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <ShapeFix_Face.hxx>
#include <ShapeFix_ShapeTolerance.hxx>

namespace occ {

namespace {

gp_Dir OutwardOf(const TopoDS_Face& f) {
  const gp_Dir n = BRepAdaptor_Surface(f).Plane().Axis().Direction();
  return f.Orientation() == TopAbs_REVERSED ? n.Reversed() : n;
}

bool IsFlat(const TopoDS_Face& f) {
  return BRepAdaptor_Surface(f).GetType() == GeomAbs_Plane;
}

// Picked edges round one loop of a flat face.
struct Rim {
  TopoDS_Face face;
  TopoDS_Wire loop;
  std::vector<SelectedEdge> edges;
};

// The picked edges sorted by the flat face they run round, the face with the
// most of them first (the larger of two, which has room for the bevel), and by
// its loops.  Empty when an edge has no such face.
std::vector<Rim> RimsOf(
    const std::vector<SelectedEdge>& picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  std::vector<Rim> rims;
  std::vector<SelectedEdge> left = picked;
  while (!left.empty()) {
    TopTools_IndexedMapOfShape flats;
    for (const auto& se : left)
      for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
        if (IsFlat(TopoDS::Face(f))) flats.Add(f);
    Rim best;
    double area = 0;
    for (int i = 1; i <= flats.Extent(); i++) {
      Rim rim{TopoDS::Face(flats(i)), {}, {}};
      for (const auto& se : left)
        for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
          if (f.IsSame(rim.face)) {
            rim.edges.push_back(se);
            break;
          }
      GProp_GProps g;
      BRepGProp::SurfaceProperties(rim.face, g);
      if (rim.edges.size() > best.edges.size() ||
          (rim.edges.size() == best.edges.size() && g.Mass() > area)) {
        best = rim;
        area = g.Mass();
      }
    }
    if (best.edges.empty()) return {};
    std::vector<SelectedEdge> rest;
    for (const auto& se : left) {
      bool taken = false;
      for (const auto& t : best.edges) taken = taken || t.edge.IsSame(se.edge);
      if (!taken) rest.push_back(se);
    }
    left = rest;
    // Two loops' bevels can run into each other -- the hexagons cut in a Pi
    // case's lid are nearer than twice the distance -- and on one block OCC
    // built that wrong, 2% light, and called it valid.  Cut one after the
    // other they are right.
    for (TopExp_Explorer w(best.face, TopAbs_WIRE); w.More(); w.Next()) {
      Rim loop{best.face, TopoDS::Wire(w.Current()), {}};
      for (TopExp_Explorer e(w.Current(), TopAbs_EDGE); e.More(); e.Next())
        for (const auto& se : best.edges)
          if (se.edge.IsSame(e.Current())) loop.edges.push_back(se);
      if (!loop.edges.empty()) rims.push_back(loop);
    }
  }
  return rims;
}

// The angle between two edges at the vertex they share: none where the outline
// folds back on itself, a straight angle where it runs on.  A right angle when
// they don't meet there.
double AngleAt(const TopoDS_Edge& a, const TopoDS_Edge& b,
              const TopoDS_Vertex& at) {
  gp_Vec away[2];
  for (int i = 0; i < 2; i++) {
    const TopoDS_Edge& e = i == 0 ? a : b;
    TopoDS_Vertex v0, v1;
    TopExp::Vertices(e, v0, v1);
    if (!v0.IsSame(at) && !v1.IsSame(at)) return M_PI / 2;
    const BRepAdaptor_Curve c(e);
    gp_Pnt p;
    c.D1(v0.IsSame(at) ? c.FirstParameter() : c.LastParameter(), p, away[i]);
    if (!v0.IsSame(at)) away[i].Reverse();
    if (away[i].Magnitude() < 1e-12) return M_PI / 2;
  }
  return away[0].Angle(away[1]);
}

enum class Wall { kOther, kShort, kPlain };

// The wall below `edge`: plain when it is square to the rim's face down to
// `depth` with nothing in front of it, short when it stops before that.  A
// wall that leans isn't the block's, and one with a base coming out of it
// would have the bevel cut into that base.  With `from`, only the stretch
// `depth` long from that end is looked at, and only just below the rim.
Wall WallBelow(const TopoDS_Edge& edge, const TopoDS_Face& wall,
               const gp_Dir& up, double depth, BRepClass3d_SolidClassifier& in,
               const TopoDS_Vertex& from = TopoDS_Vertex()) {
  const BRepAdaptor_Curve c(edge);
  double u0 = c.FirstParameter(), u1 = c.LastParameter();
  const double whole = GCPnts_AbscissaPoint::Length(c);
  if (!from.IsNull() && depth < whole) {
    const double part = (u1 - u0) * depth / whole;
    if (BRep_Tool::Pnt(from).Distance(c.Value(u0)) <
        BRep_Tool::Pnt(from).Distance(c.Value(u1)))
      u1 = u0 + part;
    else
      u0 = u1 - part;
  }
  const Handle(Geom_Surface) s = BRep_Tool::Surface(wall);
  bool reaches = true;
  for (int i = 1; i < 8; i++) {
    const gp_Pnt p =
        c.Value(u0 + (u1 - u0) * i / 8.0);
    GeomAPI_ProjectPointOnSurf onto(p, s);
    if (onto.NbPoints() == 0) return Wall::kOther;
    double u, v;
    onto.LowerDistanceParameters(u, v);
    gp_Pnt q;
    gp_Vec du, dv;
    s->D1(u, v, q, du, dv);
    gp_Vec n = du.Crossed(dv);
    if (n.Magnitude() < 1e-14) return Wall::kOther;
    n.Normalize();
    if (wall.Orientation() == TopAbs_REVERSED) n.Reverse();
    if (std::abs(n.Dot(gp_Vec(up))) > 1e-6) return Wall::kOther;
    for (int k = 1; k < (from.IsNull() ? 9 : 2); k++) {
      const gp_Pnt at =
          p.Translated(n * (1e-3 * depth) - gp_Vec(up) * (depth * std::min(k / 8.0, 0.999)));
      in.Perform(at, 1e-7);
      if (in.State() == TopAbs_IN) return Wall::kOther;
      in.Perform(at.Translated(n * (-2e-3 * depth)), 1e-7);
      if (in.State() == TopAbs_OUT) reaches = false;
    }
  }
  return reaches ? Wall::kPlain : Wall::kShort;
}

// What the bevel takes off the body along one rim; null when it can't be
// told.  `inAir`: some of it lies beyond a side shorter than the bevel.
TopoDS_Shape RimPiece(
    const TopoDS_Shape& body, const Rim& rim, double size,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
    const std::function<TopoDS_Shape(const TopoDS_Shape&,
                                     const std::vector<SelectedEdge>&)>& bevel,
    bool& inAir) {
  inAir = false;
  const gp_Dir up = OutwardOf(rim.face);
  TopTools_IndexedMapOfShape picked, ends;
  BRepClass3d_SolidClassifier in(body);
  for (const auto& se : rim.edges) {
    picked.Add(se.edge);
    for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
      ends.Add(v.Current());
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
      if (!f.IsSame(rim.face)) {
        const Wall wall = WallBelow(se.edge, TopoDS::Face(f), up, size, in);
        if (wall == Wall::kOther) return {};
        inAir = inAir || wall == Wall::kShort;
      }
  }
  // A face beside this one in the same plane is more of it, and the bevel
  // would stop short at the line between.
  for (TopExp_Explorer e(rim.face, TopAbs_EDGE); e.More(); e.Next())
    for (const TopoDS_Shape& s : edgeFaces.FindFromKey(e.Current())) {
      const TopoDS_Face f = TopoDS::Face(s);
      if (!f.IsSame(rim.face) && IsFlat(f) && OutwardOf(f).Dot(up) > 1 - 1e-9)
        return {};
    }
  // Where the bevel ends, the block has a square corner, so the body must too:
  // not a face that leans or runs smoothly on, nor a step rising out of this
  // one, which OCC's own bevel runs on past.  Nor a corner that hardly turns
  // or folds right back: at the 2 degree tips of a Pi case's cut-outs Fusion
  // took 2% more than a bevel stopped there does, and where it stops instead
  // isn't known.
  for (TopExp_Explorer e(rim.loop, TopAbs_EDGE); e.More(); e.Next()) {
    const TopoDS_Edge edge = TopoDS::Edge(e.Current());
    if (picked.Contains(edge)) continue;
    for (TopExp_Explorer v(edge, TopAbs_VERTEX); v.More(); v.Next()) {
      if (!ends.Contains(v.Current())) continue;
      for (const auto& se : rim.edges) {
        const double angle =
            AngleAt(se.edge, edge, TopoDS::Vertex(v.Current()));
        if (std::min(angle, M_PI - angle) < M_PI / 18) return {};
      }
      for (const TopoDS_Shape& f : edgeFaces.FindFromKey(edge))
        if (!f.IsSame(rim.face) &&
            WallBelow(edge, TopoDS::Face(f), up, size, in,
                      TopoDS::Vertex(v.Current())) == Wall::kOther)
          return {};
    }
  }
  // The block's outline is this loop.  Round a hole, it is a plate well clear
  // of it.
  const gp_Pln plane = BRepAdaptor_Surface(rim.face).Plane();
  TopoDS_Face top;
  if (rim.loop.IsSame(BRepTools::OuterWire(rim.face))) {
    top = BRepBuilderAPI_MakeFace(plane, rim.loop, Standard_True).Face();
  } else {
    Bnd_Box box;
    BRepBndLib::Add(rim.face, box);
    const double reach = std::sqrt(box.SquareExtent()) + 10 * size;
    double x0, y0, z0, x1, y1, z1;
    box.Get(x0, y0, z0, x1, y1, z1);
    double u, v;
    ElSLib::Parameters(plane,
                       gp_Pnt((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), u,
                       v);
    BRepBuilderAPI_MakeFace plate(plane, u - reach, u + reach, v - reach,
                                  v + reach);
    plate.Add(rim.loop);
    top = plate.Face();
  }
  // MakeFace turns a face to suit its outline, a hole's wire has to run the
  // other way: settle both.
  ShapeFix_Face fix(top);
  fix.FixOrientation();
  top = fix.Face();
  BRepPrimAPI_MakePrism block(top, gp_Vec(up) * (-3 * size));
  if (!block.IsDone()) return {};
  // The picks as the block has them, and for each the face its distance is on.
  std::vector<SelectedEdge> onBlock;
  for (const auto& se : rim.edges) {
    TopoDS_Edge e;
    for (TopExp_Explorer ex(block.FirstShape(), TopAbs_EDGE); ex.More();
         ex.Next())
      if (ex.Current().IsSame(se.edge)) e = TopoDS::Edge(ex.Current());
    if (e.IsNull()) return {};
    TopoDS_Face ref;
    if (!se.refFace.IsNull() && se.refFace.IsSame(rim.face)) {
      ref = TopoDS::Face(block.FirstShape());
    } else if (!se.refFace.IsNull()) {
      for (const TopoDS_Shape& g : block.Generated(e))
        if (g.ShapeType() == TopAbs_FACE) ref = TopoDS::Face(g);
      if (ref.IsNull()) return {};
    }
    onBlock.push_back({e, ref});
  }
  TopoDS_Shape bevelled = bevel(block.Shape(), onBlock);
  if (bevelled.IsNull()) return {};
  // OCC leaves a bevel's corners up to 1 um loose whatever their real gaps.
  // A cut then takes a hole's corner that near for the same point, and the
  // chamfer of a filter chimney ended up with faces its exact and meshed
  // volumes differed on, which a later offset refused.
  // Where they can't be tightened the block is used as it came.
  const TopoDS_Shape tight = BRepBuilderAPI_Copy(bevelled).Shape();
  ShapeFix_ShapeTolerance().LimitTolerance(tight, 0, 1e-7);
  BRepLib::UpdateTolerances(tight);
  if (BRepCheck_Analyzer(tight).IsValid())
    bevelled = tight;
  else if (!BRepCheck_Analyzer(bevelled).IsValid())
    return {};
  BRepPrimAPI_MakePrism under(rim.face, gp_Vec(up) * (-2 * size));
  if (!under.IsDone()) return {};
  BRepAlgoAPI_Cut piece(under.Shape(), bevelled, CancelRange());
  if (!piece.IsDone() || piece.Shape().IsNull() ||
      !(AdaptiveVolume(piece.Shape(), 1e-9) > 0))
    return {};
  return piece.Shape();
}

}  // namespace

TopoDS_Shape BevelOnBlock(
    const TopoDS_Shape& body, const std::vector<SelectedEdge>& picked,
    double size, const char* what,
    const std::function<TopoDS_Shape(const TopoDS_Shape&,
                                     const std::vector<SelectedEdge>&)>& bevel) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& se : picked)
    if (!edgeFaces.Contains(se.edge) ||
        edgeFaces.FindFromKey(se.edge).Extent() != 2)
      return {};
  const std::vector<Rim> rims = RimsOf(picked, edgeFaces);
  if (rims.empty()) return {};
  // Rims that meet share a corner neither block has.
  TopTools_IndexedMapOfShape corners;
  for (const auto& rim : rims) {
    TopTools_IndexedMapOfShape own;
    for (const auto& se : rim.edges)
      for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
        own.Add(v.Current());
    for (int i = 1; i <= own.Extent(); i++)
      if (corners.Contains(own(i))) return {};
    for (int i = 1; i <= own.Extent(); i++) corners.Add(own(i));
  }
  // One piece at a time, and each checked to 0.02% (a body from Fusion can be
  // loose enough to be 0.011% out): asked for a medal's four at once,
  // OCC left one of them standing, and of a light box's splines it cut
  // nothing, both without a word.
  TopoDS_Shape raw = body;
  double volume = AdaptiveVolume(body, 1e-9);
  const double slack = 1e-8 * volume;
  TopTools_ListOfShape cutAway;
  for (const auto& rim : rims) {
    bool inAir;
    TopoDS_Shape piece =
        RimPiece(body, rim, size, edgeFaces, bevel, inAir);
    if (piece.IsNull()) return {};
    for (const TopoDS_Shape& gone : cutAway) {
      BRepAlgoAPI_Cut rest(piece, gone, CancelRange());
      if (!rest.IsDone() || rest.Shape().IsNull()) return {};
      piece = rest.Shape();
    }
    const double all = AdaptiveVolume(piece, 1e-9);
    cutAway.Append(piece);
    TopoDS_Shape next;
    for (const double fuzzy : {0.0, 1e-5}) {
      TopTools_ListOfShape args, tools;
      args.Append(raw);
      tools.Append(piece);
      BRepAlgoAPI_Cut cut;
      cut.SetArguments(args);
      cut.SetTools(tools);
      cut.SetFuzzyValue(fuzzy);
      cut.Build(CancelRange());
      if (!cut.IsDone() || cut.Shape().IsNull()) continue;
      const double left = AdaptiveVolume(cut.Shape(), 1e-9);
      const double taken = volume - left;
      if (taken > all * 1.0002 + slack ||
          taken < all * (inAir ? 0.25 : 0.9998) - slack)
        continue;
      next = cut.Shape();
      volume = left;
      break;
    }
    if (next.IsNull()) return {};
    raw = next;
  }
  try {
    return RequireValidBevel(
        UnifyWithinATurn(BRepBuilderAPI_Copy(raw).Shape()).shape, what, body);
  } catch (const InvalidBevel&) {
    return RequireValidBevel(raw, what, body);
  }
}

}  // namespace occ
