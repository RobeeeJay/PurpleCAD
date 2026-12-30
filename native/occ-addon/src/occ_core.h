// Shared declarations for the OCC core: the shape store, cancellation, and
// the selection / naming helpers the op files share.  Engine-independent --
// nothing here may include napi.h or JavaScriptCore (see occ_js.h).
#pragma once

#include "occ_js.h"
#include <BRepTools_History.hxx>

// ── Primitives ───────────────────────────────────────────────────────────
#include <BRepPrimAPI_MakeBox.hxx>
#include <BRepPrimAPI_MakeSphere.hxx>
#include <BRepPrimAPI_MakeCylinder.hxx>
#include <BRepPrimAPI_MakeCone.hxx>
#include <BRepPrimAPI_MakeTorus.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>

// ── Sweep / loft / shell ─────────────────────────────────────────────────
#include <BRepOffsetAPI_ThruSections.hxx>
#include <BRepOffsetAPI_MakePipe.hxx>
#include <BRepOffsetAPI_MakePipeShell.hxx>
#include <BRepOffsetAPI_MakeOffsetShape.hxx>
#include <BRepOffsetAPI_MakeThickSolid.hxx>
#include <BRepOffsetAPI_DraftAngle.hxx>
#include <BRepOffset_MakeOffset.hxx>
#include <gp_Pln.hxx>
#include <gp_Ax3.hxx>

// ── Helical thread (hole tool) ───────────────────────────────────────────
#include <Geom_CylindricalSurface.hxx>
#include <GCE2d_MakeSegment.hxx>
// Needed as COMPLETE types for the handle upcast below, which gcc will not
// form from forward declarations alone.
#include <Geom2d_Curve.hxx>
#include <Geom2d_TrimmedCurve.hxx>
#include <gp_Pnt2d.hxx>
#include <BRepLib.hxx>

// ── Wire / face builders (extrude) ──────────────────────────────────────
#include <BRepBuilderAPI_MakeEdge.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakeWire.hxx>
#include <BRepBuilderAPI_MakeVertex.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepBuilderAPI_GTransform.hxx>
#include <BRepBuilderAPI_MakeShape.hxx>
#include <BRepBuilderAPI_ModifyShape.hxx>
#include <gp_GTrsf.hxx>
#include <gp_Mat.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_Sewing.hxx>
#include <BRepBuilderAPI_MakeSolid.hxx>

// ── Boolean ops ──────────────────────────────────────────────────────────
#include <BRepAlgoAPI_Fuse.hxx>
#include <BRepAlgoAPI_Cut.hxx>
#include <BRepAlgoAPI_Common.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>

// ── Chamfer / fillet ────────────────────────────────────────────────────
#include <BRepFilletAPI_MakeChamfer.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepTools.hxx>
#include <ChFi3d_FilletShape.hxx>

// ── Cooperative cancel (long-op abort) ───────────────────────────────────
#include <Message_ProgressIndicator.hxx>
#include <Message_ProgressRange.hxx>

// ── Solid volume check (mesh-sew orientation guard) ─────────────────────
#include <BRepGProp.hxx>
#include <GProp_GProps.hxx>

// ── Signal → exception conversion (survive kernel faults) ───────────────
#include <OSD.hxx>

// ── Meshing + tessellation access ────────────────────────────────────────
#include <BRepMesh_IncrementalMesh.hxx>
#include <IMeshTools_Parameters.hxx>
#include <BRep_Tool.hxx>
#include <Poly_Triangulation.hxx>
#include <Poly_Triangle.hxx>

// ── Topology traversal ──────────────────────────────────────────────────
#include <TopExp_Explorer.hxx>
#include <TopExp.hxx>
#include <TopTools_IndexedDataMapOfShapeListOfShape.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <Bnd_Box.hxx>
#include <BRepBndLib.hxx>
#include <TopTools_ListOfShape.hxx>
#include <TopAbs_ShapeEnum.hxx>
#include <TopAbs_Orientation.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Vertex.hxx>
#include <TopoDS_Compound.hxx>
#include <TopTools_DataMapOfShapeInteger.hxx>
#include <Geom_Plane.hxx>
#include <TopoDS_Shell.hxx>
#include <BRep_Builder.hxx>
#include <ShapeFix_Shell.hxx>
#include <TopLoc_Location.hxx>

// ── Face-normal + edge-distance helpers ─────────────────────────────────
#include <BRepAdaptor_Surface.hxx>
#include <BRepAdaptor_Curve.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <Extrema_ExtFlag.hxx>
#include <Extrema_ExtAlgo.hxx>

// ── Math types ───────────────────────────────────────────────────────────
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Dir.hxx>
#include <gp_Ax1.hxx>
#include <gp_Ax2.hxx>
#include <gp_Trsf.hxx>

// ── STEP export ─────────────────────────────────────────────────────────
#include <STEPControl_Writer.hxx>
#include <STEPControl_StepModelType.hxx>
#include <STEPControl_Reader.hxx>
#include <IFSelect_ReturnStatus.hxx>

#include "mesh_tools.h"
#include "mesh_recognize.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <functional>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <map>
#include <memory>
#include <tuple>
#include <unordered_map>
#include <BRepTools.hxx>
#include <vector>

namespace occ {

using namespace occjs;

// Persistent topological naming: a stored shape carries a table of stable
// NAMES for its faces/edges, derived from creation provenance (which sketch
// entity / op produced them) rather than coordinates.  A selection stores a
// name; on rebuild the name resolves to the current subshape even after the
// geometry moved (a dimension edit), so chamfers/etc. stay bound to the
// intended face.  The maps hold the actual TopoDS_Shape subshapes of `shape`;
// they are valid only for THIS shape instance and are re-derived by each op.
struct ShapeRecord {
  TopoDS_Shape shape;
  std::map<std::string, TopoDS_Shape> faces;
  std::map<std::string, TopoDS_Shape> edges;
};

struct Vec3d { double x, y, z; };

struct FaceNormal { double x, y, z; bool valid; };

struct EdgeFaceSpec {
  // Edge endpoints (for edge selection), plus an optional resize-invariant
  // identifier: the two adjacent face normals (n1, n2).  When present these
  // are matched in preference to the endpoints, so a chamfer/fillet follows
  // its edge through a parametric resize that moves the endpoint coordinates.
  struct EdgeEp {
    double ax, ay, az, bx, by, bz;
    bool hasNormals;
    double n1x, n1y, n1z, n2x, n2y, n2z;
    // Persistent name (topological naming): the sorted pair of adjacent face
    // names.  Resolved directly before any coordinate/normal matching, so a rim
    // chamfer survives a re-tessellation that moves every vertex.
    std::string name;
    // Which way the edge runs at the pick's point b (a Fusion import's
    // picks): an angle chamfer measures its distance on the face whose
    // boundary runs that way, as Fusion does.  Absent, the reference face is
    // arbitrary.
    bool hasDir = false;
    double dx = 0, dy = 0, dz = 0;
  };
  // Face normal + optional centroid (for face selection), plus an optional
  // persistent name (topological naming) that resolves the exact face directly
  // when present, before any coordinate/normal matching.
  struct FaceNorm {
    double nx, ny, nz;
    bool hasCentroid;
    double cx, cy, cz;
    std::string name;
    // Curve detection (SelectSubGeoFaces): grow from the picked face across
    // edges where neighbouring faces meet within this angle -- the same rule
    // the hover highlight draws by -- so a click on a bore's wall takes the
    // whole wall.  0 = the picked face alone (and every older document).
    double smoothDeg = 0;
    // The point lies ON the face (the Fusion import's picks): only a face it
    // is on, facing the pick's way there, will do (SelectSubGeoFaces).
    bool onFace = false;
  };
  std::vector<EdgeEp> edges;
  std::vector<FaceNorm> faces;
};


// One selected edge plus an adjacent reference face (used only by the angle
// chamfer's AddDA; null for fillets / symmetric chamfers).
struct SelectedEdge {
  TopoDS_Edge edge;
  TopoDS_Face refFace;
};


// ── Kernel (occ_kernel.cc) ───────────────────────────────────────────────

Message_ProgressRange CancelRange();
bool CancelRequested();
void SetCancelFlag(volatile int32_t* flag);
// Gives up any work still running `seconds` from now; 0 lifts the limit.
// Returns whether the limit before this one was passed.
bool SetTimeLimit(double seconds);

int StoreRecord(const TopoDS_Shape& s,
                std::map<std::string, TopoDS_Shape> faces,
                std::map<std::string, TopoDS_Shape> edges);
int StoreShape(const TopoDS_Shape& s);
TopoDS_Shape FetchShape(int id);
ShapeRecord FetchRecord(int id);
void ReleaseStored(int id);
void ClearStore();

// A slow op's result, kept under a digest of the shapes it was built from
// (and `op`, which must hold every other argument).
using Digest = std::pair<uint64_t, uint64_t>;
Digest DigestOf(const std::string& op, const std::vector<TopoDS_Shape>& in);
TopoDS_Shape RememberedOr(const Digest& key,
                          const std::function<TopoDS_Shape()>& build);
int RememberedHits();
size_t StoreSize();

gp_Trsf BuildTransform(double tx, double ty, double tz, double rx, double ry,
                       double rz, double scale = 1.0);
void TessellateInto(const TopoDS_Shape& shape, double linearDeflection,
                    std::vector<float>& positions,
                    std::vector<uint32_t>& indices,
                    std::vector<uint32_t>* edges = nullptr);
long OpenEdgeCount(const TopoDS_Shape& shape, double deflection);

// ── Selection and naming (occ_select.cc) ────────────────────────────────

EdgeFaceSpec ParseSubGeo(Js& js, Val subGeo);
bool EdgeMatchesEndpoints(const TopoDS_Edge& edge, const Vec3d& posA,
                          const Vec3d& posB, double eps = 1e-3);
bool EdgeMidpointOnSegment(const TopoDS_Edge& edge, const Vec3d& a,
                           const Vec3d& b, double tol);
FaceNormal ComputeFaceNormal(const TopoDS_Face& face);
std::vector<FaceNormal> EdgeAdjacentNormals(
    const TopoDS_Edge& edge,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaceMap);
std::map<std::string, TopoDS_Shape> PropagateFaceNames(
    BRepBuilderAPI_MakeShape& mk, const TopoDS_Shape& result,
    const std::map<std::string, TopoDS_Shape>& inFaces);
std::map<std::string, TopoDS_Shape> RemapFaceNames(
    BRepBuilderAPI_ModifyShape& mk,
    const std::map<std::string, TopoDS_Shape>& inFaces);
std::map<std::string, TopoDS_Shape> NamePrimitiveFaces(
    const TopoDS_Shape& shape);
std::map<std::string, TopoDS_Shape> NameEdgesByFacePairs(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>& faceNames);
int StoreNamedSolid(const TopoDS_Shape& s,
                    std::map<std::string, TopoDS_Shape> faces);
TopoDS_Face ResolveNamedFace(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>* named,
    const std::string& name);
TopoDS_Edge ResolveNamedEdge(
    const TopoDS_Shape& shape,
    const std::map<std::string, TopoDS_Shape>* named,
    const std::string& name);
TopoDS_Face MostCommonAdjacentFace(const TopoDS_Shape& shape,
                                   const std::vector<SelectedEdge>& edges);
std::vector<SelectedEdge> SelectSubGeoEdges(
    const TopoDS_Shape& shape, const EdgeFaceSpec& spec,
    const std::map<std::string, TopoDS_Shape>* namedFaces = nullptr,
    const std::map<std::string, TopoDS_Shape>* namedEdges = nullptr);
std::vector<TopoDS_Face> SelectSubGeoFaces(
    const TopoDS_Shape& shape, const EdgeFaceSpec& spec,
    const std::map<std::string, TopoDS_Shape>* namedFaces = nullptr);

// UnifySameDomain on a copy of a body, except that faces of one periodic
// surface are never merged into a face that goes more than a full turn round
// it, nor one left broken (occ_modify.cc).  `history` maps the body's edges and
// faces to the result's.
struct Unified {
  TopoDS_Shape shape;
  Handle(BRepTools_History) history;
};
Unified UnifyWithinATurn(const TopoDS_Shape& body);
// Does a face go more than one period round its surface (occ_modify.cc)?
bool WiderThanATurn(const TopoDS_Face& face);

// A bevel that came back broken (occ_bevel.cc): its own type, so the retries
// that fix sliver faces are skipped for a distance that is simply too big.
struct InvalidBevel : std::runtime_error {
  using std::runtime_error::runtime_error;
};
bool BevelBrokeBody(const TopoDS_Shape& result, const TopoDS_Shape& source);
// Whether a fillet only took from the body at its outside edges, and only put
// on at its inside ones.  MakeFillet can fill in a notch and call it done.
bool GoesOneWay(const TopoDS_Shape& before, const TopoDS_Shape& after,
                const std::vector<TopoDS_Edge>& picked, double r);
// Every edge a fillet rounds: a pick's, and those it carries smoothly on along.
std::vector<TopoDS_Edge> RoundedBy(const BRepFilletAPI_MakeFillet& mk);
// Whether each face a round of `r` made is one a ball that size leaves rolling
// against the body as it was, to `within` of its radius.
bool RollsTrue(const TopoDS_Shape& before, const TopoDS_Shape& after, double r,
               double within);
// How far that ball goes through a face that carries smoothly on from one it
// rolls along, where the round went straight on instead of turning with it.
double RollsInto(const TopoDS_Shape& before, const TopoDS_Shape& after,
                 double r);
// Throws InvalidBevel when `result` is worse than `source`; with `repair`,
// first tries a fixed copy.
TopoDS_Shape RequireValidBevel(const TopoDS_Shape& result, const char* what,
                               const TopoDS_Shape& source, bool repair = false);
// The same, with the faces of `result` that are one merged where that leaves
// it as sound as it was.
TopoDS_Shape RequireMergedBevel(const TopoDS_Shape& result, const char* what,
                                const TopoDS_Shape& source, bool repair = false);

// A bevel as wide as a face beside its edge, taking the whole of that face
// (straight edges and arcs); null when it isn't one.  `angle` and `other` are
// a chamfer's angle or second distance.
TopoDS_Shape BevelThroughFace(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double d, bool round, double angle = 0,
                              double other = 0);
// The picked edges in runs that touch end to end.
std::vector<std::vector<SelectedEdge>> ChainsOf(
    const std::vector<SelectedEdge>& picked);
// The bevel built a hair smaller and run on to the end of the face it nearly
// takes (occ_face_end.cc); null when it isn't one.  `build(k)` makes it at k
// times its size, `size` is its longest leg.
TopoDS_Shape BevelToFaceEnd(const TopoDS_Shape& shape, double size,
                            const char* what,
                            const std::function<TopoDS_Shape(double)>& build);
// A bevel round flat faces that runs into something, made on a block of just
// the picked outline and cut from what lies under each face
// (occ_block_bevel.cc); null when the edges aren't such rims.  `size` is its
// longest leg, `bevel` makes it on the block, or gives null.
TopoDS_Shape BevelOnBlock(
    const TopoDS_Shape& body, const std::vector<SelectedEdge>& picked,
    double size, const char* what,
    const std::function<TopoDS_Shape(const TopoDS_Shape&,
                                     const std::vector<SelectedEdge>&)>& bevel);
// A chamfer round the flat face the edges share, past rounded corners no wider
// than it (occ_corner_chamfer.cc): `amount` on each pick's reference face,
// `other` on the face beside it.  Null when it has no such corner.
TopoDS_Shape ChamferPastCorners(const TopoDS_Shape& block,
                                const std::vector<SelectedEdge>& edges,
                                double amount, double other);
// A way of bevelling some of a body's edges; null, or a throw, when it isn't
// for them.
using BevelWay = std::function<TopoDS_Shape(
    const TopoDS_Shape&, const std::vector<SelectedEdge>&)>;
// Puts a body back as it was unless something was made of it.  OCC writes into
// the shape it is given: a fillet it goes on to refuse has by then widened the
// body's tolerances and replaced its curves, and left a chess box's invalid for
// every way tried after it and for the next step of its import
// (occ_bevel_check.cc).
class AsItWas {
 public:
  explicit AsItWas(const TopoDS_Shape& body);
  ~AsItWas();
  // What was made, null or not: the body keeps what a result shares with it.
  TopoDS_Shape Made(const TopoDS_Shape& made);

 private:
  struct Parts;
  std::unique_ptr<Parts> was_;
};
// The first of `ways` that bevels the edges, or null.
TopoDS_Shape FirstBevel(const std::vector<BevelWay>& ways,
                        const TopoDS_Shape& body,
                        const std::vector<SelectedEdge>& edges);
double LengthOf(const std::vector<SelectedEdge>& edges);
// Whether an edge of one and an edge of the other, both of one face, are less
// than two bevels apart clear of their ends.  Rounds that near aren't
// made on the same body: the second rests on what the first left
// (occ_bevel_thin.cc).
bool RunTogether(const TopoDS_Shape& body, const std::vector<SelectedEdge>& a,
                 const std::vector<SelectedEdge>& b, double size);
// The angle between two edges at the vertex they share: none where the outline
// folds back on itself, a straight angle where it runs on.  A right angle when
// they don't meet there.
double AngleAt(const TopoDS_Edge& a, const TopoDS_Edge& b,
               const TopoDS_Vertex& at);
// The picks and every edge that runs smoothly on from one round a flat face.
std::vector<SelectedEdge> WithSmoothNeighbours(
    std::vector<SelectedEdge> picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces);
// How far what a bevel took may differ from what it should: 0.02%, what two
// readings of a body `whole` big differ by, and the skin as thick as the
// body's own tolerance over `area`, which is a bevel's reach times its
// length.  A spool guide from Fusion is loose by 9 um.
double BevelSlack(const TopoDS_Shape& body, double whole, double piece,
                  double area);
// Each chain of picked edges bevelled on the result of the last, by the first
// of `ways` that works (occ_face_end.cc); null when there is only one chain,
// one can't be bevelled, or two run into each other.
TopoDS_Shape BevelInTurn(const TopoDS_Shape& shape,
                         const std::vector<SelectedEdge>& picked, double size,
                         const std::vector<BevelWay>& ways);
// Each chain bevelled on the body by itself, and what it takes off cut from
// it (occ_block_bevel.cc); null as above, or when one adds material.
// A bevel with a hole, a slot or a pocket in its way: made with the hollow
// closed up, and what it took taken off the body (occ_bevel_past.cc).  Null
// when nothing is in its way, or it would hang over the hollow.  Asked
// `first`, before OCC, it looks for hollows only as far as the bevel goes and
// lets half the bevel fall in them: what comes after it is silently wrong.
TopoDS_Shape BevelPastHollows(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double size, const char* what,
                              const std::vector<BevelWay>& ways,
                              bool first = false);
// A round over notches in the side of its edge, whatever its edge and walls
// (occ_bevel_past.cc); null when there are none.  Only those too shallow to
// take the ball off both its faces, or with `any` the deep ones as well.
// `fillet` rounds the body with them filled in.
TopoDS_Shape FilletOverNotches(const TopoDS_Shape& body,
                               const std::vector<SelectedEdge>& picked,
                               double r, bool any, const BevelWay& fillet);
// Rounds that run straight on past a step back in their wall, smaller than the
// radius, where Fusion's do (occ_bevel_jog.cc); null when there is none, or it
// can't be filled in.  `smaller` are the edges the same fillet rounds by less:
// it is only done at a step whose corner is one of them.
// `fillet` rounds the body with its steps filled.
TopoDS_Shape FilletPastSteps(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const std::vector<TopoDS_Edge>& smaller,
                             const BevelWay& fillet);
// The faces the ones beside the picks (or `only` one of them) run smoothly on
// into, nearer than `reach` along most of a pick.
std::vector<TopoDS_Face> CarriedOn(
    const std::vector<SelectedEdge>& picked,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces, double reach,
    const TopoDS_Face* only = nullptr);
// Whether a point lies over one of the faces, no further off than half `r`.
bool OnAnyOf(const std::vector<TopoDS_Face>& faces, const gp_Pnt& p, double r);
// Whether a face neither beside the picks nor at their ends comes nearer them
// than the bevel reaches.
bool InTheWayOf(const TopoDS_Shape& body,
                const std::vector<SelectedEdge>& picked, double size);
// Whether a round's ball touches both faces along most of these outside edges.
// Where the body is too narrow for that, the round rests on its far edge
// (BevelThroughFace).
bool TouchesBoth(const TopoDS_Shape& body,
                 const std::vector<SelectedEdge>& picked, double r);
// Whether a round rests on the rim of a hole or notch, or the foot of something
// standing, that the wall goes on past.  MakeFillet squeezes the ball in
// between that and the edge and calls it done; Fusion's runs on as if nothing
// were there.  A wall that goes no further is another matter (TouchesBoth).
bool RestsOnObstacle(const TopoDS_Shape& before, const TopoDS_Shape& after,
                     const std::vector<TopoDS_Edge>& picked, double r);

// Whether the faces round these can be run on until they meet without OCC
// taking minutes over it (occ_face_end.cc).
bool ClosesQuickly(const TopoDS_Shape& s, const std::vector<TopoDS_Face>& strips);

// The pick on a body that has changed elsewhere; a null edge when it's gone.
SelectedEdge SamePickIn(const TopoDS_Shape& body, const SelectedEdge& pick);

TopoDS_Shape BevelApart(const TopoDS_Shape& body,
                        const std::vector<SelectedEdge>& picked, double size,
                        const char* what, const std::vector<BevelWay>& ways,
                        bool eachEdge = false);

// A round along straight edges with a hole, a notch or a post in its way
// (occ_bevel_along.cc); null when nothing is, or when it isn't one it can build.
// Between faces that aren't square to each other too when asked, and then with
// nothing in the way as well: MakeFillet has refused those.
TopoDS_Shape FilletAlong(const TopoDS_Shape& body,
                         const std::vector<SelectedEdge>& picked, double r,
                         bool square = true);
// A round past holes and notches along lines and arcs that run smoothly on into
// each other, over a notch too, swept along them (occ_bevel_swept.cc); null
// when nothing is in its way, when something stands on a wall there, or when
// it isn't one that can be.
TopoDS_Shape FilletSwept(const TopoDS_Shape& body,
                         const std::vector<SelectedEdge>& picked, double r);
// Whether a round goes on past an end of a pick, a line or an arc, where no
// other of `all` meets it: the ball still touches one of its two faces there,
// under a notch or over a step shallower than it (occ_bevel_gaps.cc).
bool GoesOnPast(const TopoDS_Shape& body,
                const std::vector<SelectedEdge>& picked,
                const std::vector<SelectedEdge>& all, double r);

// Several bevels, each made on `body` as it was, as one (occ_bevel_sets.cc).
// Throws when they can't be put together.
TopoDS_Shape BevelsTogether(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Shape>& each,
                            const char* what);

// Rounds on both edges of a face too narrow for them: the face goes and one
// round joins those beyond it (occ_bevel_strip.cc); null when none is.
TopoDS_Shape FilletOverStrip(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const std::vector<BevelWay>& ways);
// MakeFillet and nothing else on these edges; null where it fails or breaks the
// body.  `last` is given its last try, for what that says is at fault.
TopoDS_Shape RoundPlain(
    const TopoDS_Shape& body, const std::vector<TopoDS_Edge>& edges, double r,
    std::unique_ptr<BRepFilletAPI_MakeFillet>* last = nullptr);
// The same with its other surfaces and starts, each result held to RollsTrue.
TopoDS_Shape RoundOtherwise(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& edges, double r);
// The same, or one chain of them after another where they fail together.
TopoDS_Shape RoundRuns(const TopoDS_Shape& body,
                       const std::vector<TopoDS_Edge>& picks, double r);
// Rounds of half a wall's thickness on both sides of it, inside corners first;
// null when that isn't what stops them (occ_bevel_strip.cc).
TopoDS_Shape FilletBySides(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r);
// Whether a picked inside corner ends flush with the side of a picked rim, at
// an edge nobody picked (occ_bevel_foot.cc).
bool HasFlushFoot(const TopoDS_Shape& body,
                  const std::vector<SelectedEdge>& picked, double r);
// Rounds on both edges of a straight wall's top, less than twice the radius
// thick; null when there is no such wall (occ_bevel_thin.cc).
TopoDS_Shape FilletThinWall(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked, double r,
                            const std::vector<BevelWay>& ways);

// Rounds that end where earlier ones meet, made together with those
// (occ_bevel_rounds.cc); null when there are none there.
TopoDS_Shape FilletWithRounds(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked,
                              double r);

// Each smooth run of the picks rounded after another, in whichever order goes,
// for picks whose rounds run on until they meet (occ_bevel_order.cc).
TopoDS_Shape FilletRunsInTurn(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet);
// 1 for an outside edge, -1 for an inside one, 0 for one its faces run smoothly
// over or that hasn't got two (occ_bevel_order.cc).
int TurnOf(const TopoDS_Edge& edge,
           const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces);
// The edges among `edges` along what is left of `pick`, an edge the body had
// before.
std::vector<SelectedEdge> LeftOf(const TopoDS_Edge& pick,
                                 const TopTools_IndexedMapOfShape& edges);
// Each smooth run of the picks rounded after another, in whichever order goes,
// for picks whose rounds run on until they meet (occ_bevel_order.cc).
TopoDS_Shape FilletRunsInTurn(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet);
// A round on the rim of a flat wall, past what stands on the wall beside it
// (occ_bevel_posts.cc); null when nothing does.
TopoDS_Shape FilletPastPosts(const TopoDS_Shape& body,
                             const std::vector<SelectedEdge>& picked, double r,
                             const BevelWay& fillet);

// Runs of picks one after another, each on a block of the body cut out round it
// and put back; null when one can't be (occ_bevel_blocks.cc).
TopoDS_Shape FilletInBlocks(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked, double r,
                            const BevelWay& hard);

// Rounds round one face, down to flat walls that meet at inside corners: each
// wall's slab of the body rounded by itself, with nothing in front of it, and
// put together, so that the rounds run on until they meet.
TopoDS_Shape FilletWallsApart(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet);
// What stands on a flat face over the patch with that corner and sides, its foot
// carried down through the face the way it rises (occ_bevel_posts.cc).  Null
// when nothing does; false when it doesn't rise the same all the way, where how
// it goes on down isn't known.
bool StandingOn(
    const TopoDS_Shape& body, const gp_Pnt& corner, const gp_Vec& x,
    const gp_Vec& y, const gp_Dir& up, double r,
    const std::function<bool(const std::vector<TopoDS_Face>&)>& footed,
    TopoDS_Shape& kept);
// The odd one out first where inside and outside picks meet at a corner, then
// the others over its round (occ_bevel_order.cc); null when no corner is so.
TopoDS_Shape FilletOddFirst(const TopoDS_Shape& body,
                            const std::vector<SelectedEdge>& picked,
                            const BevelWay& fillet);
// The picks on a post first, then the edge it stands over (occ_bevel_order.cc).
TopoDS_Shape FilletPostsFirst(const TopoDS_Shape& body,
                              const std::vector<SelectedEdge>& picked, double r,
                              const BevelWay& fillet);
// A fillet in parts: what OCC can round in one go, and each place that stops it
// by itself, with `hard` where OCC can't (occ_bevel_parts.cc); null when one of
// them can't be made.  Given `careful`, each hole or post within the round's
// reach is such a place from the start, made by that way alone, and it's null
// when there is none.
TopoDS_Shape FilletInParts(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r,
                           const BevelWay& hard, const BevelWay& careful = {});

// A round in the corner over a flat ledge narrower than it, of any outline
// (occ_bevel_ledge.cc); null when the picks aren't all such corners.
TopoDS_Shape FilletOnLedge(const TopoDS_Shape& body,
                           const std::vector<SelectedEdge>& picked, double r);

// A round wider than a face beside its edge is tall, run over that face and
// cut off where it meets the face beyond (occ_overflow.cc); null if not so, or
// if that differs from the round Fusion makes by more than a micron.
TopoDS_Shape FilletOverflow(const TopoDS_Shape& body,
                            const std::vector<TopoDS_Edge>& edges, double r);

// A closed loop in the XY plane from its polygon and packed curve runs
// (occ_build.cc): exact edges where a run gives them, straight ones between.
TopoDS_Wire PlanarLoopWire(const double* pts, size_t n, const double* runs,
                           size_t runsLen);

// The widest tolerance of a vertex of `s`, which is how a gap or a misplaced
// edge passes BRepCheck.
double Loosest(const TopoDS_Shape& s);

// A boolean whose volumes add up (occ_boolean_check.cc).
enum class BooleanKind { Union, Cut, Common };
TopoDS_Shape BalancedBoolean(BooleanKind kind, const TopTools_ListOfShape& args,
                             const TopTools_ListOfShape& tools, double fuzzy);

// A shape's signed volume, each face to `eps` of what it adds (occ_io.cc).
// BRepGProp's plain integral has a fixed order and was 6% off on a meter's
// case, and -25 for 21 on two bodies 500 apart, so it can't decide anything.
double AdaptiveVolume(const TopoDS_Shape& shape, double eps);
// The volume `before` lost in becoming `after`.  The faces they share cancel
// out, so only the changed ones are measured: a stand of spline faces took
// 24 s to measure whole.
double VolumeLost(const TopoDS_Shape& before, const TopoDS_Shape& after,
                  double eps);
// How much material `after` has lost of `before` inside `room`, not a number
// when that can't be cut out (occ_offset_cells.cc).  Taken over a whole body the
// difference drowns in how well its volume can be worked out: a speaker's back
// lost what it should to 1e-5 and measured 0.3% short.
double LostWithin(const Bnd_Box& room, const TopoDS_Shape& before,
                  const TopoDS_Shape& after, double want);

// Whether two cylinders are the same surface.
bool SameCylinder(const gp_Cylinder& a, const gp_Cylinder& b);

// Whether a flat, sloping face could be a chamfer Fusion carries along with
// the face beside it (occ_offset_prism.cc).
bool CouldBeChamfer(const TopoDS_Face& g, const TopoDS_Edge& edge,
                    const gp_Dir& out,
                    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces);
// Offset Faces from the pieces the surfaces round the faces cut the body into
// (occ_offset_cells.cc), for what BRepOffset refuses; null when it can't tell.
TopoDS_Shape OffsetByCells(const TopoDS_Shape& body,
                           const std::vector<TopoDS_Face>& faces,
                           double distance);

// Offset Faces where the push/pull prism is the offset (occ_offset_prism.cc).
// A column the prisms need beside them: `edge` swept along `a`, then `b`.
struct EdgeColumn {
  TopoDS_Edge edge;
  gp_Vec a, b;
};
// What `face`'s prism must leave: material under a wall that slopes in over
// the space the face moves into.
struct FaceWedge {
  TopoDS_Face face;
  TopoDS_Shape wedge;
};
// The outward normal of `face` at fraction `t` along `edge`.
bool NormalAlongEdge(const TopoDS_Face& face, const TopoDS_Edge& edge,
                     double t, gp_Dir& out);
// Whether offsetting `faces` by `distance` is the same solid as sweeping each
// into a prism, plus the `columns` it needs.
bool PrismMatchesOffset(const TopoDS_Shape& shape,
                        const std::vector<TopoDS_Face>& faces, double distance,
                        std::vector<EdgeColumn>* columns,
                        std::vector<FaceWedge>* wedges,
                        std::vector<TopoDS_Shape>* bands);
// What pushing in `faces[which]`, a cylinder, takes from the body: `tool` to
// cut it with, null when the offset is something else, and the least and most
// it can take.
struct CylinderBand {
  TopoDS_Shape tool;
  double least = 0, most = 0;
};
CylinderBand BandUnderCylinder(const TopoDS_Shape& shape,
                               const std::vector<TopoDS_Face>& faces,
                               size_t which, double distance);
// What offsetting `face` by `vec` adds or takes away, its chamfers carried.
TopoDS_Shape OffsetColumn(
    const TopoDS_Face& face, const gp_Vec& vec, const gp_Dir& out,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces);

// ── Exported functions (registered in occ_io.cc) ────────────────────────

// occ_build.cc
Val PingStr(Js& js);
Val MakeBox(Js& js);
Val MakeSphere(Js& js);
Val MakeCylinder(Js& js);
Val MakeCone(Js& js);
Val MakeEllipticCone(Js& js);
Val MakeTorus(Js& js);
Val MakeExtrude(Js& js);
Val MakeRevolve(Js& js);
Val MakePipe(Js& js);
Val MakeLoft(Js& js);
Val TransformShape(Js& js);
Val MirrorShape(Js& js);
Val RotateShapeAxis(Js& js);
Val ScaleShape(Js& js);
Val ScaleShapeXYZ(Js& js);
// occ_modify.cc
Val BooleanOp(Js& js);
Val ChamferShape(Js& js);
Val FilletShape(Js& js);
Val FullRoundFaces(Js& js);
Val DraftFaces(Js& js);
Val MakeShell(Js& js);
Val DeleteFaces(Js& js);
Val MakeHole(Js& js);
Val MakeThread(Js& js);
Val EnrichSubGeo(Js& js);
// occ_pushpull.cc
Val PushPullFaces(Js& js);
// occ_wrap.cc
Val MakeWrappedRelief(Js& js);
// occ_io.cc
Val TessellateShape(Js& js);
Val FaceNames(Js& js);
Val NamedFacePoint(Js& js);
Val FaceOutline(Js& js);
Val ReleaseShape(Js& js);
Val ShapeVolume(Js& js);
Val ShapeDistance(Js& js);
Val ShapeToBrep(Js& js);
Val ShapeFromBrep(Js& js);
Val ClearAll(Js& js);
Val ShapeCount(Js& js);
Val SetCancelBuffer(Js& js);
Val TimeLimit(Js& js);
Val ExportSTEP(Js& js);
Val ImportSTEP(Js& js);
Val ShapeSolids(Js& js);
Val SeparateSolids(Js& js);
Val MakeCompound(Js& js);
Val MakeSolidFromMesh(Js& js);
Val RebuildSurfaces(Js& js);
Val MakeCubeTessellated(Js& js);

}  // namespace occ
