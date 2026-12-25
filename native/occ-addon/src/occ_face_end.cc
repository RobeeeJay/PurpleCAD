// A bevel exactly as wide as a face beside its edge, which OCC refuses since it
// has to leave some of every face.  BevelThroughFace (occ_bevel.cc) makes the
// commonest ones exactly; this takes the rest from what MakeChamfer and
// MakeFillet can do, by building the bevel a hair smaller.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>

namespace occ {

namespace {

// Faces no wider than `width`.
std::vector<TopoDS_Face> NarrowFaces(const TopoDS_Shape& s, double width) {
  std::vector<TopoDS_Face> out;
  for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next()) {
    GProp_GProps area, round;
    BRepGProp::SurfaceProperties(ex.Current(), area);
    BRepGProp::LinearProperties(ex.Current(), round);
    if (2 * std::abs(area.Mass()) < width * round.Mass())
      out.push_back(TopoDS::Face(ex.Current()));
  }
  return out;
}

// Can the faces round these strips be run on until they meet?  Only flat and
// round ones: OCC spent over ten minutes intersecting the splines of a light
// box's fillet, and a minute on a surfboard's before giving up.
bool ClosesQuickly(const TopoDS_Shape& s,
                   const std::vector<TopoDS_Face>& strips) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(s, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  for (const auto& strip : strips)
    for (TopExp_Explorer e(strip, TopAbs_EDGE); e.More(); e.Next())
      for (const TopoDS_Shape& f : edgeFaces.FindFromKey(e.Current()))
        if (BRepAdaptor_Surface(TopoDS::Face(f)).GetType() > GeomAbs_Torus)
          return false;
  return true;
}

// The edge of `s` lying where `edge` does, or null.
TopoDS_Edge SameEdgeIn(const TopoDS_Shape& s, const TopoDS_Edge& edge) {
  const BRepAdaptor_Curve c(edge);
  const double u0 = c.FirstParameter(), u1 = c.LastParameter();
  const gp_Pnt a = c.Value(u0), m = c.Value(0.5 * (u0 + u1)), b = c.Value(u1);
  for (TopExp_Explorer ex(s, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge e = TopoDS::Edge(ex.Current());
    if (BRep_Tool::Degenerated(e)) continue;
    const BRepAdaptor_Curve o(e);
    const double v0 = o.FirstParameter(), v1 = o.LastParameter();
    if (o.GetType() != c.GetType() ||
        o.Value(0.5 * (v0 + v1)).Distance(m) > 1e-6)
      continue;
    const gp_Pnt p = o.Value(v0), q = o.Value(v1);
    if ((p.Distance(a) < 1e-6 && q.Distance(b) < 1e-6) ||
        (p.Distance(b) < 1e-6 && q.Distance(a) < 1e-6))
      return e;
  }
  return TopoDS_Edge();
}

}  // namespace

// Two rounds of half a wall's thickness meet along the middle of its top.
// Together they leave nothing of it, and OCC refuses; one after the other,
// the second takes a face of just its own radius, which BevelThroughFace does.
TopoDS_Shape BevelOneByOne(const TopoDS_Shape& shape,
                           const std::vector<SelectedEdge>& picked, double d,
                           bool round) {
  std::vector<std::vector<SelectedEdge>> chains;
  for (const auto& se : picked) {
    std::vector<SelectedEdge> chain{se};
    auto touches = [&](const std::vector<SelectedEdge>& other) {
      TopTools_IndexedMapOfShape ends;
      for (const auto& o : other)
        for (TopExp_Explorer v(o.edge, TopAbs_VERTEX); v.More(); v.Next())
          ends.Add(v.Current());
      for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
        if (ends.Contains(v.Current())) return true;
      return false;
    };
    std::vector<std::vector<SelectedEdge>> apart;
    for (auto& other : chains)
      if (touches(other))
        chain.insert(chain.end(), other.begin(), other.end());
      else
        apart.push_back(other);
    apart.push_back(chain);
    chains = apart;
  }
  if (chains.size() < 2) return TopoDS_Shape();
  TopoDS_Shape body = shape;
  for (const auto& chain : chains) {
    std::vector<SelectedEdge> here;
    for (const auto& se : chain) {
      const TopoDS_Edge e = SameEdgeIn(body, se.edge);
      if (e.IsNull()) return TopoDS_Shape();
      here.push_back({e, TopoDS_Face()});
    }
    TopoDS_Shape next;
    try {
      next = BevelThroughFace(body, here, d, round);
    } catch (const std::exception&) { /* the plain bevel, then */ }
    if (next.IsNull() && round) {
      BRepFilletAPI_MakeFillet mk(body, ChFi3d_Rational);
      for (const auto& se : here) mk.Add(d, se.edge);
      mk.Build(CancelRange());
      if (mk.IsDone()) next = mk.Shape();
    } else if (next.IsNull()) {
      BRepFilletAPI_MakeChamfer mk(body);
      for (const auto& se : here) mk.Add(d, se.edge);
      mk.Build(CancelRange());
      if (mk.IsDone()) next = mk.Shape();
    }
    if (next.IsNull()) return next;
    body = next;
  }
  return body;
}

// One ten-thousandth smaller, the bevel leaves strips that wide of the faces
// it should have taken.  Its size then checks the bevel made chain by chain at
// its full size; failing that, the strips are closed up by running the faces
// beside each on until they meet, and the bevel is a ten-thousandth of its
// size out.
TopoDS_Shape BevelToFaceEnd(const TopoDS_Shape& shape, double size,
                            const char* what,
                            const std::function<TopoDS_Shape(double)>& build,
                            const std::function<TopoDS_Shape()>& oneByOne) {
  const double less = 1e-4;
  const double width = 4 * less * size;
  // The body's own strips couldn't be told from the bevel's.
  if (!NarrowFaces(shape, width).empty()) return TopoDS_Shape();
  try {
    const TopoDS_Shape near = build(1 - less);
    if (near.IsNull()) return TopoDS_Shape();
    const std::vector<TopoDS_Face> strips = NarrowFaces(near, width);
    if (strips.empty()) return TopoDS_Shape();
    // Growing by `less`, a bevel takes 2 * less more.
    const double v = AdaptiveVolume(near, 1e-9);
    const double bevel = std::abs(v - AdaptiveVolume(shape, 1e-9));
    auto agrees = [&](const TopoDS_Shape& s) {
      return !s.IsNull() && NarrowFaces(s, width).empty() &&
             std::abs(AdaptiveVolume(s, 1e-9) - v) <
                 4 * less * bevel + 1e-8 * std::abs(v);
    };
    try {
      const TopoDS_Shape exact = oneByOne();
      if (agrees(exact)) return RequireValidBevel(exact, what, shape);
    } catch (const std::exception&) { /* close the strips instead */ }
    if (!ClosesQuickly(near, strips)) return TopoDS_Shape();
    BRepAlgoAPI_Defeaturing close;
    close.SetShape(near);
    for (const auto& f : strips) close.AddFaceToRemove(f);
    close.SetRunParallel(false);
    close.SetToFillHistory(false);
    close.Build(CancelRange());
    // A strip it couldn't close is only a warning (see DeleteFaces).
    if (close.IsDone() && !close.HasErrors() && !close.HasWarnings() &&
        agrees(close.Shape()))
      return RequireValidBevel(close.Shape(), what, shape);
  } catch (const std::exception&) { /* the caller reports its refusal */ }
  return TopoDS_Shape();
}

}  // namespace occ
