// A bevel that runs into something: a hole nearer the edge than its distance,
// a side shorter than it, a step rising out of the face.  MakeChamfer and
// MakeFillet refuse it; Fusion builds the bevel as if the face carried on, and
// takes only what lies under the face.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BndLib_Add3dCurve.hxx>
#include <Bnd_Box.hxx>
#include <ElSLib.hxx>
#include <GCPnts_AbscissaPoint.hxx>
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

// Picked edges in one run along a loop of a flat face.
struct Rim {
  TopoDS_Face face;
  TopoDS_Wire loop;
  std::vector<SelectedEdge> edges;
};

// The picked edges sorted by the flat face they run round, the face with the
// most of them first (the larger of two, which has room for the bevel), by its
// loops, and by the runs of edges round each.  Empty when an edge has no such face.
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
    // other they are right.  So can the two sides of one tab.
    for (TopExp_Explorer w(best.face, TopAbs_WIRE); w.More(); w.Next()) {
      Rim loop{best.face, TopoDS::Wire(w.Current()), {}};
      for (TopExp_Explorer e(w.Current(), TopAbs_EDGE); e.More(); e.Next())
        for (const auto& se : best.edges)
          if (se.edge.IsSame(e.Current())) loop.edges.push_back(se);
      for (const auto& chain : ChainsOf(loop.edges))
        rims.push_back({loop.face, loop.loop, chain});
    }
  }
  return rims;
}

}  // namespace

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


// The picks and every edge that runs smoothly on from one round a flat face.
// MakeChamfer takes those along by itself, and one pick on a rounded plate's
// rim is all of the rim.
std::vector<SelectedEdge> WithSmoothNeighbours(
    std::vector<SelectedEdge> picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  TopTools_IndexedMapOfShape have;
  for (const auto& se : picked) have.Add(se.edge);
  for (size_t k = 0; k < picked.size(); k++) {
    const SelectedEdge from = picked[k];
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(from.edge)) {
      const TopoDS_Face face = TopoDS::Face(f);
      if (!IsFlat(face)) continue;
      for (TopExp_Explorer e(face, TopAbs_EDGE); e.More(); e.Next()) {
        const TopoDS_Edge next = TopoDS::Edge(e.Current());
        if (have.Contains(next)) continue;
        bool smooth = false;
        for (TopExp_Explorer v(next, TopAbs_VERTEX); v.More(); v.Next())
          smooth = smooth || AngleAt(from.edge, next,
                                     TopoDS::Vertex(v.Current())) > M_PI - 0.01;
        if (!smooth) continue;
        // Its distance is on the same side as its neighbour's.
        TopoDS_Face ref;
        if (!from.refFace.IsNull())
          for (const TopoDS_Shape& g : edgeFaces.FindFromKey(next))
            if (g.IsSame(face) == from.refFace.IsSame(face))
              ref = TopoDS::Face(g);
        have.Add(next);
        picked.push_back({next, ref});
      }
    }
  }
  return picked;
}

namespace {

enum class Wall { kOther, kShort, kPlain };

// Whether the outline of an upright wall shows it plain down to `depth`: apart
// from the rim's edge it is upright edges from the rim's ends, at least that
// long, and edges deeper than that.  Whatever stood in front of the wall, or
// ended it sooner, would leave another edge on it.  Asking the solid instead
// took a stand with 170 spline-sided walls minutes.
bool PlainByOutline(const TopoDS_Edge& edge, const TopoDS_Face& wall,
                    const gp_Dir& up, double depth) {
  TopTools_IndexedMapOfShape ends;
  TopExp::MapShapes(edge, TopAbs_VERTEX, ends);
  if (ends.Extent() != 2) return false;
  const gp_Pnt top = BRep_Tool::Pnt(TopoDS::Vertex(ends(1)));
  auto below = [&](const gp_Pnt& p) { return -gp_Vec(top, p).Dot(gp_Vec(up)); };
  for (TopExp_Explorer ex(wall, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    if (e.IsSame(edge)) continue;
    if (BRep_Tool::Degenerated(e)) return false;
    const BRepAdaptor_Curve c(e);
    TopoDS_Vertex v0, v1;
    TopExp::Vertices(e, v0, v1);
    if (v0.IsNull() || v1.IsNull()) return false;
    const double h0 = below(BRep_Tool::Pnt(v0)), h1 = below(BRep_Tool::Pnt(v1));
    if (c.GetType() == GeomAbs_Line && std::min(h0, h1) >= depth) continue;
    if (c.GetType() == GeomAbs_Line &&
        c.Line().Direction().IsParallel(up, 1e-6) &&
        (ends.Contains(v0) || ends.Contains(v1)) && std::max(h0, h1) >= depth)
      continue;
    // A curve is judged by the box round it.
    Bnd_Box box;
    BndLib_Add3dCurve::Add(c, 0, box);
    double x0, y0, z0, x1, y1, z1;
    box.Get(x0, y0, z0, x1, y1, z1);
    for (int k = 0; k < 8; k++)
      if (below(gp_Pnt(k & 1 ? x1 : x0, k & 2 ? y1 : y0, k & 4 ? z1 : z0)) <
          depth)
        return false;
  }
  return true;
}

// Whether some of `e` is nearer `edge` than `size`, beside it and not off its
// ends.
bool Beside(const TopoDS_Edge& e, const TopoDS_Edge& edge, double size) {
  auto near = [&](const TopoDS_Shape& s) {
    BRepExtrema_DistShapeShape gap(s, edge);
    return gap.IsDone() && gap.Value() < size * (1 - 1e-6) &&
           gap.SupportTypeShape2(1) == BRepExtrema_IsOnEdge;
  };
  if (near(e)) return true;
  const BRepAdaptor_Curve c(e);
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  for (int k = 0; k <= 8; k++)
    if (near(BRepBuilderAPI_MakeVertex(c.Value(u0 + (u1 - u0) * k / 8))
                 .Vertex()))
      return true;
  return false;
}

// Whether `face` has an edge that turns as `turn` says beside `edge`, nearer it
// than `size`: -1, something stands on it there; 0, it runs smoothly on into
// the next face.
bool TurnsBeside(const TopoDS_Face& face, const TopoDS_Edge& edge, double size,
                 int turn,
                 const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  Bnd_Box near;
  BRepBndLib::Add(edge, near);
  near.Enlarge(size);
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    Bnd_Box box;
    BRepBndLib::Add(e, box);
    if (!e.IsSame(edge) && !near.IsOut(box) &&
        edgeFaces.FindFromKey(e).Extent() == 2 &&
        TurnOf(e, edgeFaces) == turn && Beside(e, edge, size))
      return true;
  }
  return false;
}

// The outward normal of `wall` at `u` along its edge; no length where it has
// none.
gp_Vec NormalAt(const TopoDS_Edge& edge, const TopoDS_Face& wall, double u) {
  double u0, u1;
  const Handle(Geom2d_Curve) on = BRep_Tool::CurveOnSurface(edge, wall, u0, u1);
  gp_Vec n(0, 0, 0);
  if (on.IsNull()) return n;
  const gp_Pnt2d at = on->Value(u);
  gp_Pnt p;
  gp_Vec du, dv;
  BRep_Tool::Surface(wall)->D1(at.X(), at.Y(), p, du, dv);
  n = du.Crossed(dv);
  if (n.Magnitude() < 1e-14) return gp_Vec(0, 0, 0);
  n.Normalize();
  if (wall.Orientation() == TopAbs_REVERSED) n.Reverse();
  return n;
}

// Whether `wall` is square to the rim's face all along `edge`.
bool IsUpright(const TopoDS_Edge& edge, const TopoDS_Face& wall,
               const gp_Dir& up) {
  const BRepAdaptor_Curve c(edge);
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  for (int i = 1; i < 8; i++) {
    const gp_Vec n = NormalAt(edge, wall, u0 + (u1 - u0) * i / 8.0);
    if (n.Magnitude() < 0.5 || std::abs(n.Dot(gp_Vec(up))) > 1e-6) return false;
  }
  return true;
}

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
  bool reaches = true;
  for (int i = 1; i < 8; i++) {
    const double u = u0 + (u1 - u0) * i / 8.0;
    const gp_Pnt p = c.Value(u);
    const gp_Vec n = NormalAt(edge, wall, u);
    if (n.Magnitude() < 0.5 || std::abs(n.Dot(gp_Vec(up))) > 1e-6)
      return Wall::kOther;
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

// Whether the rim is an inside corner: material under the face past its edge.
bool IsInside(const TopoDS_Shape& body, const Rim& rim, double size,
              const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  const TopoDS_Edge& edge = rim.edges.front().edge;
  const BRepAdaptor_Curve c(edge);
  const double u = (c.FirstParameter() + c.LastParameter()) / 2;
  for (const TopoDS_Shape& f : edgeFaces.FindFromKey(edge)) {
    if (f.IsSame(rim.face)) continue;
    const gp_Vec off = NormalAt(edge, TopoDS::Face(f), u) -
                       gp_Vec(OutwardOf(rim.face));
    BRepClass3d_SolidClassifier in(body, c.Value(u).Translated(off * (1e-3 * size)),
                                   1e-7);
    return in.State() == TopAbs_IN;
  }
  return false;
}

// Whether something stands on the rim's face with the whole of its foot within
// `size` of the picks.  A round takes that along with it, in Fusion.
bool StandsWithin(const Rim& rim, double size,
                  const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  BRep_Builder bb;
  TopoDS_Compound picks;
  bb.MakeCompound(picks);
  for (const auto& se : rim.edges) bb.Add(picks, se.edge);
  for (TopExp_Explorer w(rim.face, TopAbs_WIRE); w.More(); w.Next()) {
    if (w.Current().IsSame(rim.loop)) continue;
    TopExp_Explorer e(w.Current(), TopAbs_EDGE);
    if (!e.More() || TurnOf(TopoDS::Edge(e.Current()), edgeFaces) >= 0)
      continue;
    bool within = true;
    for (; e.More() && within; e.Next()) {
      const BRepAdaptor_Curve c(TopoDS::Edge(e.Current()));
      for (const double t : {0.0, 0.25, 0.5, 0.75}) {
        const gp_Pnt p = c.Value(c.FirstParameter() * (1 - t) +
                                 c.LastParameter() * t);
        BRepExtrema_DistShapeShape gap(
            BRepBuilderAPI_MakeVertex(p).Vertex(), picks);
        within = within && gap.IsDone() && gap.Value() < size * (1 - 1e-6);
      }
    }
    if (within) return true;
  }
  return false;
}

// What the bevel takes off the body along one rim; null when it can't be
// told.  `inAir`: some of it lies beyond a side shorter than the bevel.
// `fills`: the walls rise out of the face, and it is what the bevel adds.
TopoDS_Shape RimPiece(
    const TopoDS_Shape& body, const Rim& rim, double size,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
    const std::function<TopoDS_Shape(const TopoDS_Shape&,
                                     const std::vector<SelectedEdge>&)>& bevel,
    bool& inAir, bool fills) {
  inAir = false;
  const gp_Dir outward = OutwardOf(rim.face);
  // Away from the walls.
  const gp_Dir up = fills ? outward.Reversed() : outward;
  TopTools_IndexedMapOfShape picked, ends;
  BRepClass3d_SolidClassifier in(body);
  // All of these first: telling what is in front of a wall is slow, and a
  // stand whose spline walls lean spent minutes on it before one was found.
  for (const auto& se : rim.edges)
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
      if (!f.IsSame(rim.face) && !IsUpright(se.edge, TopoDS::Face(f), up))
        return {};
  for (const auto& se : rim.edges) {
    picked.Add(se.edge);
    for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
      ends.Add(v.Current());
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge))
      if (!f.IsSame(rim.face)) {
        const TopoDS_Face side = TopoDS::Face(f);
        if (PlainByOutline(se.edge, side, up, size)) continue;
        // WallBelow looks at points, and a narrow boss fits between two.
        if (TurnsBeside(side, se.edge, size, -1, edgeFaces)) return {};
        const Wall wall = WallBelow(se.edge, side, up, size, in);
        if (wall == Wall::kOther) return {};
        inAir = inAir || wall == Wall::kShort;
      }
  }
  // A face beside this one in the same plane is more of it, and the bevel
  // would stop short at the line between.
  for (TopExp_Explorer e(rim.face, TopAbs_EDGE); e.More(); e.Next())
    for (const TopoDS_Shape& s : edgeFaces.FindFromKey(e.Current())) {
      const TopoDS_Face f = TopoDS::Face(s);
      if (!f.IsSame(rim.face) && IsFlat(f) && OutwardOf(f).Dot(outward) > 1 - 1e-9)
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
  // What is added is only over the face, so it would be left out over a post or
  // a hole in the bevel's way, and be wrong where the post is the lower.
  if (fills)
    for (TopExp_Explorer w(rim.face, TopAbs_WIRE); w.More(); w.Next()) {
      if (w.Current().IsSame(rim.loop)) continue;
      BRepExtrema_DistShapeShape gap(w.Current(), rim.loop);
      if (!gap.IsDone() || gap.Value() < size) return {};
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
      !(AdaptiveVolume(piece.Shape(), 1e-6) > 0))
    return {};
  return piece.Shape();
}

// What a bevel takes off along one run of edges.
struct Piece {
  TopoDS_Shape shape;
  bool inAir = false;  // some of it lies beyond a side shorter than the bevel
  bool fills = false;  // it is added, in an inside corner
  std::vector<SelectedEdge> edges;
};

bool IsRound(const char* what) { return std::string(what) == "fillet"; }

// The body less the pieces, or with those that fill added.  One at a time, and each checked: asked for a
// medal's four at once, OCC left one of them standing, and of a light box's
// splines it cut nothing, both without a word.
TopoDS_Shape CutAway(const TopoDS_Shape& body, const std::vector<Piece>& pieces,
                     double size, const char* what) {
  const double whole = AdaptiveVolume(body, 1e-3);
  TopoDS_Shape raw = body;
  const bool round = IsRound(what);
  std::vector<Piece> gone;
  auto meets = [](const Piece& p, const Piece& g) {
    TopoDS_Vertex v;
    return p.edges.size() == 1 && g.edges.size() == 1 &&
           TopExp::CommonVertex(p.edges[0].edge, g.edges[0].edge, v);
  };
  for (const Piece& p : pieces) {
    TopoDS_Shape piece = p.shape;
    // What two share, the first took: at a corner where they cross, or along
    // the middle where two holes' chamfers meet.  Rounds that meet along the
    // middle aren't two rounds (RunTogether).
    for (const Piece& g : gone) {
      if (g.fills != p.fills) continue;
      if (round && !meets(p, g) && RunTogether(body, p.edges, g.edges, size))
        return {};
      BRepAlgoAPI_Cut rest(piece, g.shape, CancelRange());
      if (!rest.IsDone() || rest.Shape().IsNull()) return {};
      piece = rest.Shape();
    }
    gone.push_back(p);
    const double all = AdaptiveVolume(piece, 1e-6);
    const double slack = BevelSlack(body, whole, all, size * LengthOf(p.edges));
    TopoDS_Shape next;
    for (const double fuzzy : {0.0, 1e-5}) {
      TopTools_ListOfShape args, tools;
      args.Append(raw);
      tools.Append(piece);
      BRepAlgoAPI_Cut taking;
      BRepAlgoAPI_Fuse adding;
      BRepAlgoAPI_BooleanOperation& cut =
          p.fills ? static_cast<BRepAlgoAPI_BooleanOperation&>(adding) : taking;
      cut.SetArguments(args);
      cut.SetTools(tools);
      cut.SetFuzzyValue(fuzzy);
      cut.Build(CancelRange());
      if (!cut.IsDone() || cut.Shape().IsNull()) continue;
      const double taken = p.fills ? VolumeLost(cut.Shape(), raw, 1e-6)
                                   : VolumeLost(raw, cut.Shape(), 1e-6);
      if (taken > all + slack || taken < (p.inAir ? 0.25 * all : all) - slack)
        continue;
      next = cut.Shape();
      break;
    }
    if (next.IsNull()) return {};
    raw = next;
  }
  // A corner held together by a tolerance of over 10 um hides a gap: an air
  // filter's came out 0.11 mm wide, on a body that passed every other check.
  if (Loosest(raw) > std::max(1e-3, 2 * Loosest(body))) return {};
  return RequireMergedBevel(raw, what, body);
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
  const std::vector<Rim> rims = RimsOf(
      IsRound(what) ? picked : WithSmoothNeighbours(picked, edgeFaces),
      edgeFaces);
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
  std::vector<Piece> pieces;
  for (const auto& rim : rims) {
    Piece piece;
    // Rounds in an inside corner haven't been held against OCC's or Fusion's.
    piece.fills = !IsRound(what) && IsInside(body, rim, size, edgeFaces);
    piece.shape =
        RimPiece(body, rim, size, edgeFaces, bevel, piece.inAir, piece.fills);
    if (piece.shape.IsNull() || (piece.fills && piece.inAir)) return {};
    if (IsRound(what) && StandsWithin(rim, size, edgeFaces)) return {};
    // The block ends where the face does, and the ball rolls on over the next.
    if (IsRound(what))
      for (const auto& se : rim.edges)
        if (TurnsBeside(rim.face, se.edge, size, 0, edgeFaces)) return {};
    // A chamfer runs out of a side shorter than it.  A round doesn't: Fusion's
    // rests on that side's far edge (BevelThroughFace).
    if (IsRound(what) && piece.inAir) return {};
    piece.edges = rim.edges;
    pieces.push_back(piece);
  }
  return CutAway(body, pieces, size, what);
}

TopoDS_Shape FirstBevel(const std::vector<BevelWay>& ways,
                        const TopoDS_Shape& body,
                        const std::vector<SelectedEdge>& edges) {
  for (const auto& way : ways) {
    AsItWas was(body);
    try {
      // A fault in one way isn't the end of the others.
      OCC_CATCH_SIGNALS
      const TopoDS_Shape s = was.Made(way(body, edges));
      if (!s.IsNull()) return s;
    } catch (const std::exception&) { /* the next way */ }
  }
  return {};
}

double LengthOf(const std::vector<SelectedEdge>& edges) {
  double length = 0;
  for (const auto& se : edges) {
    GProp_GProps g;
    BRepGProp::LinearProperties(se.edge, g);
    length += g.Mass();
  }
  return length;
}

bool RunTogether(const TopoDS_Shape& body, const std::vector<SelectedEdge>& a,
                 const std::vector<SelectedEdge>& b, double size) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto oneFace = [&](const TopoDS_Edge& e, const TopoDS_Edge& f) {
    for (const TopoDS_Shape& s : edgeFaces.FindFromKey(e))
      for (const TopoDS_Shape& t : edgeFaces.FindFromKey(f))
        if (s.IsSame(t)) return true;
    return false;
  };
  for (const auto& se : a)
    for (const auto& other : b) {
      if (!oneFace(se.edge, other.edge)) continue;
      const BRepAdaptor_Curve c(se.edge);
      for (const double t : {0.25, 0.5, 0.75}) {
        BRepExtrema_DistShapeShape gap(
            BRepBuilderAPI_MakeVertex(c.Value(c.FirstParameter() * (1 - t) +
                                              c.LastParameter() * t))
                .Vertex(),
            other.edge);
        // Exactly two apart they only touch.
        if (gap.IsDone() && gap.Value() < 2 * size * (1 - 1e-6)) return true;
      }
    }
  return false;
}

double BevelSlack(const TopoDS_Shape& body, double whole, double piece,
                  double area) {
  return 2e-4 * piece + 2e-7 * whole +
         std::min(Loosest(body) * area, 2e-3 * piece);
}

// What of `s` lies within a few bevels' width of the edges.
static TopoDS_Shape Around(const TopoDS_Shape& s,
                           const std::vector<SelectedEdge>& edges,
                           double size) {
  Bnd_Box box;
  for (const auto& se : edges) BRepBndLib::Add(se.edge, box);
  // An odd width, so the box's sides miss the body's own faces.
  box.Enlarge(3.137 * size);
  return BRepAlgoAPI_Common(
             s, BRepPrimAPI_MakeBox(box.CornerMin(), box.CornerMax()).Shape(),
             CancelRange())
      .Shape();
}

// Whether three of the picks meet at a point.  A round's corner there is a
// piece of ball, which none of the three has by itself.
static bool ThreeMeet(const std::vector<SelectedEdge>& picked) {
  TopTools_IndexedDataMapOfShapeListOfShape at;
  for (const auto& se : picked)
    TopExp::MapShapesAndUniqueAncestors(se.edge, TopAbs_VERTEX, TopAbs_EDGE, at);
  for (int i = 1; i <= at.Extent(); i++)
    if (at(i).Extent() > 2) return true;
  return false;
}

// Whether a round along the edge has one section all along: a straight edge,
// each face beside it flat or a cylinder lying the same way.
static bool RunsStraight(const TopoDS_Edge& edge,
                         const TopTools_ListOfShape& faces) {
  const BRepAdaptor_Curve c(edge);
  if (c.GetType() != GeomAbs_Line) return false;
  for (const TopoDS_Shape& f : faces) {
    const BRepAdaptor_Surface s(TopoDS::Face(f));
    if (s.GetType() != GeomAbs_Plane &&
        !(s.GetType() == GeomAbs_Cylinder &&
          s.Cylinder().Axis().Direction().IsParallel(c.Line().Direction(), 1e-9)))
      return false;
  }
  return true;
}

// Two rounds each stop where they meet at an inside corner, and leave a nub of
// the body between them; Fusion's run on until they meet.  `nub` stays null
// when the corner has none.  False when it has one that can't be made.
static bool NubBetween(const TopoDS_Shape& body, const Piece& a, const Piece& b,
                       const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces,
                       double r, TopoDS_Shape& nub) {
  const TopoDS_Edge edges[2] = {a.edges[0].edge, b.edges[0].edge};
  TopoDS_Vertex v;
  if (!TopExp::CommonVertex(edges[0], edges[1], v)) return true;
  if (AngleAt(edges[0], edges[1], v) > M_PI - 0.01) return true;
  const gp_Pnt at = BRep_Tool::Pnt(v);
  gp_Vec away[2], out(0, 0, 0);
  for (int i = 0; i < 2; i++) {
    const BRepAdaptor_Curve c(edges[i]);
    TopoDS_Vertex v0, v1;
    TopExp::Vertices(edges[i], v0, v1);
    const bool first = v0.IsSame(v);
    const double u = first ? c.FirstParameter() : c.LastParameter();
    gp_Pnt p;
    c.D1(u, p, away[i]);
    if (!first) away[i].Reverse();
    away[i].Normalize();
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(edges[i]))
      out += NormalAt(edges[i], TopoDS::Face(f), u);
  }
  // Only at an inside corner does the body lie on past both edges.
  BRepClass3d_SolidClassifier solid(
      body,
      at.Translated((away[0] + away[1]).Normalized() * (-0.02 * r) -
                    out * (0.002 * r)),
      1e-7);
  if (solid.State() != TopAbs_IN) return true;
  // Each round slid along its edge until its middle is at the corner.
  TopoDS_Shape on[2];
  for (int i = 0; i < 2; i++) {
    const double half = LengthOf((i ? b : a).edges) / 2;
    if (!RunsStraight(edges[i], edgeFaces.FindFromKey(edges[i])) ||
        half < 4 * r)
      return false;
    gp_Trsf slide;
    slide.SetTranslation(away[i] * -half);
    on[i] = BRepBuilderAPI_Transform((i ? b : a).shape, slide, true).Shape();
  }
  nub = BRepAlgoAPI_Common(
            body, BRepAlgoAPI_Common(on[0], on[1], CancelRange()).Shape(),
            CancelRange())
            .Shape();
  return !nub.IsNull() && AdaptiveVolume(nub, 1e-6) > 0;
}

TopoDS_Shape BevelApart(const TopoDS_Shape& body,
                        const std::vector<SelectedEdge>& picked, double size,
                        const char* what, const std::vector<BevelWay>& ways,
                        bool eachEdge) {
  std::vector<std::vector<SelectedEdge>> chains;
  if (!eachEdge)
    chains = ChainsOf(picked);
  else if (picked.size() <= 12 && !ThreeMeet(picked))
    for (const auto& se : picked) chains.push_back({se});
  // A stand's 170 picked splines hadn't been cut after over four minutes.
  if (chains.size() < 2 || picked.size() > 100) return {};
  // Two edges that meet are one round with a mitre, however short they are.
  auto meet = [](const TopoDS_Edge& a, const TopoDS_Edge& b) {
    TopoDS_Vertex v;
    return TopExp::CommonVertex(a, b, v);
  };
  for (size_t i = 1; IsRound(what) && i < chains.size(); i++)
    for (size_t j = 0; j < i; j++)
      if (!(eachEdge && meet(chains[i][0].edge, chains[j][0].edge)) &&
          RunTogether(body, chains[i], chains[j], size)) return {};
  const double whole = AdaptiveVolume(body, 1e-3);
  std::vector<Piece> pieces;
  // All of them before any is cut out, so one that can't be made ends it soon.
  std::vector<TopoDS_Shape> alone;
  for (const auto& chain : chains) {
    alone.push_back(FirstBevel(ways, body, chain));
    if (alone.back().IsNull()) return {};
  }
  for (size_t i = 0; i < chains.size(); i++) {
    const std::vector<SelectedEdge>& chain = chains[i];
    const TopoDS_Shape& one = alone[i];
    Piece piece;
    piece.edges = chain;
    // Two bodies alike but for a sliver can come out of a cut as the first one
    // whole (a vent plate with rounds on six of its edges); in a box round the
    // bevel there is little left to be alike.
    for (const bool boxed : {false, true}) {
      BRepAlgoAPI_Cut off(boxed ? Around(body, chain, size) : body,
                          boxed ? Around(one, chain, size) : one,
                          CancelRange());
      if (!off.IsDone() || off.Shape().IsNull()) continue;
      // A bevel that fills a corner in has taken nothing off.
      const double all = AdaptiveVolume(off.Shape(), 1e-6);
      if (all > 0 &&
          std::abs(VolumeLost(body, one, 1e-6) - all) <=
              BevelSlack(one, whole, all, 2 * size * LengthOf(chain))) {
        piece.shape = off.Shape();
        break;
      }
    }
    if (piece.shape.IsNull()) return {};
    pieces.push_back(piece);
  }
  if (eachEdge) {
    TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
    TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
    for (size_t i = 1; i < chains.size(); i++)
      for (size_t j = 0; j < i; j++) {
        Piece nub;
        if (!NubBetween(body, pieces[i], pieces[j], edgeFaces, size, nub.shape))
          return {};
        if (!nub.shape.IsNull()) pieces.push_back(nub);
      }
  }
  return CutAway(body, pieces, size, what);
}

}  // namespace occ
