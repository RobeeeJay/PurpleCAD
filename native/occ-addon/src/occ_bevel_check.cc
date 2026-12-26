// Whether a bevel, or anything else that cuts an edge away (the full round,
// occ_round.cc), left the body sound, and what can be mended when it didn't.
#include "occ_core.h"
#include <BRepBuilderAPI_Copy.hxx>
#include <ShapeFix_Shape.hxx>
#include <ShapeFix_Wireframe.hxx>

namespace occ {

// A chamfer or fillet bigger than the material it runs into -- two bevels
// meeting across a tooth tip narrower than twice the distance, say -- can come
// back from MakeChamfer / MakeFillet as IsDone() with a solid whose faces
// overlap and whose surface isn't closed.  Tessellated, that shows as
// triangles spanning the air between features.  Treat it as the failure it is,
// so the next attempt runs and, failing all, the user gets the "try a smaller
// distance" error instead of a broken solid.
//
// InvalidBevel (occ_core.h) is its own type so a bevel's retries are
// skipped: they exist for sliver faces and hairline seams that make OCC
// refuse, and cannot shrink a distance that is simply too big -- on a
// many-edged rim each retry is another full bevel, and the refusal took 48 s
// with them.

// How many of a shape's faces are invalid; one that is only wrong as a whole
// counts as one.
static int InvalidFaces(const TopoDS_Shape& s) {
  const BRepCheck_Analyzer check(s);
  if (check.IsValid()) return 0;
  int n = 0;
  for (TopExp_Explorer f(s, TopAbs_FACE); f.More(); f.Next())
    if (!check.IsValid(f.Current())) n++;
  return std::max(n, 1);
}

// The body a bevel started from is judged against on every try, and counting
// it took nearly all the time of a refusal on a big one (a fillet itself 1%),
// so the last one's counts are kept.  Holding the shape keeps its address from
// being given to another.
struct SourceCounts {
  TopoDS_Shape shape;
  int invalid = -1;
  long open = -2;
};

static SourceCounts& CountsOf(const TopoDS_Shape& source) {
  static thread_local SourceCounts last;
  if (!last.shape.IsPartner(source)) {
    last = SourceCounts();
    last.shape = source;
  }
  return last;
}

static int SourceInvalidFaces(const TopoDS_Shape& source) {
  SourceCounts& c = CountsOf(source);
  if (c.invalid < 0) c.invalid = InvalidFaces(source);
  return c.invalid;
}

static long SourceOpenEdges(const TopoDS_Shape& source) {
  SourceCounts& c = CountsOf(source);
  if (c.open < -1) c.open = OpenEdgeCount(source, 0.01);
  return c.open;
}

// Did the bevel break the body?  Judged against the user's body as it was,
// not against an ideal: an imported mesh can arrive already failing BRepCheck
// or with a sliver gap in its surface (MultiSystem2's base has 3 open edges,
// from degenerate triangles a Split left in its mesh), and holding the result
// to a standard its source never met refused EVERY chamfer on it, at any size.
// Nor against the merged copy a retry bevels: merging can itself open the
// mesh (3 open edges to 7 on that base).  A bevel that makes the body worse --
// the broken bevels this check exists for open hundreds of edges -- is still
// refused.
bool BevelBrokeBody(const TopoDS_Shape& result, const TopoDS_Shape& source) {
  const int invalid = InvalidFaces(result);
  if (invalid > 0 && invalid > SourceInvalidFaces(source)) return true;
  const long open = OpenEdgeCount(result, 0.01);
  if (open < 0) return true;
  if (invalid == 0 && open == 0) return false;
  const long sourceOpen = SourceOpenEdges(source);
  return sourceOpen < 0 || open > sourceOpen;
}
// OCC's fillet can come back closed and geometrically sound yet failing
// BRepCheck, its new face flagged unorientable: Base's +x -z corner in the Pi
// 3 case, filleted with its +x +z corner in one build (as the tool appends
// it), at every radius.  The fillet face is a quarter of a cylinder whose arc
// starts exactly on the cylinder's 0 / 2 pi seam, and OCC gave the two arcs
// parameter-space curves at u -2 pi .. -3 pi / 2 and the two straight edges
// curves at u = pi / 2 and 0: the same places, a whole turn apart.  The wire
// closes in 3D but not in (u, v), so BRepCheck calls it NotClosed and the
// face unorientable.  Shifting those curves by the period alone makes the
// solid valid (ShapeFix_Wire::FixShifted, measured); ShapeFix_Shape does that
// among its fixes.  Only such a result is repaired: already as closed as the
// body was, valid after the repair, and the same volume -- the broken bevels this check
// exists for open hundreds of mesh edges and stay refused.
static TopoDS_Shape RepairedBevel(const TopoDS_Shape& result,
                                  const TopoDS_Shape& source) {
  const long open = OpenEdgeCount(result, 0.01);
  if (open < 0 || (open > 0 && open > SourceOpenEdges(source)))
    return TopoDS_Shape();
  ShapeFix_Shape fix(result);
  fix.Perform();
  const TopoDS_Shape fixed = fix.Shape();
  if (fixed.IsNull() || BevelBrokeBody(fixed, source)) return TopoDS_Shape();
  GProp_GProps was, now;
  BRepGProp::VolumeProperties(result, was);
  BRepGProp::VolumeProperties(fixed, now);
  const double v = std::abs(was.Mass());
  if (!(v > 0) || std::abs(now.Mass() - was.Mass()) > 1e-6 * v)
    return TopoDS_Shape();
  return fixed;
}

// How many of a shape's edges have no length.
static int PointEdges(const TopoDS_Shape& s) {
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(s, TopAbs_EDGE, edges);
  int n = 0;
  for (int k = 1; k <= edges.Extent(); k++) {
    const TopoDS_Edge& e = TopoDS::Edge(edges(k));
    TopoDS_Vertex a, b;
    TopExp::Vertices(e, a, b);
    if (BRep_Tool::Degenerated(e) || a.IsNull() || b.IsNull() ||
        BRep_Tool::Pnt(a).Distance(BRep_Tool::Pnt(b)) > 1e-7)
      continue;
    GProp_GProps g;
    BRepGProp::LinearProperties(e, g);
    if (g.Mass() < 1e-7) n++;
  }
  return n;
}

// A bevel's result with the edges of no length it made closed up to a point.
// Cut away at a corner whose vertex has a loose tolerance (0.1 um and more on
// a body that was once a mesh), a piece can leave two vertices on the same
// spot and an edge between them.  A fan duct's chamfer did: valid, closed and
// the right volume, it fused with a box far away and was cut in two, and then
// lost every face to the first body that touched that corner.
static TopoDS_Shape WithoutPointEdges(const TopoDS_Shape& result,
                                      const TopoDS_Shape& source) {
  const int before = PointEdges(result);
  if (before == 0 || before <= PointEdges(source)) return result;
  Handle(ShapeFix_Wireframe) fix =
      new ShapeFix_Wireframe(BRepBuilderAPI_Copy(result).Shape());
  fix->SetPrecision(1e-7);
  fix->SetMaxTolerance(1e-7);
  fix->ModeDropSmallEdges() = true;
  fix->FixSmallEdges();
  const TopoDS_Shape fixed = fix->Shape();
  if (fixed.IsNull() || PointEdges(fixed) > PointEdges(source) ||
      BevelBrokeBody(fixed, source))
    return {};
  return fixed;
}

// `repair` only where the caller uses the shape returned.  A chamfer run into
// a flange its face is flush with needs it as much as the fillets above.
TopoDS_Shape RequireValidBevel(const TopoDS_Shape& result, const char* what,
                               const TopoDS_Shape& source, bool repair) {
  const TopoDS_Shape sound = !BevelBrokeBody(result, source) ? result
                             : repair ? RepairedBevel(result, source)
                                      : TopoDS_Shape();
  const TopoDS_Shape mended =
      sound.IsNull() ? sound : WithoutPointEdges(sound, source);
  if (mended.IsNull()) {
    const std::string size =
        std::string(what) == "fillet" ? "radius" : "distance";
    throw InvalidBevel("The " + std::string(what) + " doesn't fit here — try "
                       "a smaller " + size + ".");
  }
  return mended;
}

}  // namespace occ
