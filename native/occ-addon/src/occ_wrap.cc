// An emboss relief wrapped EXACTLY onto a wall that is a straight extrusion
// of lines and arcs: the profile's loops laid out in wall coordinates -- s,
// the arc length along the wall's cross-section, and w, the height up its
// axis -- and raised between two offsets along the wall's normal.  Over an
// arc the relief's top is the cylinder the wall's own is offset to, over a
// line a plane, so a later push/pull or fillet can pick its faces as it
// would Fusion's.  The mesh wrap (embossGeometry.js) stays the fallback for
// any wall or profile this can't build.
#include "occ_core.h"
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepFill.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <Geom2dConvert.hxx>
#include <Geom2d_BSplineCurve.hxx>
#include <Geom2d_Line.hxx>
#include <Geom2d_TrimmedCurve.hxx>
#include <GeomAPI.hxx>
#include <Geom_Line.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <ShapeFix_Solid.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Compound.hxx>
#include <algorithm>
#include <cmath>
#include <map>
#include <vector>

namespace occ {
namespace {

// The wall's frame: a point (u, v) of its cross-section and height w is
// e1 u + e2 v + a w.
struct Wall {
  gp_Vec e1, e2, a;
  gp_Pnt At(double u, double v, double w) const {
    return gp_Pnt(gp_XYZ(0, 0, 0) + (e1 * u + e2 * v + a * w).XYZ());
  }
  gp_Vec Dir(double u, double v) const { return e1 * u + e2 * v; }
};

// One stretch of the cross-section, from arc length s0 to s1.  kind 1, an
// arc: centre (cu, cv), radius r, at angle phi0 + sigma (s - s0) / r, the
// outward normal kappa times the radial direction.  kind 2, a line: from
// (pu, pv) along (tu, tv), the outward normal (nu, nv).  The last number
// says which ends run on: 1 before s0 (an open wall's first stretch), 2
// after s1 (its last), 3 both (a closed wall of one arc).
struct Piece {
  int kind = 0;
  double s0 = 0, s1 = 0;
  double q[7] = {0, 0, 0, 0, 0, 0, 0};
  bool Arc() const { return kind == 1; }
  double R() const { return q[2]; }
  double Kappa() const { return q[5]; }
  // The outward normal at s, in (u, v).
  gp_Vec2d Normal(double s) const {
    if (!Arc()) return gp_Vec2d(q[4], q[5]);
    const double phi = q[3] + q[4] * (s - s0) / q[2];
    return gp_Vec2d(std::cos(phi), std::sin(phi)) * q[5];
  }
  int Ends() const { return static_cast<int>(q[6]); }
  bool Endless() const { return Ends() == 3; }
  double Lo() const { return Ends() & 1 ? -1e300 : s0; }
  double Hi() const { return Ends() & 2 ? 1e300 : s1; }
};

constexpr size_t kPieceWidth = 10;

// The cylinder a relief face over an arc piece lies on, at offset `o` along
// the wall's normal.  U runs round the wall's axis and V up it, so a wall
// point (s, w) is at U = u0 + k s, V = w.
struct ArcFrame {
  Handle(Geom_Surface) Surface(double o) const {
    Handle(Geom_CylindricalSurface) c =
        new Geom_CylindricalSurface(ax, radius + kappa * o);
    Handle(Geom_Surface) s = c;
    return s;
  }
  gp_Pnt2d UV(double s, double w) const { return gp_Pnt2d(u0 + k * s, w); }
  gp_Ax3 ax;
  double radius = 0, kappa = 1, u0 = 0, k = 0;
};

ArcFrame FrameOf(const Wall& wall, const Piece& pc) {
  ArcFrame f;
  f.ax = gp_Ax3(wall.At(pc.q[0], pc.q[1], 0), gp_Dir(wall.a), gp_Dir(wall.e1));
  // The cylinder's U turns about the axis from e1 towards a x e1; the wall's
  // angle turns from e1 towards e2.  They agree, or run opposite ways.
  const double eps = wall.a.Crossed(wall.e1).Dot(wall.e2) > 0 ? 1.0 : -1.0;
  f.radius = pc.R();
  f.kappa = pc.Kappa();
  f.k = eps * pc.q[4] / pc.R();
  f.u0 = eps * pc.q[3] - f.k * pc.s0;
  return f;
}

// The 2D curve of a planar loop edge (built in the XY plane at z = 0), over
// its own parameter range.
Handle(Geom2d_Curve) PlanarCurve(const TopoDS_Edge& e, double& f, double& l) {
  Handle(Geom_Curve) c3 = BRep_Tool::Curve(e, f, l);
  if (c3.IsNull()) return Handle(Geom2d_Curve)();
  return GeomAPI::To2d(c3, gp_Pln(gp::XOY()));
}

// A loop edge carried onto one of the piece's cylinders: a straight edge
// stays a line in (U, V) -- round the wall it is a circle, up it a line,
// otherwise a helix -- and anything else is its B-spline with the poles
// moved, which is exact: the map from (s, w) to (U, V) is affine.
struct Mapped {
  TopoDS_Edge edge;      // forward, along the planar edge's parameter
  bool iso = false;      // straight, and square to the axis or along it
};

Mapped MapEdge(const TopoDS_Edge& e, const ArcFrame& fr,
               const Handle(Geom_Surface)& surf,
               std::map<const void*, TopoDS_Vertex>& verts) {
  double f, l;
  Handle(Geom2d_Curve) c2 = PlanarCurve(e, f, l);
  if (c2.IsNull()) return Mapped{};
  TopoDS_Vertex vf, vl;
  TopExp::Vertices(TopoDS::Edge(e.Oriented(TopAbs_FORWARD)), vf, vl);
  auto vertexAt = [&](const TopoDS_Vertex& v, const gp_Pnt2d& uv) {
    auto it = verts.find(v.TShape().get());
    if (it != verts.end()) return it->second;
    const TopoDS_Vertex nv =
        BRepBuilderAPI_MakeVertex(surf->Value(uv.X(), uv.Y())).Vertex();
    verts[v.TShape().get()] = nv;
    return nv;
  };
  const gp_Pnt2d a = c2->Value(f), b = c2->Value(l);
  const gp_Pnt2d ma = fr.UV(a.X(), a.Y()), mb = fr.UV(b.X(), b.Y());
  Handle(Geom2d_Curve) mapped;
  double p1, p2;
  bool iso = false;
  Handle(Geom2d_Curve) basis = c2;
  if (basis->IsKind(STANDARD_TYPE(Geom2d_TrimmedCurve)))
    basis = Handle(Geom2d_TrimmedCurve)::DownCast(basis)->BasisCurve();
  if (basis->IsKind(STANDARD_TYPE(Geom2d_Line))) {
    const gp_Vec2d d(ma, mb);
    if (d.Magnitude() < 1e-12) return {};
    Handle(Geom2d_Line) ln = new Geom2d_Line(ma, gp_Dir2d(d));
    mapped = ln;
    p1 = 0;
    p2 = d.Magnitude();
    iso = std::abs(d.X()) < 1e-12 * d.Magnitude() ||
          std::abs(d.Y()) < 1e-12 * d.Magnitude();
  } else {
    Handle(Geom2d_TrimmedCurve) tc = new Geom2d_TrimmedCurve(c2, f, l);
    Handle(Geom2d_BSplineCurve) bs = Geom2dConvert::CurveToBSplineCurve(tc);
    for (int i = 1; i <= bs->NbPoles(); i++) {
      const gp_Pnt2d p = bs->Pole(i);
      bs->SetPole(i, fr.UV(p.X(), p.Y()));
    }
    mapped = bs;
    p1 = bs->FirstParameter();
    p2 = bs->LastParameter();
  }
  const TopoDS_Vertex va = vertexAt(vf, ma);
  const TopoDS_Vertex vb = vf.IsSame(vl) ? va : vertexAt(vl, mb);
  BRepBuilderAPI_MakeEdge mk(mapped, surf, va, vb, p1, p2);
  if (!mk.IsDone()) return Mapped{};
  TopoDS_Edge out = mk.Edge();
  BRepLib::BuildCurves3d(out, 1e-7);
  return {out, iso};
}

// A solid from faces that close up, sewn, its volume made positive.
TopoDS_Shape SewnSolid(const std::vector<TopoDS_Shape>& faces) {
  BRepBuilderAPI_Sewing sew(1e-6);
  for (const TopoDS_Shape& f : faces) sew.Add(f);
  sew.Perform();
  TopExp_Explorer sh(sew.SewedShape(), TopAbs_SHELL);
  if (!sh.More()) return TopoDS_Shape();
  BRepBuilderAPI_MakeSolid mk(TopoDS::Shell(sh.Current()));
  if (!mk.IsDone()) return TopoDS_Shape();
  ShapeFix_Solid fix(mk.Solid());
  fix.Perform();
  TopoDS_Shape solid = fix.Solid();
  GProp_GProps g;
  BRepGProp::VolumeProperties(solid, g);
  if (g.Mass() < 0) solid.Reverse();
  return solid;
}

// The signed area of a loop's polygon [x0,y0, ...], positive anticlockwise.
double LoopArea(const F64& pts) {
  const size_t n = pts.ElementLength() / 2;
  double a2 = 0;
  for (size_t i = 0; i < n; i++) {
    const size_t j = (i + 1) % n;
    a2 += pts[2 * i] * pts[2 * j + 1] - pts[2 * j] * pts[2 * i + 1];
  }
  return a2 / 2;
}

// One loop of a profile raised over an arc piece between offsets lo and hi:
// its two caps on the piece's offset cylinders, and a side face for each of
// its edges -- flat where the edge runs round the wall or up it, ruled
// between the edge's two copies otherwise, which stand square to the wall.
TopoDS_Shape LoopOverArc(const TopoDS_Wire& wire2d, bool anticlockwise,
                         const ArcFrame& fr, double lo, double hi) {
  if (fr.radius + fr.kappa * lo <= 0 || fr.radius + fr.kappa * hi <= 0)
    return TopoDS_Shape();
  const Handle(Geom_Surface) sLo = fr.Surface(lo), sHi = fr.Surface(hi);
  std::map<const void*, TopoDS_Vertex> vLo, vHi;
  BRepBuilderAPI_MakeWire wLo, wHi;
  std::vector<TopoDS_Shape> faces;
  std::map<const void*, TopoDS_Edge> rungs;
  auto rung = [&](const TopoDS_Vertex& a, const TopoDS_Vertex& b) {
    auto it = rungs.find(a.TShape().get());
    if (it != rungs.end()) return it->second;
    const TopoDS_Edge e = BRepBuilderAPI_MakeEdge(a, b).Edge();
    rungs[a.TShape().get()] = e;
    return e;
  };
  for (BRepTools_WireExplorer ex(wire2d); ex.More(); ex.Next()) {
    const TopoDS_Edge& e = ex.Current();
    const Mapped lo2 = MapEdge(e, fr, sLo, vLo);
    const Mapped hi2 = MapEdge(e, fr, sHi, vHi);
    if (lo2.edge.IsNull() || hi2.edge.IsNull()) return TopoDS_Shape();
    const bool rev = e.Orientation() == TopAbs_REVERSED;
    wLo.Add(rev ? TopoDS::Edge(lo2.edge.Reversed()) : lo2.edge);
    wHi.Add(rev ? TopoDS::Edge(hi2.edge.Reversed()) : hi2.edge);
    if (!wLo.IsDone() || !wHi.IsDone()) return TopoDS_Shape();
    if (lo2.iso) {
      TopoDS_Vertex a0, a1, b0, b1;
      TopExp::Vertices(lo2.edge, a0, a1);
      TopExp::Vertices(hi2.edge, b0, b1);
      BRepBuilderAPI_MakeWire side;
      side.Add(lo2.edge);
      side.Add(rung(a1, b1));
      side.Add(TopoDS::Edge(hi2.edge.Reversed()));
      side.Add(TopoDS::Edge(rung(a0, b0).Reversed()));
      if (!side.IsDone()) return TopoDS_Shape();
      BRepBuilderAPI_MakeFace mf(side.Wire(), true);
      if (!mf.IsDone()) return TopoDS_Shape();
      faces.push_back(mf.Face());
    } else {
      const TopoDS_Face f = BRepFill::Face(lo2.edge, hi2.edge);
      if (f.IsNull()) return TopoDS_Shape();
      faces.push_back(f);
    }
  }
  // A cap is the inside of its wire when the wire runs anticlockwise in
  // (U, V); the map turns it over where U runs against s.
  const bool ccwUV = anticlockwise == (fr.k > 0);
  for (auto [w, s] : {std::pair{wLo.Wire(), sLo}, std::pair{wHi.Wire(), sHi}}) {
    if (!ccwUV) w.Reverse();
    BRepBuilderAPI_MakeFace mf(s, w, true);
    if (!mf.IsDone()) return TopoDS_Shape();
    faces.push_back(mf.Face());
  }
  return SewnSolid(faces);
}

// One profile (an outer loop and its holes, already wound outer
// anticlockwise and holes clockwise) in the XY plane.
struct Profile {
  TopoDS_Wire outer;
  std::vector<TopoDS_Wire> holes;
  std::vector<bool> holeCcw;
  bool outerCcw = true;
  TopoDS_Face face;  // flat, with its holes: its area checks the build
};

double FaceArea(const TopoDS_Face& f) {
  GProp_GProps g;
  BRepGProp::SurfaceProperties(f, g);
  return std::abs(g.Mass());
}

// A profile raised over one piece, laid out as if the piece ran on for
// ever: over a line it is the flat profile carried onto the wall and
// pushed out along its normal; over an arc, the outer loop's solid less
// each hole's (built a little deeper and higher, so the cut is clean).
TopoDS_Shape ProfileOverPiece(const Profile& p, const Wall& wall,
                              const Piece& pc, double lo, double hi) {
  if (!pc.Arc()) {
    const gp_Vec t = wall.Dir(pc.q[2], pc.q[3]);
    const gp_Vec n = wall.Dir(pc.q[4], pc.q[5]);
    const gp_Vec c = t.Crossed(wall.a);
    const gp_Pnt o = wall.At(pc.q[0], pc.q[1], 0)
                         .Translated(t * -pc.s0 + n * lo);
    gp_Trsf trsf;
    trsf.SetValues(t.X(), wall.a.X(), c.X(), o.X(),  //
                   t.Y(), wall.a.Y(), c.Y(), o.Y(),  //
                   t.Z(), wall.a.Z(), c.Z(), o.Z());
    const TopoDS_Shape placed =
        BRepBuilderAPI_Transform(p.face, trsf, true).Shape();
    BRepPrimAPI_MakePrism prism(placed, n * (hi - lo), false, true);
    return prism.IsDone() ? prism.Shape() : TopoDS_Shape();
  }
  const ArcFrame fr = FrameOf(wall, pc);
  TopoDS_Shape solid = LoopOverArc(p.outer, p.outerCcw, fr, lo, hi);
  if (solid.IsNull()) return solid;
  const double grow = 0.05 * (hi - lo) + 1e-6;
  for (size_t h = 0; h < p.holes.size(); h++) {
    const TopoDS_Shape hole =
        LoopOverArc(p.holes[h], p.holeCcw[h], fr, lo - grow, hi + grow);
    if (hole.IsNull()) return TopoDS_Shape();
    BRepAlgoAPI_Cut cut(solid, hole);
    if (!cut.IsDone()) return TopoDS_Shape();
    solid = cut.Shape();
  }
  return solid;
}

// The volume a profile of flat area `area` takes raised between lo and hi
// over a piece: over an arc the relief widens (or narrows) with its
// distance from the axis.
double ExpectedVolume(double area, const Piece& pc, double lo, double hi) {
  if (!pc.Arc()) return area * (hi - lo);
  return area * ((hi - lo) + pc.Kappa() * (hi * hi - lo * lo) / (2 * pc.R()));
}

// The space beside piece `pc` (s from a to b, w from w0 to w1) a relief
// laid out over it may keep: a wedge about an arc's axis, a slab beside a
// line.  Generous away from the wall, since the relief it cuts is local.
TopoDS_Shape PieceRegion(const Wall& wall, const Piece& pc, double a, double b,
                         double w0, double w1, double lo, double hi) {
  const double reach = std::abs(lo) + std::abs(hi) + 1.0;
  if (pc.Arc()) {
    const ArcFrame fr = FrameOf(wall, pc);
    const double ua = fr.u0 + fr.k * a, ub = fr.u0 + fr.k * b;
    const double start = std::min(ua, ub), span = std::abs(ub - ua);
    const gp_Dir x = fr.ax.XDirection(), y = fr.ax.YDirection();
    const gp_Dir from(gp_Vec(x) * std::cos(start) + gp_Vec(y) * std::sin(start));
    const gp_Pnt base = fr.ax.Location().Translated(wall.a * (w0 - 1));
    BRepPrimAPI_MakeCylinder wedge(gp_Ax2(base, gp_Dir(wall.a), from),
                                   fr.radius + reach, w1 - w0 + 2, span);
    return wedge.Shape();
  }
  const gp_Vec t = wall.Dir(pc.q[2], pc.q[3]);
  const gp_Vec c = t.Crossed(wall.a);
  const gp_Pnt o = wall.At(pc.q[0], pc.q[1], 0)
                       .Translated(t * (a - pc.s0) + wall.a * (w0 - 1) +
                                   c * -reach);
  BRepPrimAPI_MakeBox box(gp_Ax2(o, gp_Dir(c), gp_Dir(t)), b - a,
                          w1 - w0 + 2, 2 * reach);
  return box.Shape();
}

}  // namespace

// makeWrappedRelief(frame, pieces, profiles, lo, hi, period) -> shape id, or
// 0 when the relief can't be built exactly (the caller then wraps a mesh).
// frame: Float64Array [e1, e2, axis] (nine numbers).  pieces: Float64Array,
// ten numbers a piece: kind, s0, s1, then the seven of `Piece` -- the
// cross-section's stretches in order of s.  profiles: [{outer, outerCurves, holes,
// holeCurves}], loops in (s, w) packed as for makeExtrude.  lo, hi: the
// relief's offsets along the wall's normal.  period: a closed wall's length
// round, 0 for an open one.
Val MakeWrappedRelief(Js& js) {
  const F64 fr = js.f64(js[0]);
  const F64 pk = js.f64(js[1]);
  Val profiles = js[2];
  const double lo = js.num(js[3]), hi = js.num(js[4]);
  const double period = js.num(js[5], 0);
  if (fr.ElementLength() < 9 || hi <= lo) return js.makeNumber(0);
  Wall wall{gp_Vec(fr[0], fr[1], fr[2]), gp_Vec(fr[3], fr[4], fr[5]),
            gp_Vec(fr[6], fr[7], fr[8])};
  std::vector<Piece> pieces;
  for (size_t i = 0; i + kPieceWidth <= pk.ElementLength(); i += kPieceWidth) {
    Piece p;
    p.kind = static_cast<int>(pk[i]);
    p.s0 = pk[i + 1];
    p.s1 = pk[i + 2];
    for (int j = 0; j < 7; j++) p.q[j] = pk[i + 3 + j];
    if (p.kind != 1 && p.kind != 2) return js.makeNumber(0);
    if (p.Arc() && p.R() <= 0) return js.makeNumber(0);
    pieces.push_back(p);
  }
  if (pieces.empty()) return js.makeNumber(0);

  BRep_Builder bb;
  TopoDS_Compound all;
  bb.MakeCompound(all);
  size_t built = 0;
  for (uint32_t i = 0; i < js.length(profiles); i++) {
    // A line of text is a profile a glyph, each a few booleans.
    if (CancelRequested()) throw std::runtime_error("cancelled");
    Val pv = js.at(profiles, i);
    const F64 outer = js.f64(js.get(pv, "outer"));
    auto runsOf = [&](Val v, const double*& d, size_t& n) {
      d = nullptr;
      n = 0;
      if (v == nullptr || !js.isTypedArray(v)) return;
      const F64 r = js.f64(v);
      d = r.Data();
      n = r.ElementLength();
    };
    Profile p;
    const double* runs;
    size_t nRuns;
    runsOf(js.has(pv, "outerCurves") ? js.get(pv, "outerCurves") : nullptr,
           runs, nRuns);
    p.outer = PlanarLoopWire(outer.Data(), outer.ElementLength() / 2, runs,
                             nRuns);
    p.outerCcw = LoopArea(outer) > 0;
    if (p.outer.IsNull()) return js.makeNumber(0);
    BRepBuilderAPI_MakeFace mf(p.outer, true);
    if (!mf.IsDone()) return js.makeNumber(0);
    p.face = mf.Face();
    Val holes = js.has(pv, "holes") ? js.get(pv, "holes") : nullptr;
    Val holeCurves =
        js.has(pv, "holeCurves") ? js.get(pv, "holeCurves") : nullptr;
    const uint32_t nh = holes != nullptr && js.isArray(holes)
                            ? js.length(holes) : 0;
    for (uint32_t h = 0; h < nh; h++) {
      const F64 hp = js.f64(js.at(holes, h));
      Val hc = holeCurves != nullptr && js.isArray(holeCurves) &&
                       h < js.length(holeCurves)
                   ? js.at(holeCurves, h)
                   : nullptr;
      runsOf(hc, runs, nRuns);
      const TopoDS_Wire hw =
          PlanarLoopWire(hp.Data(), hp.ElementLength() / 2, runs, nRuns);
      if (hw.IsNull()) return js.makeNumber(0);
      BRepBuilderAPI_MakeFace withHole(p.face, hw);
      if (!withHole.IsDone()) return js.makeNumber(0);
      p.face = withHole.Face();
      p.holes.push_back(hw);
      p.holeCcw.push_back(LoopArea(hp) > 0);
    }

    // The pieces this profile lies over, each copy of a closed wall's
    // stretch shifted by whole turns.
    Bnd_Box box;
    BRepBndLib::AddOptimal(p.outer, box, false, false);
    double sMin, wMin, zMin, sMax, wMax, zMax;
    box.Get(sMin, wMin, zMin, sMax, wMax, zMax);
    std::vector<Piece> over;
    for (const Piece& pc : pieces) {
      const int turns = period > 0 && !pc.Endless() ? 2 : 0;
      for (int k = -turns; k <= turns; k++) {
        Piece c = pc;
        c.s0 += k * period;
        c.s1 += k * period;
        if (sMin < c.Hi() - 1e-9 && sMax > c.Lo() + 1e-9) over.push_back(c);
      }
    }
    std::sort(over.begin(), over.end(),
              [](const Piece& x, const Piece& y) { return x.s0 < y.s0; });
    if (over.empty()) return js.makeNumber(0);

    TopoDS_Shape relief;
    if (over.size() == 1) {
      relief = ProfileOverPiece(p, wall, over[0], lo, hi);
      if (relief.IsNull()) return js.makeNumber(0);
      // A check on the construction: the relief's volume follows from the
      // profile's area alone.  Integrated adaptively: by default OCC read a
      // slot's ruled ends 0.19% off.
      GProp_GProps g;
      BRepGProp::VolumeProperties(relief, g, 1e-7);
      const double want = ExpectedVolume(FaceArea(p.face), over[0], lo, hi);
      if (std::abs(g.Mass() - want) > 1e-4 * std::abs(want))
        return js.makeNumber(0);
    } else {
      // Across pieces, each part is the profile laid over its own piece,
      // kept beside it; where pieces meet at a corner the two layouts
      // leave a gap or overlap, so only smooth joins are built (to the
      // tolerance embossWrap.js fits them with).
      TopTools_ListOfShape parts;
      for (size_t k = 0; k < over.size(); k++) {
        if (k > 0 && over[k - 1].Normal(over[k - 1].s1)
                             .Dot(over[k].Normal(over[k].s0)) < 1 - 1e-6)
          return js.makeNumber(0);
        const TopoDS_Shape full = ProfileOverPiece(p, wall, over[k], lo, hi);
        if (full.IsNull()) return js.makeNumber(0);
        const double a = std::max(over[k].Lo(), sMin - 1);
        const double b = std::min(over[k].Hi(), sMax + 1);
        BRepAlgoAPI_Common keep(
            full, PieceRegion(wall, over[k], a, b, wMin, wMax, lo, hi));
        if (!keep.IsDone()) return js.makeNumber(0);
        parts.Append(keep.Shape());
      }
      TopTools_ListOfShape first;
      first.Append(parts.First());
      parts.RemoveFirst();
      BRepAlgoAPI_Fuse fuse;
      fuse.SetArguments(first);
      fuse.SetTools(parts);
      fuse.SetFuzzyValue(1e-6);
      fuse.Build();
      if (!fuse.IsDone()) return js.makeNumber(0);
      relief = fuse.Shape();
      // On a copy: a unify that fails can leave the shape it was given
      // broken.
      try {
        ShapeUpgrade_UnifySameDomain unify(BRepBuilderAPI_Copy(relief).Shape(),
                                           true, true, false);
        unify.Build();
        relief = unify.Shape();
      } catch (const Standard_Failure&) {
      }
    }
    if (!BRepCheck_Analyzer(relief).IsValid()) return js.makeNumber(0);
    bb.Add(all, relief);
    built++;
  }
  if (built == 0) return js.makeNumber(0);
  return js.makeNumber(StoreShape(all));
}

}  // namespace occ
