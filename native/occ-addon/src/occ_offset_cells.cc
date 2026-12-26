// Offset Faces where BRepOffset gives up: what the offset takes away, put
// together from the pieces the faces' surfaces cut the body into.
//
// BRepOffset rebuilds every face of the body and has to meet each of them
// again.  Only the material between the faces and where they end up changes,
// and it is bounded by surfaces that are there already: the body's own beside
// an outside edge, and at an inside one the neighbour's run on.  So the space
// round the faces is cut up by those and by the moved surfaces, and the pieces
// that can be reached from the faces without crossing either are the ones the
// offset takes.  Pulling out is the same done to the space the body leaves.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepAlgoAPI_Splitter.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepOffset.hxx>
#include <BRepTopAdaptor_FClass2d.hxx>
#include <Bnd_Box.hxx>
#include <ElSLib.hxx>
#include <GeomConvert.hxx>
#include <GeomLib.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <GeomAdaptor_Surface.hxx>
#include <Geom_BSplineSurface.hxx>
#include <Geom_RectangularTrimmedSurface.hxx>

namespace occ {

namespace {

Handle(Geom_Surface) Whole(Handle(Geom_Surface) s) {
  for (;;) {
    const Handle(Geom_RectangularTrimmedSurface) t =
        Handle(Geom_RectangularTrimmedSurface)::DownCast(s);
    if (t.IsNull()) return s;
    s = t->BasisSurface();
  }
}

bool Elementary(const Handle(Geom_Surface)& s) {
  switch (GeomAdaptor_Surface(s).GetType()) {
    case GeomAbs_Plane:
    case GeomAbs_Cylinder:
    case GeomAbs_Cone:
    case GeomAbs_Sphere:
    case GeomAbs_Torus:
      return true;
    default:
      return false;
  }
}

// The surface a face lies on, run on past its edges by `by`: an elementary
// one does that by itself, and a freeform one is carried on along its
// tangents, which is how BRepOffset extends it.
Handle(Geom_Surface) RunOn(const TopoDS_Face& f, double by) {
  const Handle(Geom_Surface) s = Whole(BRep_Tool::Surface(f));
  if (Elementary(s)) return s;
  double u0, u1, v0, v1, a0, a1, b0, b1;
  BRepTools::UVBounds(f, u0, u1, v0, v1);
  s->Bounds(a0, a1, b0, b1);
  if (!s->IsUPeriodic()) u0 = std::max(u0, a0), u1 = std::min(u1, a1);
  if (!s->IsVPeriodic()) v0 = std::max(v0, b0), v1 = std::min(v1, b1);
  try {
    const Handle(Geom_BSplineSurface) b = GeomConvert::SurfaceToBSplineSurface(
        new Geom_RectangularTrimmedSurface(s, u0, u1, v0, v1));
    if (b.IsNull()) return {};
    const bool uClosed = b->IsUClosed(), vClosed = b->IsVClosed();
    Handle(Geom_BoundedSurface) out = b;
    for (const bool after : {false, true}) {
      if (!vClosed) GeomLib::ExtendSurfByLength(out, by, 1, false, after);
      if (!uClosed) GeomLib::ExtendSurfByLength(out, by, 1, true, after);
    }
    return out;
  } catch (const Standard_Failure&) {
    return {};
  }
}

double Off(const Handle(Geom_Surface)& s, const gp_Pnt& p) {
  const GeomAdaptor_Surface a(s);
  switch (a.GetType()) {
    case GeomAbs_Plane:
      return a.Plane().Distance(p);
    case GeomAbs_Cylinder:
      return std::abs(gp_Lin(a.Cylinder().Axis()).Distance(p) -
                      a.Cylinder().Radius());
    case GeomAbs_Sphere:
      return std::abs(a.Sphere().Location().Distance(p) - a.Sphere().Radius());
    default: {
      GeomAPI_ProjectPointOnSurf on(p, s);
      return on.NbPoints() ? on.LowerDistance() : 1e100;
    }
  }
}

// `s` as a face right across the box, or as far as it goes.
TopoDS_Face Across(const Handle(Geom_Surface)& s, const Bnd_Box& box) {
  const gp_Pnt a = box.CornerMin(), b = box.CornerMax();
  const gp_Pnt mid((a.XYZ() + b.XYZ()) / 2);
  const double reach = 0.6 * a.Distance(b);
  const GeomAdaptor_Surface g(s);
  double u, v;
  if (g.GetType() == GeomAbs_Plane) {
    ElSLib::Parameters(g.Plane(), mid, u, v);
    return BRepBuilderAPI_MakeFace(s, u - reach, u + reach, v - reach,
                                   v + reach, 1e-7);
  }
  if (g.GetType() == GeomAbs_Cylinder) {
    ElSLib::Parameters(g.Cylinder(), mid, u, v);
    return BRepBuilderAPI_MakeFace(s, 0, 2 * M_PI, v - reach, v + reach, 1e-7);
  }
  if (g.GetType() == GeomAbs_Cone) {
    const gp_Cone cone = g.Cone();
    ElSLib::Parameters(cone, mid, u, v);
    // Up to the point: past it is another cone.
    const double tip = -cone.RefRadius() / std::sin(cone.SemiAngle());
    double lo = v - 2 * reach, hi = v + 2 * reach;
    if (cone.SemiAngle() > 0)
      lo = std::max(lo, tip);
    else
      hi = std::min(hi, tip);
    if (hi - lo < 1e-6) return {};
    return BRepBuilderAPI_MakeFace(s, 0, 2 * M_PI, lo, hi, 1e-7);
  }
  return BRepBuilderAPI_MakeFace(s, 1e-7);
}

// A point inside a face.
bool Within(const TopoDS_Face& f, gp_Pnt& p) {
  double u0, u1, v0, v1;
  BRepTools::UVBounds(f, u0, u1, v0, v1);
  const BRepAdaptor_Surface s(f, false);
  const BRepTopAdaptor_FClass2d in(f, 1e-9);
  for (const int n : {2, 3, 5, 9, 17, 41})
    for (int i = 1; i < n; i++)
      for (int j = 1; j < n; j++) {
        const gp_Pnt2d uv(u0 + (u1 - u0) * i / n, v0 + (v1 - v0) * j / n);
        if (in.Perform(uv) == TopAbs_IN) {
          p = s.Value(uv.X(), uv.Y());
          return true;
        }
      }
  return false;
}

bool OnFace(const TopoDS_Face& f, const gp_Pnt& p) {
  if (Off(Whole(BRep_Tool::Surface(f)), p) > 2e-5) return false;
  BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(p).Vertex(), f);
  return d.IsDone() && d.Value() < 2e-5;
}

// Which way the edge between two faces turns: -1 an inside corner somewhere
// along it, 1 an outside one, 0 neither.
int Turns(const TopoDS_Face& f, const TopoDS_Edge& edge, const TopoDS_Face& g) {
  TopoDS_Edge e;
  for (TopExp_Explorer ex(f, TopAbs_EDGE); ex.More(); ex.Next())
    if (ex.Current().IsSame(edge)) e = TopoDS::Edge(ex.Current());
  const BRepAdaptor_Curve c(e);
  int turns = 0;
  for (const double t : {0.02, 0.25, 0.5, 0.75, 0.98}) {
    gp_Dir a, b;
    if (!NormalAlongEdge(f, e, t, a) || !NormalAlongEdge(g, e, t, b)) continue;
    gp_Pnt p;
    gp_Vec d;
    c.D1(c.FirstParameter() + (c.LastParameter() - c.FirstParameter()) * t, p,
         d);
    if (d.Magnitude() < 1e-12) continue;
    if (e.Orientation() == TopAbs_REVERSED) d.Reverse();
    const double lean =
        gp_Vec(b).Dot(gp_Vec(a).Crossed(d)) / d.Magnitude();
    if (lean > 1e-6) return -1;
    if (lean < -1e-6) turns = 1;
  }
  return turns;
}

// The pieces an offset takes, or adds; none when they can't be told.
std::vector<TopoDS_Shape> OffsetCells(const TopoDS_Shape& body,
                                      const std::vector<TopoDS_Face>& faces,
                                      double distance) {
  const bool pull = distance > 0;
  const double d = std::abs(distance);
  TopTools_IndexedMapOfShape moving;
  for (const auto& f : faces) moving.Add(f);
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);

  Bnd_Box box;
  for (const auto& f : faces) BRepBndLib::AddOptimal(f, box, false, false);
  // Room for the faces to spread as they move; odd, to miss the body's own.
  box.Enlarge(6.137 * d + 0.00317);

  // Surfaces the pieces are cut along: those not to be crossed (where the
  // faces end up, and neighbours run on), and the faces' own.
  std::vector<Handle(Geom_Surface)> walls, own, ends;
  std::vector<TopoDS_Face> beside;
  TopTools_ListOfShape knives;
  auto add = [&](const Handle(Geom_Surface)& s,
                 std::vector<Handle(Geom_Surface)>& to) {
    if (s.IsNull()) return false;
    const TopoDS_Face k = Across(s, box);
    if (k.IsNull()) return false;
    gp_Pnt p[3];
    const BRepAdaptor_Surface at(k);
    double u0, u1, v0, v1;
    BRepTools::UVBounds(k, u0, u1, v0, v1);
    for (int i = 0; i < 3; i++)
      p[i] = at.Value(u0 + (u1 - u0) * (0.31 + 0.17 * i),
                      v0 + (v1 - v0) * (0.63 - 0.21 * i * i));
    for (const auto& o : to)
      if (Off(o, p[0]) < 1e-6 && Off(o, p[1]) < 1e-6 && Off(o, p[2]) < 1e-6)
        return true;
    to.push_back(s);
    knives.Append(k);
    return true;
  };
  for (const auto& f : faces) {
    const Handle(Geom_Surface) s = Whole(BRep_Tool::Surface(f));
    // Moving a freeform face this way took half a minute on a thread's flank
    // and never came to anything.
    if (!Elementary(s) || !add(s, own)) return {};
    BRepOffset_Status status;
    const Handle(Geom_Surface) moved = BRepOffset::Surface(
        s, f.Orientation() == TopAbs_REVERSED ? -distance : distance, status);
    if (moved.IsNull() || status != BRepOffset_Good || !add(moved, walls))
      return {};
    ends.push_back(moved);
    for (TopExp_Explorer ex(f, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge e = TopoDS::Edge(ex.Current());
      if (BRep_Tool::Degenerated(e)) continue;
      for (const TopoDS_Shape& g : edgeFaces.FindFromKey(e)) {
        if (moving.Contains(g)) continue;
        const TopoDS_Face face = TopoDS::Face(g);
        beside.push_back(face);
        // A sloping face that may be a chamfer goes along with its corner in
        // Fusion, and a cone nearly always is one.
        if (BRepAdaptor_Surface(face, false).GetType() == GeomAbs_Cone)
          return {};
        gp_Dir out, lean;
        if (BRepAdaptor_Surface(f, false).GetType() == GeomAbs_Plane &&
            NormalAlongEdge(f, e, 0.5, out) &&
            NormalAlongEdge(face, e, 0.5, lean) &&
            std::abs(out.Dot(lean)) > 1e-6 &&
            CouldBeChamfer(face, e, out, edgeFaces))
          return {};
        const int turns = Turns(f, e, face);
        // A face running smoothly on is a fillet, and Fusion rolls it along.
        if (turns == 0) return {};
        if (turns == (pull ? 1 : -1) &&
            !add(RunOn(face, 12 * d), walls))
          return {};
      }
    }
  }

  const TopoDS_Shape room =
      BRepPrimAPI_MakeBox(box.CornerMin(), box.CornerMax()).Shape();
  // On copies: a boolean widens the tolerances of what it is given.
  const TopoDS_Shape solid = BRepBuilderAPI_Copy(body).Shape();
  const TopoDS_Shape space =
      pull ? BRepAlgoAPI_Cut(room, solid, CancelRange()).Shape()
           : BRepAlgoAPI_Common(solid, room, CancelRange()).Shape();
  if (space.IsNull()) return {};
  BRepAlgoAPI_Splitter split;
  TopTools_ListOfShape args;
  args.Append(space);
  split.SetArguments(args);
  split.SetTools(knives);
  split.Build(CancelRange());
  if (!split.IsDone() || split.HasErrors()) return {};

  std::vector<TopoDS_Shape> cells;
  for (TopExp_Explorer ex(split.Shape(), TopAbs_SOLID); ex.More(); ex.Next())
    cells.push_back(ex.Current());
  if (cells.empty() || cells.size() > 2000) return {};
  TopTools_IndexedDataMapOfShapeListOfShape faceCells;
  for (const auto& c : cells)
    for (TopExp_Explorer ex(c, TopAbs_FACE); ex.More(); ex.Next()) {
      if (!faceCells.Contains(ex.Current()))
        faceCells.Add(ex.Current(), TopTools_ListOfShape());
      faceCells.ChangeFromKey(ex.Current()).Append(c);
    }
  auto onAny = [](const std::vector<Handle(Geom_Surface)>& of,
                  const gp_Pnt& p) {
    for (const auto& s : of)
      if (Off(s, p) < 2e-6) return true;
    return false;
  };
  // Outside faces of the pieces: 1 on a moving face, 2 on one beside, 0 else.
  std::vector<int> skin(faceCells.Extent() + 1, -1);
  std::vector<gp_Pnt> at(faceCells.Extent() + 1);
  auto skinOf = [&](int k) {
    if (skin[k] >= 0) return skin[k];
    if (!Within(TopoDS::Face(faceCells.FindKey(k)), at[k])) return skin[k] = 0;
    for (const auto& f : faces)
      if (OnFace(f, at[k])) return skin[k] = 1;
    for (const auto& f : beside)
      if (OnFace(f, at[k])) return skin[k] = 2;
    return skin[k] = 0;
  };
  auto area = [](const TopoDS_Shape& f) {
    GProp_GProps g;
    BRepGProp::SurfaceProperties(f, g);
    return g.Mass();
  };
  double ownArea = 0, reached = 0;
  for (const auto& f : faces) ownArea += area(f);
  TopTools_IndexedMapOfShape taken;
  for (int k = 1; k <= faceCells.Extent(); k++)
    if (faceCells(k).Extent() == 1 && skinOf(k) == 1)
      taken.Add(faceCells(k).First());
  for (int i = 1; i <= taken.Extent(); i++) {
    const TopoDS_Shape cell = taken(i);
    for (TopExp_Explorer ex(cell, TopAbs_FACE); ex.More(); ex.Next()) {
      const int k = faceCells.FindIndex(ex.Current());
      if (faceCells(k).Extent() == 1) {
        if (skinOf(k) == 0) reached += area(ex.Current());
        continue;
      }
      gp_Pnt p;
      if (!Within(TopoDS::Face(ex.Current()), p)) return {};
      if (!onAny(walls, p))
        for (const TopoDS_Shape& c : faceCells(k)) taken.Add(c);
    }
  }
  // Reaching a face that isn't beside them, the offset changes more of the
  // body than their edges.  Clipping one at a corner is no more than Fusion
  // does; on a harness box, where they came to a sixth of the moved face's
  // area, Fusion took only what the face itself sweeps.
  if (reached > 0.01 * ownArea) return {};
  // Where one face ends up can run on through what another one sweeps: a tool
  // holder's slot across a bore left a sliver of the bore's ring behind it.
  for (int i = 1; i <= taken.Extent(); i++)
    for (TopExp_Explorer ex(taken(i), TopAbs_FACE); ex.More(); ex.Next()) {
      const auto& both = faceCells.FindFromKey(ex.Current());
      gp_Pnt p;
      if (both.Extent() < 2 ||
          (taken.Contains(both.First()) && taken.Contains(both.Last())) ||
          !Within(TopoDS::Face(ex.Current()), p) || !onAny(ends, p))
        continue;
      const TopoDS_Vertex v = BRepBuilderAPI_MakeVertex(p);
      for (const auto& f : faces)
        if (BRepExtrema_DistShapeShape(v, f).Value() < d - 2e-5) return {};
    }
  std::vector<TopoDS_Shape> out;
  for (int i = 1; i <= taken.Extent(); i++) out.push_back(taken(i));
  return out;
}

// How much material `after` has lost of `before` inside `room`, not a number
// when that can't be cut out.  Taken over a whole body the difference drowns
// in how well its volume can be worked out: a speaker's back lost what it
// should to 1e-5 and measured 0.3% short.
double LostWithin(const Bnd_Box& room, const TopoDS_Shape& before,
                  const TopoDS_Shape& after, double want) {
  const gp_Pnt a = room.CornerMin(), b = room.CornerMax();
  const TopoDS_Shape box = BRepPrimAPI_MakeBox(a, b).Shape();
  // Sure of `want` to 1e-4 of it.
  const double eps = std::min(
      1e-4, 1e-4 * want /
                ((b.X() - a.X()) * (b.Y() - a.Y()) * (b.Z() - a.Z())));
  double v[2];
  for (const int k : {0, 1}) {
    BRepAlgoAPI_Common in(BRepBuilderAPI_Copy(k ? after : before).Shape(), box,
                          CancelRange());
    v[k] = in.IsDone() && !in.Shape().IsNull()
               ? std::abs(AdaptiveVolume(in.Shape(), eps))
               : 0;
    if (v[k] == 0) return std::nan("");
  }
  return v[0] - v[1];
}

}  // namespace

// The faces offset by taking away, or adding, those pieces; null when they
// can't be told or the boolean didn't move just them.
TopoDS_Shape OffsetByCells(const TopoDS_Shape& body,
                           const std::vector<TopoDS_Face>& faces,
                           double distance) {
  const std::vector<TopoDS_Shape> cells = OffsetCells(body, faces, distance);
  if (cells.empty()) return {};
  double want = 0;
  Bnd_Box room;
  TopTools_ListOfShape args, tools;
  args.Append(BRepBuilderAPI_Copy(body).Shape());
  for (const auto& c : cells) {
    want += std::abs(AdaptiveVolume(c, 1e-7));
    BRepBndLib::AddOptimal(c, room, false, false);
    tools.Append(BRepBuilderAPI_Copy(c).Shape());
  }
  const double whole = std::abs(AdaptiveVolume(body, 1e-4));
  for (const double fuzzy : {0.0, 1e-5}) {
    BRepAlgoAPI_Cut cut;
    BRepAlgoAPI_Fuse fuse;
    BRepAlgoAPI_BooleanOperation& op =
        distance > 0 ? static_cast<BRepAlgoAPI_BooleanOperation&>(fuse) : cut;
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(fuzzy);
    op.Build(CancelRange());
    if (!op.IsDone() || op.Shape().IsNull()) continue;
    const double moved = distance > 0 ? VolumeLost(op.Shape(), body, 1e-7)
                                      : VolumeLost(body, op.Shape(), 1e-7);
    if (std::abs(moved - want) > 1e-3 * want + 2e-7 * whole) {
      // Nothing much elsewhere, and just the pieces here.
      if (std::abs(moved - want) > 0.05 * want + 1e-6 * whole) continue;
      bool same = false;
      for (const double more : {0.01137, 0.02371}) {
        Bnd_Box wider = room;
        wider.Enlarge(more);
        const double lost = LostWithin(wider, body, op.Shape(), want) *
                            (distance > 0 ? -1 : 1);
        if (std::abs(lost - want) <= 1e-3 * want) same = true;
        if (same) break;
      }
      if (!same) continue;
    }
    TopoDS_Shape result = op.Shape();
    try {
      const TopoDS_Shape merged =
          UnifyWithinATurn(BRepBuilderAPI_Copy(result).Shape()).shape;
      if (BRepCheck_Analyzer(merged).IsValid()) result = merged;
    } catch (const std::exception&) { /* unmerged will do */ }
    if (BRepCheck_Analyzer(result).IsValid()) return result;
  }
  return {};
}

}  // namespace occ
