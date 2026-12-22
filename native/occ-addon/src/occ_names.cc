// Persistent face and edge names: carried from an op's input to its result,
// given to a primitive's faces, derived for edges from the faces they join,
// and resolved back to a shape's own faces and edges.

#include "occ_core.h"

namespace occ {

// Resolve a face spec's persistent name to the actual face on `shape`.  The
// named subshape is confirmed still present (IsSame) so a stale name falls
// through to coordinate matching rather than selecting a dangling handle.
TopoDS_Face ResolveNamedFace(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>* named,
    const std::string& name) {
  if (!named || name.empty()) return TopoDS_Face();
  auto it = named->find(name);
  if (it == named->end() || it->second.ShapeType() != TopAbs_FACE)
    return TopoDS_Face();
  TopoDS_Face nf = TopoDS::Face(it->second);
  for (TopExp_Explorer f(shape, TopAbs_FACE); f.More(); f.Next())
    if (f.Current().IsSame(nf)) return nf;
  return TopoDS_Face();
}

// Is face `f` present in `shape` (by identity)?
static bool FaceInShape(const TopoDS_Shape& shape, const TopoDS_Shape& f) {
  for (TopExp_Explorer e(shape, TopAbs_FACE); e.More(); e.Next())
    if (e.Current().IsSame(f)) return true;
  return false;
}

// Carry face names from an op's INPUT to its RESULT using the builder's history:
// a named input face maps to its Modified() face(s) if the op reshaped it, or
// keeps its name if it survived unchanged (not IsDeleted, still present).  Faces
// the op created (chamfer surfaces, etc.) are left unnamed here.  This is the
// core of persistent topological naming across operations.
std::map<std::string, TopoDS_Shape> PropagateFaceNames(
    BRepBuilderAPI_MakeShape& mk, const TopoDS_Shape& result,
    const std::map<std::string, TopoDS_Shape>& inFaces) {
  std::map<std::string, TopoDS_Shape> out;
  for (const auto& kv : inFaces) {
    const TopoDS_Shape& s = kv.second;
    bool placed = false;
    try {
      const TopTools_ListOfShape& mod = mk.Modified(s);
      for (const TopoDS_Shape& m : mod)
        if (FaceInShape(result, m)) { out[kv.first] = m; placed = true; break; }
    } catch (...) { /* op has no history for this subshape */ }
    if (!placed) {
      bool deleted = false;
      try { deleted = mk.IsDeleted(s); } catch (...) {}
      if (!deleted && FaceInShape(result, s)) out[kv.first] = s;
    }
  }
  return out;
}

// Remap names through a rigid/affine transform (transform/mirror/scale): the
// builder gives each subshape's single image via ModifiedShape.  Keeps names
// attached as a body is positioned/scaled through the op pipeline.
std::map<std::string, TopoDS_Shape> RemapFaceNames(
    BRepBuilderAPI_ModifyShape& mk,
    const std::map<std::string, TopoDS_Shape>& inFaces) {
  std::map<std::string, TopoDS_Shape> out;
  for (const auto& kv : inFaces) {
    try {
      TopoDS_Shape m = mk.ModifiedShape(kv.second);
      if (!m.IsNull()) out[kv.first] = m;
    } catch (...) {}
  }
  return out;
}

// Name a primitive's faces by geometry: each planar face by its dominant normal
// axis (+x/-x/+y/-y/+z/-z), the lone curved lateral surface (cylinder/cone/
// sphere/torus) as "side".  Deterministic and resize-invariant (a bigger box
// still has a +x face), so a chamfer on a primitive face survives a dimension
// edit.  First face wins on a name clash.
std::map<std::string, TopoDS_Shape> NamePrimitiveFaces(
    const TopoDS_Shape& shape) {
  std::map<std::string, TopoDS_Shape> faces;
  for (TopExp_Explorer f(shape, TopAbs_FACE); f.More(); f.Next()) {
    TopoDS_Face face = TopoDS::Face(f.Current());
    std::string name;
    BRepAdaptor_Surface s(face, false);
    if (s.GetType() == GeomAbs_Plane) {
      FaceNormal n = ComputeFaceNormal(face);
      if (!n.valid) continue;
      double ax = std::abs(n.x), ay = std::abs(n.y), az = std::abs(n.z);
      if (ax >= ay && ax >= az) name = n.x > 0 ? "+x" : "-x";
      else if (ay >= az)        name = n.y > 0 ? "+y" : "-y";
      else                      name = n.z > 0 ? "+z" : "-z";
    } else {
      name = "side";
    }
    if (!name.empty() && !faces.count(name)) faces[name] = face;
  }
  return faces;
}

// Name each edge by the sorted pair of adjacent FACE names it borders
// (e.g. "side3|top" for a top-rim edge).  Reuses the stable face names, so an
// edge name survives a re-tessellation that moves every vertex — the fix for a
// rim chamfer that used to fail re-matching by coordinates.  First edge wins a
// duplicate name.
std::map<std::string, TopoDS_Shape> NameEdgesByFacePairs(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>& faceNames) {
  std::map<std::string, TopoDS_Shape> edges;
  if (faceNames.empty()) return edges;
  TopTools_IndexedDataMapOfShapeListOfShape efMap;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, efMap);
  // A face can carry several names (an exact curved face takes the name of
  // every facet it replaced), so an edge is named by every pair: an old
  // `side7|top` finds the rim of the cylinder that facet became.
  auto namesOfFace = [&](const TopoDS_Shape& f) {
    std::vector<std::string> out;
    for (const auto& kv : faceNames)
      if (kv.second.IsSame(f)) out.push_back(kv.first);
    return out;
  };
  for (int i = 1; i <= efMap.Extent(); ++i) {
    const TopoDS_Shape& edge = efMap.FindKey(i);
    std::vector<TopoDS_Shape> named;
    for (const TopoDS_Shape& f : efMap.FindFromIndex(i))
      if (!namesOfFace(f).empty()) named.push_back(f);
    // A seam borders the same face on both sides: it is no pair of faces.
    if (named.size() < 2 || named[0].IsSame(named[1])) continue;
    for (const std::string& a : namesOfFace(named[0]))
      for (const std::string& b : namesOfFace(named[1])) {
        std::string key = a < b ? a + "|" + b : b + "|" + a;
        if (!edges.count(key)) edges[key] = edge;
      }
  }
  return edges;
}

// Store a solid with a face-name map, deriving its edge names from the adjacent
// face pairs.  The one place solids acquire both name tables.
int StoreNamedSolid(const TopoDS_Shape& s,
                           std::map<std::string, TopoDS_Shape> faces) {
  auto edges = NameEdgesByFacePairs(s, faces);
  return StoreRecord(s, std::move(faces), std::move(edges));
}

// Resolve an edge spec's persistent name to the actual edge on `shape`,
// confirming it is still present (IsSame) so a stale name falls through to
// coordinate matching.
TopoDS_Edge ResolveNamedEdge(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>* named,
    const std::string& name) {
  if (!named || name.empty()) return TopoDS_Edge();
  auto it = named->find(name);
  if (it == named->end() || it->second.ShapeType() != TopAbs_EDGE)
    return TopoDS_Edge();
  TopoDS_Edge ne = TopoDS::Edge(it->second);
  for (TopExp_Explorer e(shape, TopAbs_EDGE); e.More(); e.Next())
    if (e.Current().IsSame(ne)) return ne;
  return TopoDS_Edge();
}

}  // namespace occ
