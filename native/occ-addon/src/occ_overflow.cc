// A round wider than a face beside its edge is tall, where that face isn't
// one BevelThroughFace can build on: a tape dispenser rounds the tops of its
// 0.375 mm embosses, their ends curved, by 0.4 mm.  OCC refuses it.  Built
// here as if the face carried on past its far edge, and cut off where it meets
// the face beyond (the base).  Fusion's round rests on that far edge instead,
// so this is right only where the two are the same to a micron (kOffFusion).
#include "occ_core.h"
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Lin.hxx>

namespace occ {

namespace {

// The surface a group of rounds overflows onto, and how far past it they run.
struct Base {
  GeomAbs_SurfaceType type;
  gp_Pln pln;
  gp_Cylinder cyl;
  std::vector<TopoDS_Face> faces;
  std::vector<TopoDS_Edge> edges;
  double reach = 0;
};

// How far, at most, a round run past a face's far edge may miss that edge, in
// scene units: 1 um.  0.78 um on the dispenser's reliefs.
constexpr double kOffFusion = 1e-4;

bool Touch(const TopoDS_Edge& a, const TopoDS_Edge& b) {
  TopoDS_Vertex a0, a1, b0, b1;
  TopExp::Vertices(a, a0, a1);
  TopExp::Vertices(b, b0, b1);
  return a0.IsSame(b0) || a0.IsSame(b1) || a1.IsSame(b0) || a1.IsSame(b1);
}

bool OnSurface(const BRepAdaptor_Surface& s, const Base& b) {
  if (s.GetType() != b.type) return false;
  if (b.type == GeomAbs_Plane) {
    const gp_Pln p = s.Plane();
    return p.Axis().IsParallel(b.pln.Axis(), 1e-9) &&
           b.pln.Distance(p.Location()) < 1e-7;
  }
  const gp_Cylinder c = s.Cylinder();
  return c.Axis().IsParallel(b.cyl.Axis(), 1e-9) &&
         gp_Lin(b.cyl.Axis()).Distance(c.Location()) < 1e-7 &&
         std::abs(c.Radius() - b.cyl.Radius()) < 1e-7;
}

gp_Pnt EdgeMiddle(const TopoDS_Edge& e) {
  BRepAdaptor_Curve c(e);
  return c.Value((c.FirstParameter() + c.LastParameter()) / 2);
}

// The edge of `shape` lying where `e` lay: an earlier pass rebuilt the body,
// and an edge it didn't touch is still there, as another object.
TopoDS_Edge Refound(const TopoDS_Shape& shape, const TopoDS_Edge& e) {
  TopoDS_Vertex v0, v1;
  TopExp::Vertices(e, v0, v1);
  const gp_Pnt p0 = BRep_Tool::Pnt(v0), p1 = BRep_Tool::Pnt(v1),
               m = EdgeMiddle(e);
  TopTools_IndexedMapOfShape all;
  TopExp::MapShapes(shape, TopAbs_EDGE, all);
  for (int i = 1; i <= all.Extent(); ++i) {
    const TopoDS_Edge g = TopoDS::Edge(all(i));
    TopoDS_Vertex w0, w1;
    TopExp::Vertices(g, w0, w1);
    if (w0.IsNull() || w1.IsNull()) continue;
    const gp_Pnt q0 = BRep_Tool::Pnt(w0), q1 = BRep_Tool::Pnt(w1);
    const bool ends = (q0.Distance(p0) < 1e-6 && q1.Distance(p1) < 1e-6) ||
                      (q0.Distance(p1) < 1e-6 && q1.Distance(p0) < 1e-6);
    if (ends && EdgeMiddle(g).Distance(m) < 1e-6) return g;
  }
  return {};
}

// A point on `face` and its outward normal there.  The middle of its
// parameters can lie in a hole -- a base wall's middle in one of the reliefs
// standing on it -- so a grid of them is tried until one is on the face.
bool OnFace(const TopoDS_Face& face, gp_Pnt* p, gp_Vec* n) {
  BRepAdaptor_Surface s(face, false);
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  for (int k = 0; k < 81; ++k) {
    // The middle first, then outward through a 9 x 9 grid.
    const int i = 4 + ((k % 9) % 2 ? -(k % 9 + 1) / 2 : (k % 9) / 2);
    const int j = 4 + ((k / 9) % 2 ? -(k / 9 + 1) / 2 : (k / 9) / 2);
    const double u = u0 + (u1 - u0) * (i + 0.5) / 9,
                 v = v0 + (v1 - v0) * (j + 0.5) / 9;
    BRepClass_FaceClassifier in(face, gp_Pnt2d(u, v), 1e-9);
    if (in.State() != TopAbs_IN) continue;
    gp_Vec du, dv;
    s.D1(u, v, *p, du, dv);
    *n = du.Crossed(dv);
    if (n->Magnitude() < 1e-12) continue;
    if (face.Orientation() == TopAbs_REVERSED) n->Reverse();
    n->Normalize();
    return true;
  }
  return false;
}

// Sorts `edges` into those that run over a face beside them, by the plane or
// cylinder they run onto, and the rest (`plain`).  False when an edge runs
// onto anything else, or onto two surfaces.
bool Overflows(const TopoDS_Shape& shape, const std::vector<TopoDS_Edge>& edges,
               double r, std::vector<Base>* bases,
               std::vector<TopoDS_Edge>* plain) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& e : edges) {
    const int k = edgeFaces.FindIndex(e);
    if (k == 0) return false;
    int into = -1;
    double reach = 0;
    for (const auto& sf : edgeFaces(k)) {
      for (TopExp_Explorer x(sf, TopAbs_EDGE); x.More(); x.Next()) {
        const TopoDS_Edge g = TopoDS::Edge(x.Current());
        if (g.IsSame(e) || BRep_Tool::Degenerated(g) || Touch(e, g)) continue;
        BRepExtrema_DistShapeShape dist(e, g);
        if (!dist.IsDone() || dist.Value() >= r) continue;
        reach = std::max(reach, r - dist.Value());
        for (const auto& bf : edgeFaces(edgeFaces.FindIndex(g))) {
          if (bf.IsSame(sf)) continue;
          BRepAdaptor_Surface s(TopoDS::Face(bf), false);
          int at = -1;
          for (size_t i = 0; i < bases->size(); ++i)
            if (OnSurface(s, (*bases)[i])) at = (int)i;
          if (at < 0) {
            if (s.GetType() != GeomAbs_Plane &&
                s.GetType() != GeomAbs_Cylinder)
              return false;
            Base b;
            b.type = s.GetType();
            if (b.type == GeomAbs_Plane)
              b.pln = s.Plane();
            else
              b.cyl = s.Cylinder();
            bases->push_back(b);
            at = (int)bases->size() - 1;
          }
          if (into >= 0 && into != at) return false;
          into = at;
          bool seen = false;
          for (const auto& f : (*bases)[at].faces) seen = seen || f.IsSame(bf);
          if (!seen) (*bases)[at].faces.push_back(TopoDS::Face(bf));
        }
      }
    }
    if (into < 0) {
      plain->push_back(e);
    } else {
      if (r - std::sqrt(r * r - reach * reach) > kOffFusion) return false;
      (*bases)[into].edges.push_back(e);
      (*bases)[into].reach = std::max((*bases)[into].reach, reach);
    }
  }
  return true;
}

// The rounds of `base.edges`, run over onto `base`: the body made taller by a
// slab cut away under the base (its faces thickened inward, so the sides
// above run on down through it), rounded, and everything of the body on the
// base's far side put back, which trims each round where it crosses the base.
TopoDS_Shape Onto(const TopoDS_Shape& body, const Base& base, double r,
                  double fuzzy) {
  gp_Pnt p0;
  gp_Vec out;
  if (!OnFace(base.faces[0], &p0, &out)) return {};
  Bnd_Box box;
  BRepBndLib::Add(body, box);
  double x0, y0, z0, x1, y1, z1;
  box.Get(x0, y0, z0, x1, y1, z1);
  const double D = gp_Pnt(x0, y0, z0).Distance(gp_Pnt(x1, y1, z1)) + 1.0;
  const gp_Pnt mid((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  // The base's far side, where the body's material is.
  TopoDS_Shape below;
  if (base.type == GeomAbs_Plane) {
    const gp_Dir n(-out);
    const gp_Ax3 fr(p0, n);
    const gp_Pnt corner = p0.Translated(gp_Vec(fr.XDirection()) * -D +
                                        gp_Vec(fr.YDirection()) * -D);
    below = BRepPrimAPI_MakeBox(gp_Ax2(corner, n, fr.XDirection()), 2 * D,
                                2 * D, D)
                .Shape();
  } else {
    const gp_Dir ax = base.cyl.Axis().Direction();
    const gp_Pnt on = base.cyl.Location();
    const gp_Pnt start =
        on.Translated(gp_Vec(ax) * (gp_Vec(on, mid).Dot(gp_Vec(ax)) - D));
    const TopoDS_Shape solid =
        BRepPrimAPI_MakeCylinder(gp_Ax2(start, ax), base.cyl.Radius(), 2 * D)
            .Shape();
    const gp_Vec radial =
        gp_Vec(on, p0) - gp_Vec(ax) * gp_Vec(on, p0).Dot(gp_Vec(ax));
    if (radial.Dot(out) > 0) {
      below = solid;
    } else {
      const gp_Pnt lo = mid.Translated(gp_Vec(-D, -D, -D));
      below = BRepAlgoAPI_Cut(
                  BRepPrimAPI_MakeBox(lo, 2 * D, 2 * D, 2 * D).Shape(), solid)
                  .Shape();
    }
  }
  // Putting the far side back would undo the round of an edge on it.
  for (const auto& e : base.edges) {
    BRepClass3d_SolidClassifier cls(below, EdgeMiddle(e), 1e-7);
    if (cls.State() != TopAbs_OUT) return {};
  }

  // Deep enough that each round's side meets the face running on down.
  const double depth = base.reach + r;
  TopTools_ListOfShape args, slabs;
  args.Append(body);
  for (const auto& b : base.faces) {
    gp_Pnt p;
    gp_Vec n;
    if (!OnFace(b, &p, &n)) return {};
    const gp_Pnt probe = p.Translated(n * -(depth / 2));
    TopoDS_Shape slab;
    for (const double d : {depth, -depth}) {
      BRepOffsetAPI_MakeThickSolid mk;
      mk.MakeThickSolidBySimple(b, d);
      if (!mk.IsDone()) continue;
      // The simple offset can hand its solid back inside out.
      TopoDS_Shape made = mk.Shape();
      GProp_GProps g;
      BRepGProp::VolumeProperties(made, g, 1e-7);
      if (g.Mass() < 0) made.Reverse();
      if (BRepClass3d_SolidClassifier(made, probe, 1e-7).State() ==
          TopAbs_IN) {
        slab = made;
        break;
      }
    }
    if (slab.IsNull()) return {};
    slabs.Append(slab);
  }
  BRepAlgoAPI_Cut lower;
  lower.SetArguments(args);
  lower.SetTools(slabs);
  lower.SetFuzzyValue(fuzzy);
  lower.Build(CancelRange());
  if (!lower.IsDone()) return {};
  // Each side and the wall the slab left under it are one face, so the
  // round can touch below where the side used to end: left as two, a band
  // round a cylinder came back from MakeFillet with half the body gone.
  TopoDS_Shape lowered = lower.Shape();
  try {
    ShapeUpgrade_UnifySameDomain unify(BRepBuilderAPI_Copy(lowered).Shape(),
                                       true, true, false);
    unify.Build();
    if (BRepCheck_Analyzer(unify.Shape()).IsValid()) lowered = unify.Shape();
  } catch (const Standard_Failure&) {
  }
  BRepFilletAPI_MakeFillet mk(lowered, ChFi3d_Rational);
  // Found by where they lie: the unify made every edge anew.
  for (const auto& e : base.edges) {
    const TopoDS_Edge g = Refound(lowered, e);
    if (g.IsNull()) return {};
    mk.Add(r, g);
  }
  mk.Build(CancelRange());
  if (!mk.IsDone()) return {};
  const TopoDS_Shape rounded = mk.Shape();

  BRepAlgoAPI_Common keep(body, below);
  keep.SetFuzzyValue(fuzzy);
  keep.Build(CancelRange());
  if (!keep.IsDone()) return {};
  BRepAlgoAPI_Fuse join(rounded, keep.Shape());
  join.SetFuzzyValue(fuzzy);
  join.Build(CancelRange());
  if (!join.IsDone()) return {};
  TopoDS_Shape result = join.Shape();
  // On a copy: the unifier rewrites the shape it is given.  And only when
  // it stays valid: on the dispenser's other half it merged the base with
  // the strips the trim leaves beside each relief and left 70 open edges.
  try {
    ShapeUpgrade_UnifySameDomain unify(BRepBuilderAPI_Copy(result).Shape(),
                                       true, true, false);
    unify.Build();
    if (BRepCheck_Analyzer(unify.Shape()).IsValid()) result = unify.Shape();
  } catch (const Standard_Failure&) {
  }
  // It can take off no more than the rounds took off the taller body, give or
  // take the tolerance it was joined with.
  GProp_GProps a, b, c, d;
  BRepGProp::VolumeProperties(body, a, 1e-7);
  BRepGProp::VolumeProperties(result, b, 1e-7);
  BRepGProp::VolumeProperties(lowered, c, 1e-7);
  BRepGProp::VolumeProperties(rounded, d, 1e-7);
  const double took = a.Mass() - b.Mass(), most = c.Mass() - d.Mass();
  double length = 0;
  for (const auto& e : base.edges)
    length += GCPnts_AbscissaPoint::Length(BRepAdaptor_Curve(e));
  if (!(took > 0) ||
      took > most + BevelSlack(result, a.Mass(), most, 2 * r * length))
    return {};
  return result;
}

}  // namespace

// The plain rounds first, then each surface's overflowing ones in turn, on
// the body the last pass left.  The groups must not meet: rounds built one
// after another meet differently at a shared corner than rounds built at once.
TopoDS_Shape FilletOverflow(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& edges, double r) {
  std::vector<Base> bases;
  std::vector<TopoDS_Edge> plain;
  if (!Overflows(body, edges, r, &bases, &plain) || bases.empty()) return {};
  std::vector<std::vector<TopoDS_Edge>> groups;
  if (!plain.empty()) groups.push_back(plain);
  for (const auto& b : bases) groups.push_back(b.edges);
  for (size_t i = 0; i < groups.size(); ++i)
    for (size_t j = i + 1; j < groups.size(); ++j)
      for (const auto& e : groups[i])
        for (const auto& g : groups[j])
          if (Touch(e, g)) return {};

  TopoDS_Shape cur = body;
  if (!plain.empty()) {
    BRepFilletAPI_MakeFillet mk(cur, ChFi3d_Rational);
    for (const auto& e : plain) mk.Add(r, e);
    mk.Build(CancelRange());
    if (!mk.IsDone()) return {};
    cur = mk.Shape();
  }
  for (const auto& b : bases) {
    std::vector<TopoDS_Edge> now;
    for (const auto& e : b.edges) {
      const TopoDS_Edge g = Refound(cur, e);
      if (g.IsNull()) return {};
      now.push_back(g);
    }
    // Found again on this pass's body, where the base's faces are new too.
    std::vector<Base> again;
    std::vector<TopoDS_Edge> none;
    if (!Overflows(cur, now, r, &again, &none) || again.size() != 1 ||
        !none.empty())
      return {};
    // A round that runs over by about the fuzz comes out better without it.
    TopoDS_Shape next = Onto(cur, again[0], r, 1e-5);
    if (next.IsNull()) next = Onto(cur, again[0], r, 0);
    if (next.IsNull()) return {};
    cur = next;
  }
  return cur;
}

}  // namespace occ
