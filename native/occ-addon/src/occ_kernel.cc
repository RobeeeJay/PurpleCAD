// The shape store, cooperative cancel, transforms and tessellation.

#include "occ_core.h"
#include <Poly_PolygonOnTriangulation.hxx>
#include <TColStd_Array1OfInteger.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BinTools.hxx>
#include <chrono>
#include <list>
#include <streambuf>

namespace occ {

static std::unordered_map<int, ShapeRecord> g_shapes;
static std::atomic<int> g_nextId{1};
static std::mutex g_mu;

// ── Cooperative cancel ───────────────────────────────────────────────────
// A long OCC build (boolean/chamfer/loft/…) is a single synchronous native
// call; the JS thread hosting it is blocked and can't receive a "cancel"
// message.  So the cancel flag lives in a SharedArrayBuffer written by ANOTHER
// thread (the Electron main process) and read here — OCC's builders poll
// UserBreak() through a Message_ProgressRange and throw when it flips, aborting
// the op mid-flight and freeing the CPU.  g_cancelPtr aliases the SAB's first
// int32 (0 = run, non-0 = cancel); it never moves (a SAB never detaches).
static volatile int32_t* g_cancelPtr = nullptr;

// Past this moment the running work is given up as if cancelled.  Kept until
// the limit is set again, so what one step does in several ops shares it.
static std::chrono::steady_clock::time_point g_deadline;
static bool g_limited = false;
static bool g_late = false;

static bool GiveUp() {
  if (g_cancelPtr != nullptr && *g_cancelPtr != 0) return true;
  if (!g_limited || std::chrono::steady_clock::now() < g_deadline) return false;
  g_late = true;
  return true;
}

bool SetTimeLimit(double seconds) {
  const bool late = g_late;
  g_late = false;
  g_limited = seconds > 0;
  if (g_limited)
    g_deadline = std::chrono::steady_clock::now() +
                 std::chrono::milliseconds(std::llround(seconds * 1000));
  return late;
}

class CancelIndicator : public Message_ProgressIndicator {
 public:
  Standard_Boolean UserBreak() override { return GiveUp(); }
  // Pure virtual in Message_ProgressIndicator; we don't render progress, only
  // poll UserBreak, so this is a no-op.
  void Show(const Message_ProgressScope&, const bool) override {}
};

// Fresh range for one build; a static indicator is fine (only UserBreak
// matters, the progress fraction is unused).  The returned range references the
// indicator's root scope for the duration of the Build() call it's passed to.
Message_ProgressRange CancelRange() {
  static Handle(CancelIndicator) ind = new CancelIndicator();
  return ind->Start();
}

// Direct flag read for OUR OWN hot loops (per-triangle face building etc.),
// which aren't OCC algorithms and so never get a Message_ProgressRange.  Poll
// this every N iterations and throw to abort — the only way to make those
// stages cancellable.
bool CancelRequested() { return GiveUp(); }

// The flag the host flips to abort: the Electron worker's SharedArrayBuffer
// (setCancelBuffer), or any int32 a native host owns.
void SetCancelFlag(volatile int32_t* flag) { g_cancelPtr = flag; }

int StoreRecord(const TopoDS_Shape& s,
                       std::map<std::string, TopoDS_Shape> faces,
                       std::map<std::string, TopoDS_Shape> edges) {
  int id = g_nextId.fetch_add(1, std::memory_order_relaxed);
  std::lock_guard<std::mutex> lk(g_mu);
  g_shapes[id] = ShapeRecord{s, std::move(faces), std::move(edges)};
  return id;
}

// Store a shape with no names (ops that don't yet propagate naming).
int StoreShape(const TopoDS_Shape& s) { return StoreRecord(s, {}, {}); }

TopoDS_Shape FetchShape(int id) {
  std::lock_guard<std::mutex> lk(g_mu);
  auto it = g_shapes.find(id);
  if (it == g_shapes.end())
    throw std::runtime_error("unknown shape id: " + std::to_string(id));
  return it->second.shape;
}

void ReleaseStored(int id) {
  std::lock_guard<std::mutex> lk(g_mu);
  g_shapes.erase(id);
}

// ── Slow results, remembered by their input ─────────────────────────────
// Every op rebuilds its body from the whole recipe, so a timeline of n steps
// builds its first boolean n times over: a Fusion speaker spent 100 s of its
// first two minutes on one 7 s cut.  A slow result is kept under a digest of
// the exact shapes it was made from, and an identical request gets a copy.
// The digest reads the shapes, not their ids or addresses, so nothing here
// can go stale: any change to an input is another question.

// Two FNV-style digests side by side; bytes go in and nothing is stored.
class DigestBuf : public std::streambuf {
 public:
  Digest digest() {
    if (used_ > 0) {
      while (used_ < 8) word_[used_++] = 0;
      Mix();
    }
    return {a_, b_ ^ bytes_};
  }

 protected:
  int_type overflow(int_type c) override {
    if (c != traits_type::eof()) Put(static_cast<char>(c));
    return traits_type::not_eof(c);
  }
  std::streamsize xsputn(const char* s, std::streamsize n) override {
    for (std::streamsize i = 0; i < n; i++) Put(s[i]);
    return n;
  }
  // BinTools records where it is in the stream as it writes.
  pos_type seekoff(off_type, std::ios_base::seekdir,
                   std::ios_base::openmode) override {
    return pos_type(static_cast<off_type>(bytes_));
  }

 private:
  void Put(char c) {
    word_[used_++] = c;
    bytes_++;
    if (used_ == 8) Mix();
  }
  void Mix() {
    uint64_t w;
    std::memcpy(&w, word_, 8);
    a_ = (a_ ^ w) * 0x9E3779B97F4A7C15ull;
    a_ ^= a_ >> 32;
    b_ = (b_ + w) * 0xC2B2AE3D27D4EB4Full;
    b_ ^= b_ >> 29;
    used_ = 0;
  }
  char word_[8];
  int used_ = 0;
  uint64_t bytes_ = 0;
  uint64_t a_ = 0xCBF29CE484222325ull, b_ = 0x84222325CBF29CE4ull;
};

struct Remembered {
  Digest key;
  TopoDS_Shape shape;
  int faces;
};
static std::list<Remembered> g_remembered;  // the most recently used first
static int g_rememberedFaces = 0;
static int g_rememberedHits = 0;
// Below this a rebuild costs about what the copy does.
static const double kSlowSeconds = 0.1;
// Bounds the memory: about ten bodies as heavy as the heaviest seen (a
// texture-cut lamp shade), or every slow step of an ordinary design.
static const int kRememberedFaces = 200000;

Digest DigestOf(const std::string& op, const std::vector<TopoDS_Shape>& in) {
  DigestBuf buf;
  std::ostream out(&buf);
  out << op << '|' << in.size() << '|';
  for (const TopoDS_Shape& s : in) {
    // Without the triangles: whether a body has been drawn changes nothing.
    BinTools::Write(s, out, Standard_False, Standard_False,
                    BinTools_FormatVersion_CURRENT);
    out << '|';
  }
  return buf.digest();
}

TopoDS_Shape RememberedOr(const Digest& key,
                          const std::function<TopoDS_Shape()>& build) {
  // A copy both ways: OCC widens tolerances and hangs meshes on the shapes it
  // is given, and what is kept must stay as it was built.
  auto copyOf = [](const TopoDS_Shape& s) {
    return BRepBuilderAPI_Copy(s, Standard_True, Standard_False).Shape();
  };
  for (auto it = g_remembered.begin(); it != g_remembered.end(); ++it) {
    if (it->key != key) continue;
    g_remembered.splice(g_remembered.begin(), g_remembered, it);
    g_rememberedHits++;
    return copyOf(g_remembered.front().shape);
  }
  const auto t0 = std::chrono::steady_clock::now();
  TopoDS_Shape result = build();
  const std::chrono::duration<double> took =
      std::chrono::steady_clock::now() - t0;
  if (result.IsNull() || CancelRequested() || took.count() < kSlowSeconds)
    return result;
  int faces = 0;
  for (TopExp_Explorer f(result, TopAbs_FACE); f.More(); f.Next()) faces++;
  if (faces > kRememberedFaces) return result;
  g_remembered.push_front({key, copyOf(result), faces});
  g_rememberedFaces += faces;
  while (g_rememberedFaces > kRememberedFaces) {
    g_rememberedFaces -= g_remembered.back().faces;
    g_remembered.pop_back();
  }
  // The copy the next caller gets, not the original: the two write out
  // differently, so a slow step built on this one was not found the first
  // time it was asked for again.
  return copyOf(g_remembered.front().shape);
}

int RememberedHits() { return g_rememberedHits; }

void ClearStore() {
  std::lock_guard<std::mutex> lk(g_mu);
  g_shapes.clear();
  g_remembered.clear();
  g_rememberedFaces = 0;
}

size_t StoreSize() {
  std::lock_guard<std::mutex> lk(g_mu);
  return g_shapes.size();
}

// Copy of the full record (shape + name tables).  Empty maps when unnamed.
ShapeRecord FetchRecord(int id) {
  std::lock_guard<std::mutex> lk(g_mu);
  auto it = g_shapes.find(id);
  if (it == g_shapes.end())
    throw std::runtime_error("unknown shape id: " + std::to_string(id));
  return it->second;
}

// Build the T·Rz·Ry·Rx compound transform used by transformShape in
// operations.js.  gp_Trsf::Multiply(T) means this = this * T, so to get
// T·Rz·Ry·Rx we set the translation first, then multiply each rotation.
gp_Trsf BuildTransform(double tx, double ty, double tz,
                               double rx, double ry, double rz,
                               double scale) {
  gp_Trsf trsf;
  if (std::abs(scale - 1.0) > 1e-12) {
    trsf.SetScaleFactor(scale);
  }
  if (tx != 0 || ty != 0 || tz != 0) {
    gp_Trsf t;
    t.SetTranslation(gp_Vec(tx, ty, tz));
    trsf.Multiply(t);
  }
  // Apply rotations X, then Y, then Z so the composed rotation is Rx·Ry·Rz,
  // matching THREE.Euler's default 'XYZ' order — which is how every
  // item.rotation in the app is expressed.  The previous Z,Y,X order gave
  // Rz·Ry·Rx, which only coincides for single-axis rotations; a compound
  // gizmo rotation came out in a different orientation, so a boolean on a
  // gizmo-rotated object appeared to reset its orientation.
  if (rx != 0) {
    gp_Trsf r;
    r.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)), rx);
    trsf.Multiply(r);
  }
  if (ry != 0) {
    gp_Trsf r;
    r.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(0, 1, 0)), ry);
    trsf.Multiply(r);
  }
  if (rz != 0) {
    gp_Trsf r;
    r.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1)), rz);
    trsf.Multiply(r);
  }
  return trsf;
}

// Tessellate a shape and populate position/index vectors.
// Mirrors tessellate.js logic exactly (same deflection formula, same
// REVERSED-orientation winding flip).
// Two faces sewn from a mesh's triangles (each a flat face with three
// edges) meeting at a shallow angle: a surface a mesh approximates, such as a
// conform emboss's wrapped lettering, not a crease.  Drawn, every such seam
// would outline each triangle of the lettering.
static bool SewnTrianglesMeetFlat(const TopoDS_Face& a, const TopoDS_Face& b) {
  auto triangleNormal = [](const TopoDS_Face& f, gp_Dir& n) {
    TopTools_IndexedMapOfShape es;
    TopExp::MapShapes(f, TopAbs_EDGE, es);
    if (es.Extent() != 3) return false;
    BRepAdaptor_Surface s(f, false);
    if (s.GetType() != GeomAbs_Plane) return false;
    n = s.Plane().Axis().Direction();
    if (f.Orientation() == TopAbs_REVERSED) n.Reverse();
    return true;
  };
  gp_Dir na, nb;
  if (!triangleNormal(a, na) || !triangleNormal(b, nb)) return false;
  return na.Angle(nb) < 20.0 * M_PI / 180.0;
}

// The faces whose triangles don't reach all of their outline.  Two sides of a
// narrow strip, each drawn as chords, can cross, and the mesher then leaves
// out what it can't fill and reports nothing, not even in its status flags: a
// 0.49 mm round along a wavy lid left such a strip of the top.  Flat-edged
// faces are passed over, since finer chords can't change those.
static std::vector<TopoDS_Face> FacesWithGaps(const TopoDS_Shape& shape) {
  std::vector<TopoDS_Face> out;
  for (TopExp_Explorer f(shape, TopAbs_FACE); f.More(); f.Next()) {
    const TopoDS_Face face = TopoDS::Face(f.Current());
    TopLoc_Location loc;
    const Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(face, loc);
    std::set<std::pair<int, int>> sides;
    bool curved = false, gap = tri.IsNull();
    for (int i = 1; !gap && i <= tri->NbTriangles(); i++) {
      int n[3];
      tri->Triangle(i).Get(n[0], n[1], n[2]);
      for (int j = 0; j < 3; j++) sides.insert(std::minmax(n[j], n[(j + 1) % 3]));
    }
    for (TopExp_Explorer e(face, TopAbs_EDGE); e.More(); e.Next()) {
      const TopoDS_Edge& edge = TopoDS::Edge(e.Current());
      if (BRep_Tool::Degenerated(edge)) continue;
      curved = curved || BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line;
      if (gap) continue;
      const Handle(Poly_PolygonOnTriangulation) poly =
          BRep_Tool::PolygonOnTriangulation(edge, tri, loc);
      if (poly.IsNull()) continue;
      const TColStd_Array1OfInteger& nodes = poly->Nodes();
      for (int k = nodes.Lower(); !gap && k < nodes.Upper(); k++)
        gap = nodes(k) != nodes(k + 1) &&
              !sides.count(std::minmax(nodes(k), nodes(k + 1))) &&
              tri->Node(nodes(k)).Distance(tri->Node(nodes(k + 1))) > 1e-7;
    }
    if (gap && curved) out.push_back(face);
  }
  return out;
}

// Meshes a shape, and any face left with a gap again with finer chords first;
// its neighbours then follow the outline it has.  The gaps come and go with
// the size asked for, so each step is a big one.
static void MeshWithoutGaps(const TopoDS_Shape& shape,
                            IMeshTools_Parameters params) {
  auto mesh = [&](const TopoDS_Shape& s, double deflection) {
    params.Deflection = deflection;
    BRepMesh_IncrementalMesh(s, params, CancelRange());
  };
  const double asked = params.Deflection;
  mesh(shape, asked);
  const std::vector<TopoDS_Face> gaps = FacesWithGaps(shape);
  if (gaps.empty()) return;
  for (const double finer : {8.0, 32.0, 128.0}) {
    BRepTools::Clean(shape);
    for (const TopoDS_Face& f : gaps) mesh(f, asked / finer);
    mesh(shape, asked);
    if (FacesWithGaps(shape).empty()) return;
  }
  BRepTools::Clean(shape);
  mesh(shape, asked);
}

// With `edges`, also the shape's real edges as index pairs into `positions`
// (see below).
void TessellateInto(const TopoDS_Shape& shape, double linearDeflection,
                            std::vector<float>& positions,
                            std::vector<uint32_t>& indices,
                            std::vector<uint32_t>* edges) {
  // An empty shape has nothing to mesh (and the edge pass below faults on it).
  if (shape.IsNull()) return;
  // Mesh via the parameters+range overload so a long tessellation polls the
  // cancel flag (UserBreak) and can be aborted — a high-precision emboss/boolean
  // result is one of the slowest stages.
  IMeshTools_Parameters meshParams;
  meshParams.Deflection = linearDeflection;
  meshParams.Angle = 0.3;
  meshParams.Relative = Standard_False;
  meshParams.InParallel = Standard_False;
  MeshWithoutGaps(shape, meshParams);

  // Where each face's mesh nodes start in `positions`, for the edges below.
  std::vector<std::pair<TopoDS_Face, uint32_t>> faceBase;
  TopExp_Explorer explorer(shape, TopAbs_FACE);
  for (; explorer.More(); explorer.Next()) {
    TopoDS_Face face = TopoDS::Face(explorer.Current());
    TopLoc_Location loc;
    Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(face, loc);
    if (tri.IsNull()) continue;

    gp_Trsf trsf;
    if (!loc.IsIdentity()) trsf = loc.Transformation();
    bool reversed = (face.Orientation() == TopAbs_REVERSED);

    auto baseVert = static_cast<uint32_t>(positions.size() / 3);
    if (edges) faceBase.push_back({face, baseVert});
    for (int i = 1; i <= tri->NbNodes(); i++) {
      gp_Pnt p = tri->Node(i).Transformed(trsf);
      positions.push_back(static_cast<float>(p.X()));
      positions.push_back(static_cast<float>(p.Y()));
      positions.push_back(static_cast<float>(p.Z()));
    }
    for (int i = 1; i <= tri->NbTriangles(); i++) {
      Standard_Integer n1, n2, n3;
      tri->Triangle(i).Get(n1, n2, n3);
      n1--; n2--; n3--;
      if (reversed) std::swap(n2, n3);
      indices.push_back(baseVert + static_cast<uint32_t>(n1));
      indices.push_back(baseVert + static_cast<uint32_t>(n2));
      indices.push_back(baseVert + static_cast<uint32_t>(n3));
    }
  }
  if (!edges) return;

  // The shape's REAL edges, for the outline the viewport draws: each edge's
  // polyline as the mesh already has it (its nodes on one adjacent face), so
  // it lies exactly on the triangles.  A crease detector over the triangles
  // drew every seam between them on a curved face -- an exact cylinder looked
  // like 45 flat strips.  Left out: degenerate edges, a face's own seam (a
  // cylinder's), and edges between faces that meet smoothly (a slot's half
  // cylinders and its flat sides), which aren't creases.
  BRepLib::EncodeRegularity(shape, 1.0e-3);
  TopTools_IndexedDataMapOfShapeListOfShape efMap;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, efMap);
  for (int i = 1; i <= efMap.Extent(); ++i) {
    const TopoDS_Edge& edge = TopoDS::Edge(efMap.FindKey(i));
    if (BRep_Tool::Degenerated(edge)) continue;
    const TopTools_ListOfShape& adj = efMap.FindFromIndex(i);
    if (adj.IsEmpty()) continue;
    const TopoDS_Face& f1 = TopoDS::Face(adj.First());
    if (BRep_Tool::IsClosed(edge, f1)) continue;
    if (adj.Extent() >= 2) {
      const TopoDS_Face& f2 = TopoDS::Face(adj.Last());
      if (!f1.IsSame(f2) &&
          BRep_Tool::Continuity(edge, f1, f2) != GeomAbs_C0)
        continue;
      if (!f1.IsSame(f2) && SewnTrianglesMeetFlat(f1, f2)) continue;
    }
    for (const auto& [face, base] : faceBase) {
      if (!face.IsSame(f1)) continue;
      TopLoc_Location loc;
      Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(face, loc);
      Handle(Poly_PolygonOnTriangulation) poly =
          BRep_Tool::PolygonOnTriangulation(edge, tri, loc);
      if (poly.IsNull()) break;
      const TColStd_Array1OfInteger& nodes = poly->Nodes();
      for (int k = nodes.Lower(); k < nodes.Upper(); k++) {
        edges->push_back(base + static_cast<uint32_t>(nodes(k) - 1));
        edges->push_back(base + static_cast<uint32_t>(nodes(k + 1) - 1));
      }
      break;
    }
  }
}
// Does the solid tessellate without gaps -- no edge, after welding coincident
// vertices, used by only one triangle?  BRepCheck passes a
// cog bevelled 0.4 mm whose top face then meshes with a patch missing on every
// tooth (240 open edges, the same at every mesher setting tried), and the
// stricter BRepAlgoAPI_Check flags the good 0.3 mm result as well, so neither
// tells the two apart.  Gaps are what the user actually sees.  An edge used by
// THREE triangles is not counted: a good embossed ring's chamfer has one (a
// degenerate sliver in the mesh, measured: 0 open edges, 1 over-shared) and
// draws correctly, while every broken cog bevel had hundreds of open edges.
// The triangulation is cleared afterwards so the display meshing starts fresh.
// Edges of the shape's mesh used by only one triangle (-1: nothing meshed).
// A face BRepMesh can't triangulate is left out of the mesh, so it shows here
// as the open outline of the hole it leaves.
long OpenEdgeCount(const TopoDS_Shape& shape, double deflection) {
  std::vector<float> pos;
  std::vector<uint32_t> idx;
  TessellateInto(shape, deflection, pos, idx);
  BRepTools::Clean(shape);
  if (idx.empty()) return -1;
  // Weld: one id per distinct position, at a grid far below any feature.
  std::map<std::tuple<long long, long long, long long>, uint32_t> ids;
  std::vector<uint32_t> weld(pos.size() / 3);
  for (size_t i = 0; i < weld.size(); i++) {
    auto k = std::make_tuple(std::llround(pos[i * 3] * 1e5),
                             std::llround(pos[i * 3 + 1] * 1e5),
                             std::llround(pos[i * 3 + 2] * 1e5));
    auto it = ids.emplace(k, static_cast<uint32_t>(ids.size())).first;
    weld[i] = it->second;
  }
  std::map<std::pair<uint32_t, uint32_t>, int> uses;
  for (size_t t = 0; t + 2 < idx.size(); t += 3)
    for (int j = 0; j < 3; j++) {
      uint32_t a = weld[idx[t + j]], b = weld[idx[t + (j + 1) % 3]];
      if (a == b) continue;
      uses[{std::min(a, b), std::max(a, b)}]++;
    }
  long open = 0;
  for (const auto& kv : uses)
    if (kv.second == 1) open++;
  return open;
}

}  // namespace occ

// For mesh_tools.cpp's long loops.
bool MeshCancelRequested() { return occ::CancelRequested(); }

void occjs::SetCancelFlag(volatile int32_t* flag) { occ::SetCancelFlag(flag); }

void occjs::Init() {
  // Convert hardware faults inside OCC algorithms (SIGSEGV/SIGFPE/…) into
  // catchable Standard_Failure exceptions on this thread.  OCC's fillet/chamfer
  // kernel (ChFi3d) occasionally NULL-derefs on degenerate stripe configurations
  // instead of throwing — observed in ChFi3d_Builder::PerformSetOfSurf when
  // chamfering faceted emboss geometry after a resolution switch — and since the
  // addon shares the app's process (worker_thread), that killed the whole app.
  // With SetSignal, the attempt fails like any other rejected geometry (our ops
  // already catch std::exception, which Standard_Failure derives from).  The
  // addon loads on the OCC worker thread, so this lands on the thread that runs
  // every op.
  OSD::SetSignal(Standard_False);
}
