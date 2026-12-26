// A bevel with a hole, a slot or a pocket in its way.  MakeChamfer and
// MakeFillet stop at a face they weren't given; Fusion's bevel runs on past
// the hole, and the hole is still there afterwards.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <TopTools_MapOfShape.hxx>

namespace occ {

// Whether the bevel's edges on the body without its hollows lie mostly on the
// body itself.  A lens case's underside is 0.4 mm wide beside the edge, and
// the face beyond it was closed up as a hollow: the round then ran along
// where that strip would have gone on, 7% bigger than Fusion's.
static bool RestsOnBody(const TopoDS_Shape& body, const TopoDS_Shape& whole,
                        const TopoDS_Shape& bevelled,
                        const std::vector<SelectedEdge>& picked) {
  // The bevel's own faces: those with a point off the unbevelled body.
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(bevelled, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto off = [](const TopoDS_Shape& s, const gp_Pnt& p) {
    BRepExtrema_DistShapeShape gap(BRepBuilderAPI_MakeVertex(p).Vertex(), s);
    return !gap.IsDone() || gap.Value() > 1e-5;
  };
  TopExp_Explorer skin(whole, TopAbs_SHELL), own(body, TopAbs_SHELL);
  if (!skin.More() || !own.More()) return false;
  TopTools_MapOfShape made;
  for (TopExp_Explorer f(bevelled, TopAbs_FACE); f.More(); f.Next()) {
    BRepAdaptor_Surface s(TopoDS::Face(f.Current()));
    BRepClass_FaceClassifier in;
    for (const double t : {0.5, 0.31, 0.77}) {
      const gp_Pnt2d uv(s.FirstUParameter() * (1 - t) + s.LastUParameter() * t,
                        (s.FirstVParameter() + s.LastVParameter()) / 2);
      in.Perform(TopoDS::Face(f.Current()), uv, 1e-7);
      if (in.State() != TopAbs_IN) continue;
      if (off(skin.Current(), s.Value(uv.X(), uv.Y()))) made.Add(f.Current());
      break;
    }
  }
  for (int i = 1; i <= edgeFaces.Extent(); i++) {
    if (edgeFaces(i).Extent() != 2) continue;
    const bool a = made.Contains(edgeFaces(i).First());
    const bool b = made.Contains(edgeFaces(i).Last());
    if (a == b) continue;
    const BRepAdaptor_Curve c(TopoDS::Edge(edgeFaces.FindKey(i)));
    int lost = 0;
    for (int k = 1; k < 10; k++)
      if (off(own.Current(), c.Value(c.FirstParameter() * (1 - k / 10.0) +
                                     c.LastParameter() * k / 10.0)))
        lost++;
    if (lost > 4) return false;
  }
  return true;
}

// The hollows in the bevel's way are closed up, the bevel is made on the body
// without them, and what it took off is taken off the body itself.
TopoDS_Shape BevelPastHollows(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double size, const char* what,
                              const std::vector<BevelWay>& ways) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces, cornerFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopExp::MapShapesAndAncestors(body, TopAbs_VERTEX, TopAbs_FACE, cornerFaces);
  // The faces the bevel is between, and those it ends against.
  TopTools_MapOfShape beside;
  BRep_Builder bb;
  TopoDS_Compound edges;
  bb.MakeCompound(edges);
  for (const auto& se : picked) {
    bb.Add(edges, se.edge);
    for (const TopoDS_Shape& f : edgeFaces.FindFromKey(se.edge)) beside.Add(f);
    for (TopExp_Explorer v(se.edge, TopAbs_VERTEX); v.More(); v.Next())
      for (const TopoDS_Shape& f : cornerFaces.FindFromKey(v.Current()))
        beside.Add(f);
  }
  TopTools_IndexedMapOfShape all, near;
  TopExp::MapShapes(body, TopAbs_FACE, all);
  for (int i = 1; i <= all.Extent(); i++) {
    if (beside.Contains(all(i))) continue;
    BRepExtrema_DistShapeShape gap(edges, all(i));
    if (gap.IsDone() && gap.Value() < 1.5 * size) near.Add(all(i));
  }
  if (near.IsEmpty()) return {};
  // All of the hollow: the faces reached from there without crossing those.
  TopTools_IndexedMapOfShape hollow = near;
  for (int i = 1; i <= hollow.Extent(); i++)
    for (TopExp_Explorer e(hollow(i), TopAbs_EDGE); e.More(); e.Next())
      for (const TopoDS_Shape& f : edgeFaces.FindFromKey(e.Current()))
        if (!beside.Contains(f)) hollow.Add(f);
  // A refusal has to come soon: closing up among splines took half a minute to
  // fail, and with hundreds of faces it never worked.
  if (hollow.Extent() > 60) return {};
  std::vector<TopoDS_Face> faces;
  for (int i = 1; i <= hollow.Extent(); i++)
    faces.push_back(TopoDS::Face(hollow(i)));
  if (!ClosesQuickly(body, faces)) return {};
  BRepAlgoAPI_Defeaturing close;
  close.SetShape(body);
  for (int i = 1; i <= hollow.Extent(); i++) close.AddFaceToRemove(hollow(i));
  close.SetRunParallel(false);
  close.SetToFillHistory(false);
  close.Build(CancelRange());
  if (!close.IsDone() || close.HasErrors() || close.HasWarnings()) return {};
  const TopoDS_Shape whole = close.Shape();
  const double v = AdaptiveVolume(whole, 1e-7), v0 = AdaptiveVolume(body, 1e-7);
  if (!(v > v0)) return {};
  std::vector<SelectedEdge> here;
  for (const auto& se : picked) {
    here.push_back(SamePickIn(whole, se));
    if (here.back().edge.IsNull()) break;
  }
  if (here.back().edge.IsNull()) return {};
  const TopoDS_Shape bevelled = FirstBevel(ways, whole, here);
  if (bevelled.IsNull()) return {};
  if (!RestsOnBody(body, whole, bevelled, here)) return {};
  BRepAlgoAPI_Cut off(whole, bevelled, CancelRange());
  BRepAlgoAPI_Cut on(bevelled, whole, CancelRange());
  if (!off.IsDone() || !on.IsDone()) return {};
  const double takes = AdaptiveVolume(off.Shape(), 1e-6);
  const double adds = AdaptiveVolume(on.Shape(), 1e-6);
  if (!(takes > 0)) return {};
  TopoDS_Shape out = BRepAlgoAPI_Cut(body, off.Shape(), CancelRange()).Shape();
  const double took = VolumeLost(body, out, 1e-6);
  if (took > takes * (1 + 1e-4) || took < 0.95 * takes) return {};
  if (adds > 1e-6 * takes) {
    const TopoDS_Shape filled =
        BRepAlgoAPI_Fuse(out, on.Shape(), CancelRange()).Shape();
    // Short of all of it, some went into the hollow.
    if (std::abs(VolumeLost(filled, out, 1e-6) - adds) > 1e-3 * adds) return {};
    out = filled;
  }
  return RequireValidBevel(out, what, body, true);
}

}  // namespace occ
