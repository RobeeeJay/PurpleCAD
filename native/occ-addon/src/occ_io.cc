#include "occ_core.h"
#include <Standard_ErrorHandler.hxx>
#include <TopTools_MapOfShape.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <GCPnts_QuasiUniformDeflection.hxx>
#include <Geom_BSplineCurve.hxx>
#include <Geom_BezierCurve.hxx>
#include <GeomConvert.hxx>
#include <GeomConvert_BSplineCurveToBezierCurve.hxx>
#include <GeomConvert_CurveToAnaCurve.hxx>
#include <GeomAdaptor_Curve.hxx>
#include <GeomLib_IsPlanarSurface.hxx>
#include <Message_ProgressRange.hxx>
#include <BRepGProp_Domain.hxx>
#include <BRepGProp_Face.hxx>
#include <BRepGProp_Vinert.hxx>
#include <ShapeFix_Solid.hxx>
#include <DESTEP_Parameters.hxx>
#include <algorithm>
#include <array>
#include <tuple>

namespace occ {

// ════════════════════════════════════════════════════════════════════════
// Exported functions — tessellation
// ════════════════════════════════════════════════════════════════════════

// {positions, indices, triangleCount} for a tessellation.
static Val MeshResult(Js& js, const std::vector<float>& positions,
                      const std::vector<uint32_t>& indices,
                      const std::vector<uint32_t>* edges = nullptr) {
  Val result = js.makeObject();
  // The real edges' segments, as index pairs into positions.
  if (edges)
    js.set(result, "edges", js.makeUint32Array(edges->data(), edges->size()));
  js.set(result, "positions",
         js.makeFloat32Array(positions.data(), positions.size()));
  js.set(result, "indices", js.makeUint32Array(indices.data(), indices.size()));
  js.set(result, "triangleCount", static_cast<double>(indices.size() / 3));
  return result;
}

// tessellate(id, precision) → {positions: Float32Array, indices: Uint32Array,
//                               triangleCount: number}
// precision is the print precision in mm (same unit as tessellate.js#deflectionFor).
Val TessellateShape(Js& js) {
  int id         = js.int32(js[0]);
  double prec    = js.num(js[1], 0.5);
  // `prec` is the Resolution in mm; a tenth of it in scene units (1 = 10 mm)
  // is that many mm.  Floored at the finest Resolution Settings offers
  // (0.001 mm): the floor was 0.01 mm, so every finer setting meshed the same.
  double linDefl = std::max(0.0001, prec / 10.0);

  TopoDS_Shape shape = FetchShape(id);
  std::vector<float> positions;
  std::vector<uint32_t> indices;
  std::vector<uint32_t> edges;
  TessellateInto(shape, linDefl, positions, indices, &edges);

  return MeshResult(js, positions, indices, &edges);
}

// ════════════════════════════════════════════════════════════════════════
// Persistent topological naming — queries
// ════════════════════════════════════════════════════════════════════════

// faceNames(shapeId) → [name, ...] : the stable names this shape carries.
Val FaceNames(Js& js) {
  ShapeRecord rec = FetchRecord(js.int32(js[0]));
  Val out = js.makeArray(static_cast<uint32_t>(rec.faces.size()));
  uint32_t i = 0;
  for (const auto& kv : rec.faces) js.setAt(out, i++, js.makeString(kv.first));
  return out;
}

// namedFacePoint(shapeId, name) → [x,y,z] at the face's UV midpoint, or null.
// Lets a caller (and the tests) confirm a name resolves to the intended face
// after a rebuild — the point moves with the geometry, the name does not.
Val NamedFacePoint(Js& js) {
  ShapeRecord rec = FetchRecord(js.int32(js[0]));
  std::string name = js.string(js[1]);
  auto it = rec.faces.find(name);
  if (it == rec.faces.end() || it->second.ShapeType() != TopAbs_FACE)
    return js.makeNull();
  BRepAdaptor_Surface s(TopoDS::Face(it->second), false);
  double u = (s.FirstUParameter() + s.LastUParameter()) / 2.0;
  double v = (s.FirstVParameter() + s.LastVParameter()) / 2.0;
  gp_Pnt p = s.Value(u, v);
  Val out = js.makeArray(3);
  js.setAt(out, 0, js.makeNumber(p.X()));
  js.setAt(out, 1, js.makeNumber(p.Y()));
  js.setAt(out, 2, js.makeNumber(p.Z()));
  return out;
}

// ════════════════════════════════════════════════════════════════════════
// A face's outline, for extruding the face itself
// ════════════════════════════════════════════════════════════════════════

// Width of one row of FaceOutline's curve runs: start, count, kind, then up
// to twelve numbers -- an arc's centre and radius, an ellipse's centre, major
// direction and radii, or a cubic Bezier's four poles.
constexpr int kOutlineRunWidth = 15;

// Appends one edge, walked the way its wire runs, to a loop: its points from
// its start up to (not including) its end, where the next edge begins, and a
// run naming its curve when it has one the extrude can build exactly.
static void AppendOutlineEdge(const TopoDS_Edge& edge, double defl,
                              std::vector<double>& pts,
                              std::vector<double>& runs) {
  BRepAdaptor_Curve edgeCurve(edge);
  // A non-uniform scale (GTransform) hands back a body's lines and circles
  // as B-splines, and a boolean between such bodies approximates where they
  // meet, so a spline edge that IS a line, circle or ellipse to within the
  // edge's own tolerance is read as one: the extrude then builds it exactly
  // rather than as samples.
  GeomAdaptor_Curve analytic;
  const Adaptor3d_Curve* cp = &edgeCurve;
  if (edgeCurve.GetType() == GeomAbs_BSplineCurve ||
      edgeCurve.GetType() == GeomAbs_BezierCurve) {
    double cf, cl, nf, nl;
    Handle(Geom_Curve) g = BRep_Tool::Curve(edge, cf, cl);
    Handle(Geom_Curve) ana;
    if (!g.IsNull() &&
        GeomConvert_CurveToAnaCurve(g).ConvertToAnalytical(
            std::max(1e-7, BRep_Tool::Tolerance(edge)), ana, cf, cl, nf, nl) &&
        !ana.IsNull() && nf < nl) {
      analytic.Load(ana, nf, nl);
      cp = &analytic;
    }
  }
  const Adaptor3d_Curve& c = *cp;
  const bool rev = edge.Orientation() == TopAbs_REVERSED;
  const double f = c.FirstParameter(), l = c.LastParameter();
  auto at = [&](double s) { return rev ? l - s * (l - f) : f + s * (l - f); };
  auto put = [&](const gp_Pnt& p) {
    pts.push_back(p.X());
    pts.push_back(p.Y());
    pts.push_back(p.Z());
  };
  auto sample = [&](int n) {
    for (int k = 0; k < n; k++) put(c.Value(at(double(k) / n)));
  };
  auto run = [&](size_t start, int n, int kind,
                 std::initializer_list<double> params) {
    std::vector<double> row(kOutlineRunWidth, 0.0);
    row[0] = double(start);
    row[1] = n;
    row[2] = kind;
    int i = 3;
    for (double v : params) row[i++] = v;
    runs.insert(runs.end(), row.begin(), row.end());
  };
  // Segments for a turn of `span` radians on radius r, by the sagitta rule
  // tessellation uses.
  auto arcSegments = [&](double r, double span) {
    double step = 2 * std::acos(std::max(-1.0, 1 - defl / std::max(r, 1e-12)));
    if (!(step > 1e-6)) step = 1e-6;
    return std::max(2, std::min(720, int(std::ceil(span / step))));
  };
  const size_t start = pts.size() / 3;
  switch (c.GetType()) {
    case GeomAbs_Line:
      put(c.Value(at(0)));
      return;
    case GeomAbs_Circle: {
      const gp_Circ circ = c.Circle();
      const int n = arcSegments(circ.Radius(), std::abs(l - f));
      sample(n);
      const gp_Pnt o = circ.Location();
      run(start, n, 1, {o.X(), o.Y(), o.Z(), circ.Radius()});
      return;
    }
    case GeomAbs_Ellipse: {
      const gp_Elips el = c.Ellipse();
      const int n = arcSegments(el.MajorRadius(), std::abs(l - f));
      sample(n);
      const gp_Pnt o = el.Location();
      const gp_Dir x = el.XAxis().Direction();
      run(start, n, 3,
          {o.X(), o.Y(), o.Z(), x.X(), x.Y(), x.Z(), el.MajorRadius(),
           el.MinorRadius()});
      return;
    }
    case GeomAbs_BezierCurve:
    case GeomAbs_BSplineCurve: {
      // A polynomial curve of degree 3 or less is a run of cubic Beziers:
      // each span, raised to degree 3, is one exact run.
      Handle(Geom_BSplineCurve) bs;
      if (c.GetType() == GeomAbs_BSplineCurve) {
        bs = c.BSpline();
      } else {
        Handle(Geom_BezierCurve) bz = c.Bezier();
        if (!bz->IsRational() && bz->Degree() <= 3)
          bs = GeomConvert::CurveToBSplineCurve(bz);
      }
      if (!bs.IsNull() && !bs->IsRational() && bs->Degree() <= 3) {
        bs->Segment(f, l);
        GeomConvert_BSplineCurveToBezierCurve spans(bs);
        const int count = spans.NbArcs();
        for (int a = 0; a < count; a++) {
          Handle(Geom_BezierCurve) arc = spans.Arc(rev ? count - a : a + 1);
          arc->Increase(3);
          if (rev) arc->Reverse();
          const size_t s0 = pts.size() / 3;
          const int n = 16;
          for (int k = 0; k < n; k++) put(arc->Value(double(k) / n));
          run(s0, n, 2,
              {arc->Pole(1).X(), arc->Pole(1).Y(), arc->Pole(1).Z(),
               arc->Pole(2).X(), arc->Pole(2).Y(), arc->Pole(2).Z(),
               arc->Pole(3).X(), arc->Pole(3).Y(), arc->Pole(3).Z(),
               arc->Pole(4).X(), arc->Pole(4).Y(), arc->Pole(4).Z()});
        }
        return;
      }
      [[fallthrough]];
    }
    default: {
      // No closed form the extrude builds: straight segments, as close as
      // the Resolution asks.
      GCPnts_QuasiUniformDeflection q(c, defl, f, l);
      const int n = q.IsDone() ? std::max(2, q.NbPoints() - 1) : 32;
      sample(n);
      return;
    }
  }
}

// faceOutline(id, subGeo, deflection) →
//   { normal: [x,y,z], centre: [x,y,z],
//     loops: [{ pts: Float64Array, runs: Float64Array }] } | null
// The outline of the one FLAT face `subGeo` picks, in the shape's frame: its
// outer loop first, then its holes, each as points along its edges in wire
// order (x,y,z each) and runs naming the exact curves among them (rows of
// kOutlineRunWidth, edge k from point k to k+1).  `normal` is the face's
// outward normal; `centre` its centre of area.  Null when the pick finds no
// face, more than one, or one that isn't flat -- a curved face has no
// profile to extrude.
Val FaceOutline(Js& js) {
  ShapeRecord rec = FetchRecord(js.int32(js[0]));
  EdgeFaceSpec spec = ParseSubGeo(js, js[1]);
  const double defl = std::max(1e-5, js.num(js[2], 0.001));
  if (spec.faces.size() != 1) return js.makeNull();
  auto faces = SelectSubGeoFaces(rec.shape, spec, &rec.faces);
  if (faces.size() != 1) return js.makeNull();
  const TopoDS_Face& face = faces[0];
  // A stretched body's flat faces are planar B-splines (see
  // AppendOutlineEdge), still flat enough to extrude.
  if (BRepAdaptor_Surface(face, false).GetType() != GeomAbs_Plane &&
      !GeomLib_IsPlanarSurface(BRep_Tool::Surface(face)).IsPlanar())
    return js.makeNull();
  FaceNormal n = ComputeFaceNormal(face);
  if (!n.valid) return js.makeNull();
  GProp_GProps props;
  BRepGProp::SurfaceProperties(face, props);
  const gp_Pnt centre = props.CentreOfMass();

  const TopoDS_Wire outer = BRepTools::OuterWire(face);
  std::vector<TopoDS_Wire> wires{outer};
  for (TopExp_Explorer ex(face, TopAbs_WIRE); ex.More(); ex.Next())
    if (!ex.Current().IsSame(outer)) wires.push_back(TopoDS::Wire(ex.Current()));

  Val loops = js.makeArray(static_cast<uint32_t>(wires.size()));
  for (size_t w = 0; w < wires.size(); w++) {
    std::vector<double> pts, runs;
    for (BRepTools_WireExplorer wex(wires[w], face); wex.More(); wex.Next()) {
      const TopoDS_Edge& e = wex.Current();
      if (BRep_Tool::Degenerated(e)) continue;
      AppendOutlineEdge(e, defl, pts, runs);
    }
    if (pts.size() < 9) return js.makeNull();
    Val loop = js.makeObject();
    js.set(loop, "pts", js.makeFloat64Array(pts.data(), pts.size()));
    js.set(loop, "runs", js.makeFloat64Array(runs.data(), runs.size()));
    js.setAt(loops, static_cast<uint32_t>(w), loop);
  }
  auto vec3 = [&](double x, double y, double z) {
    Val v = js.makeArray(3);
    js.setAt(v, 0, js.makeNumber(x));
    js.setAt(v, 1, js.makeNumber(y));
    js.setAt(v, 2, js.makeNumber(z));
    return v;
  };
  Val out = js.makeObject();
  js.set(out, "normal", vec3(n.x, n.y, n.z));
  js.set(out, "centre", vec3(centre.X(), centre.Y(), centre.Z()));
  js.set(out, "loops", loops);
  return out;
}

// ════════════════════════════════════════════════════════════════════════
// Exported functions — shape-store management
// ════════════════════════════════════════════════════════════════════════

Val ReleaseShape(Js& js) {
  ReleaseStored(js.int32(js[0]));
  return js.makeUndefined();
}

// How often a remembered result was handed back, for tests.
Val RememberedHitCount(Js& js) { return js.makeNumber(RememberedHits()); }

Val ClearAll(Js& js) {
  ClearStore();
  return js.makeUndefined();
}

Val ShapeCount(Js& js) {
  return js.makeNumber(static_cast<double>(StoreSize()));
}

// BRepGProp's adaptive volume, face by face so it can be stopped.  It takes
// each face to `eps` of what that face adds, and one adding next to nothing is
// refined for minutes, as a textured lamp shade's was, deaf to a cancel.
// Sharing the error over the whole body instead was tried, and moved other
// bodies' volumes by up to 3e-4, so the numbers are OCC's own.
static double FacesVolume(const TopoDS_Shape& shape, const gp_Pnt& from,
                          double eps, const TopTools_MapOfShape& without) {
  BRepGProp_Vinert measure;
  measure.SetLocation(from);
  BRepGProp_Face on;
  BRepGProp_Domain within;
  double volume = 0;
  for (TopExp_Explorer ex(shape, TopAbs_FACE); ex.More(); ex.Next()) {
    if (CancelRequested()) throw std::runtime_error("cancelled");
    const TopoDS_Face& face = TopoDS::Face(ex.Current());
    if (face.Orientation() != TopAbs_FORWARD &&
        face.Orientation() != TopAbs_REVERSED)
      continue;
    if (without.Contains(face)) continue;
    on.Load(face);
    if (face.NbChildren() > 0) within.Init(face);
    measure.Perform(on, within, eps);
    volume += measure.Mass();
  }
  return volume;
}

// Measured from the middle of the vertices, as BRepGProp does.
static gp_Pnt MiddleOfVertices(const TopoDS_Shape& shape) {
  gp_XYZ sum(0, 0, 0);
  int vertices = 0;
  for (TopExp_Explorer ex(shape, TopAbs_VERTEX); ex.More(); ex.Next()) {
    sum += BRep_Tool::Pnt(TopoDS::Vertex(ex.Current())).XYZ();
    vertices++;
  }
  return gp_Pnt(vertices ? sum / vertices : sum);
}

double AdaptiveVolume(const TopoDS_Shape& shape, double eps) {
  return FacesVolume(shape, MiddleOfVertices(shape), eps, {});
}

double Loosest(const TopoDS_Shape& s) {
  double loose = 0;
  for (TopExp_Explorer v(s, TopAbs_VERTEX); v.More(); v.Next())
    loose =
        std::max(loose, BRep_Tool::Tolerance(TopoDS::Vertex(v.Current())));
  return loose;
}

double VolumeLost(const TopoDS_Shape& before, const TopoDS_Shape& after,
                  double eps) {
  const gp_Pnt from = MiddleOfVertices(before);
  auto changed = [&](const TopoDS_Shape& s, const TopoDS_Shape& other) {
    TopTools_MapOfShape kept;
    for (TopExp_Explorer f(other, TopAbs_FACE); f.More(); f.Next())
      kept.Add(f.Current());
    return FacesVolume(s, from, eps, kept);
  };
  return changed(before, after) - changed(after, before);
}

// shapeVolume(id) → the signed volume of a stored shape.  An op checks a
// boolean's result with it: OCC can return a "successful" result that has
// silently dropped one of its inputs.
Val ShapeVolume(Js& js) {
  GProp_GProps props;
  const double eps = js.argc() > 1 ? js.num(js[1], 0.0) : 0.0;
  // The default integration has a fixed order, and on a full round's ruled
  // loft it read 17.26 mm3 removed where a fine mesh said 16.71; `eps` asks
  // for the adaptive one, to that relative precision.
  if (eps > 0)
    return js.makeNumber(AdaptiveVolume(FetchShape(js.int32(js[0])), eps));
  BRepGProp::VolumeProperties(FetchShape(js.int32(js[0])), props);
  return js.makeNumber(props.Mass());
}

// shapeDistance(idA, idB) → the least distance between two stored shapes, 0
// when they touch or overlap.  Combine uses it to find the bodies a new
// extrusion actually meets, where bounding boxes also match bodies merely
// close by (inside a hollow box, say).  For solids a point of one inside the
// other also counts as meeting, so a body wholly within another reads 0.
Val ShapeDistance(Js& js) {
  const TopoDS_Shape& a = FetchShape(js.int32(js[0]));
  const TopoDS_Shape& b = FetchShape(js.int32(js[1]));
  BRepExtrema_DistShapeShape dist(a, b, Extrema_ExtFlag_MIN);
  if (!dist.IsDone() || dist.NbSolution() == 0) return js.makeNumber(-1);
  if (dist.InnerSolution()) return js.makeNumber(0);
  return js.makeNumber(dist.Value());
}

// Register the shared cancel flag: an Int32Array over a SharedArrayBuffer whose
// element 0 the caller flips to non-zero (from another thread) to abort the
// current long build.  We stash the backing pointer; a SAB never detaches, so
// it stays valid for the process lifetime.  Called once at worker startup.
Val SetCancelBuffer(Js& js) {
  Typed arr = js.typed(js[0]);
  if (arr.kind != TypedKind::Int32)
    throw std::runtime_error("setCancelBuffer: an Int32Array was expected");
  SetCancelFlag(static_cast<volatile int32_t*>(arr.data));
  return js.makeUndefined();
}

// timeLimit(seconds) → 1 if the limit before this one was passed, else 0
Val TimeLimit(Js& js) {
  return js.makeNumber(SetTimeLimit(js.num(js[0], 0)) ? 1 : 0);
}

// ════════════════════════════════════════════════════════════════════════
// Exported functions — STEP export
// ════════════════════════════════════════════════════════════════════════

// exportSTEP(shapeIds: number[]) → string
// Writes all shapes as a single STEP file (ISO-10303-21) and returns the
// content as a UTF-8 string.  Uses WriteStream to avoid temp-file I/O.
Val ExportSTEP(Js& js) {
  Val ids = js[0];
  if (js.length(ids) == 0) return js.makeString("");

  STEPControl_Writer writer;
  for (uint32_t i = 0; i < js.length(ids); i++) {
    int id = js.int32(js.at(ids, i));
    TopoDS_Shape shape = FetchShape(id);
    writer.Transfer(shape, STEPControl_AsIs);
  }

  std::ostringstream oss;
  IFSelect_ReturnStatus status = writer.WriteStream(oss);
  if (status != IFSelect_RetDone) {
    throw std::runtime_error(
      "STEP writer failed with status " + std::to_string(static_cast<int>(status)));
  }
  std::string content = oss.str();
  if (content.size() < 100 || content.substr(0, 13) != "ISO-10303-21;") {
    throw std::runtime_error("STEP writer produced an invalid or empty file");
  }
  return js.makeString(content);
}

// importSTEP(stepText: string) → shapeId
// Reads a STEP file's content into a single shape (all roots fused into one
// compound).  The caller tessellates it and must release the shape.
// shapeToBrep(id) → OCC's BREP text for a stored shape, without its mesh: an
// imported STEP body keeps its exact surfaces as this, its recipe.
Val ShapeToBrep(Js& js) {
  std::ostringstream oss;
  BRepTools::Write(FetchShape(js.int32(js[0])), oss, false, false,
                   TopTools_FormatVersion_CURRENT);
  return js.makeString(oss.str());
}

// shapeFromBrep(text) → shapeId: a shape read back from BREP text.
Val ShapeFromBrep(Js& js) {
  std::istringstream iss(js.string(js[0]));
  TopoDS_Shape shape;
  BRep_Builder builder;
  BRepTools::Read(shape, iss, builder);
  if (shape.IsNull()) throw std::runtime_error("BREP text produced no shape");
  return js.makeNumber(StoreShape(shape));
}

static TopoDS_Shape ReadStep(const std::string& content, double precision) {
  std::istringstream iss(content);
  STEPControl_Reader reader;
  DESTEP_Parameters params;
  params.InitFromStatic();
  if (precision > 0) {
    params.ReadPrecisionMode = DESTEP_Parameters::ReadMode_Precision_User;
    params.ReadPrecisionVal = precision;
  }
  if (reader.ReadStream("import.step", params, iss) != IFSelect_RetDone)
    throw std::runtime_error("STEP read failed");
  reader.TransferRoots();
  return reader.OneShape();
}

// Solids of `shape` that are invalid and have a face turned inside out: its
// outline walked the wrong way, so its area is negative.
static int InsideOutSolids(const TopoDS_Shape& shape) {
  int count = 0;
  for (TopExp_Explorer so(shape, TopAbs_SOLID); so.More(); so.Next()) {
    bool turned = false;
    for (TopExp_Explorer f(so.Current(), TopAbs_FACE); f.More() && !turned;
         f.Next()) {
      GProp_GProps props;
      BRepGProp::SurfaceProperties(f.Current(), props);
      turned = props.Mass() < 0;
    }
    if (turned && !BRepCheck_Analyzer(so.Current()).IsValid()) count++;
  }
  return count;
}

Val ImportSTEP(Js& js) {
  const std::string content = js.string(js[0]);
  TopoDS_Shape shape = ReadStep(content, 0);
  if (shape.IsNull()) throw std::runtime_error("STEP file produced no shape");
  // The file states its accuracy (Fusion: 0.01 mm), and OCC takes an edge
  // shorter than that for a point.  An outline with a real edge that short can
  // come apart: a cupcake's walls read inside out, a third of its volume gone.
  // Not read this tightly from the start: that turns faces of other files.
  if (const int broken = InsideOutSolids(shape)) {
    const TopoDS_Shape tight = ReadStep(content, 1e-5);
    if (!tight.IsNull() && InsideOutSolids(tight) < broken) shape = tight;
  }
  return js.makeNumber(StoreShape(shape));
}

// shapeSolids(id) → an array of new shape ids, one per solid in the shape and
// each where the shape places it.  A STEP assembly reads as one compound, and
// a part placed twice is two solids of it.  A solid whose faces OCC can't quite
// close on reading comes back as a bare shell; it is made a solid again, or its
// body would be missing from the file as far as the caller can tell.
Val ShapeSolids(Js& js) {
  const TopoDS_Shape shape = FetchShape(js.int32(js[0]));
  std::vector<TopoDS_Shape> solids;
  for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next())
    solids.push_back(ex.Current());
  for (TopExp_Explorer ex(shape, TopAbs_SHELL, TopAbs_SOLID); ex.More();
       ex.Next()) {
    TopoDS_Solid solid =
        ShapeFix_Solid().SolidFromShell(TopoDS::Shell(ex.Current()));
    if (solid.IsNull()) continue;
    GProp_GProps props;
    BRepGProp::VolumeProperties(solid, props);
    // A single face, or a surface body lying flat, encloses nothing.
    if (std::abs(props.Mass()) < 1e-9) continue;
    if (props.Mass() < 0) solid.Reverse();
    solids.push_back(solid);
  }
  Val out = js.makeArray((uint32_t)solids.size());
  for (size_t i = 0; i < solids.size(); i++)
    js.setAt(out, (uint32_t)i, js.makeNumber(StoreShape(solids[i])));
  return out;
}

// separateSolids(id, keys?) → { ids, keys }: a body in several lumps as one
// shape a lump.  A lump's key is its centre of mass, from the whole body's so
// that moving the body changes no key, and the cube root of its volume: a ring
// and the disc cut out of it share a centre.
// Given the keys of an earlier call, each lump goes to the piece it is nearest
// to, so a piece stays the same lump when the body is rebuilt a little
// different.  A lump more than there are pieces joins its nearest, so nothing
// is lost; a piece with no lump left has the id 0.
Val SeparateSolids(Js& js) {
  using Key = std::array<double, 4>;
  const TopoDS_Shape shape = FetchShape(js.int32(js[0]));
  std::vector<std::pair<Key, TopoDS_Shape>> lumps;
  for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next()) {
    GProp_GProps props;
    BRepGProp::VolumeProperties(ex.Current(), props);
    const gp_Pnt c = props.CentreOfMass();
    lumps.push_back(
        {{c.X(), c.Y(), c.Z(),
          std::cbrt(std::abs(AdaptiveVolume(ex.Current(), 1e-5)))},
         ex.Current()});
  }
  GProp_GProps whole;
  BRepGProp::VolumeProperties(shape, whole);
  const gp_Pnt middle = whole.CentreOfMass();
  for (auto& [key, lump] : lumps)
    for (int j = 0; j < 3; j++) key[j] -= middle.Coord(j + 1);
  // OCC lists them in no order that is sure to come out the same twice.
  std::sort(lumps.begin(), lumps.end(),
            [](const auto& a, const auto& b) { return a.first < b.first; });

  std::vector<Key> keys;
  std::vector<std::vector<size_t>> pieces;
  if (js.isTypedArray(js[1])) {
    F64 given = js.f64(js[1]);
    keys.resize(given.ElementLength() / 4);
    for (size_t i = 0; i < keys.size(); i++)
      std::copy_n(given.Data() + 4 * i, 4, keys[i].begin());
    pieces.resize(keys.size());
    std::vector<std::tuple<double, size_t, size_t>> pairs;
    for (size_t i = 0; i < keys.size(); i++)
      for (size_t k = 0; k < lumps.size(); k++) {
        double d = 0;
        for (int j = 0; j < 4; j++)
          d += std::pow(keys[i][j] - lumps[k].first[j], 2);
        pairs.push_back({d, i, k});
      }
    std::sort(pairs.begin(), pairs.end());
    std::vector<bool> taken(lumps.size(), false);
    for (const auto& [d, i, k] : pairs)
      if (!taken[k] && pieces[i].empty()) {
        pieces[i].push_back(k);
        taken[k] = true;
      }
    for (const auto& [d, i, k] : pairs)
      if (!taken[k]) {
        pieces[i].push_back(k);
        taken[k] = true;
      }
    for (size_t i = 0; i < keys.size(); i++)
      if (!pieces[i].empty()) keys[i] = lumps[pieces[i][0]].first;
  } else {
    for (size_t k = 0; k < lumps.size(); k++) {
      keys.push_back(lumps[k].first);
      pieces.push_back({k});
    }
  }

  Val ids = js.makeArray((uint32_t)pieces.size());
  Val out = js.makeArray((uint32_t)(4 * keys.size()));
  for (size_t i = 0; i < pieces.size(); i++) {
    int id = 0;
    if (pieces[i].size() == 1) {
      id = StoreShape(lumps[pieces[i][0]].second);
    } else if (!pieces[i].empty()) {
      BRep_Builder builder;
      TopoDS_Compound all;
      builder.MakeCompound(all);
      for (size_t k : pieces[i]) builder.Add(all, lumps[k].second);
      id = StoreShape(all);
    }
    js.setAt(ids, (uint32_t)i, js.makeNumber(id));
    for (int j = 0; j < 4; j++)
      js.setAt(out, (uint32_t)(4 * i + j), js.makeNumber(keys[i][j]));
  }
  Val result = js.makeObject();
  js.set(result, "ids", ids);
  js.set(result, "keys", out);
  return result;
}

// makeCompound(ids) → one shape holding all of them as they are.  For solids
// known to be apart: a union of the Jeff Cup's 25 lumps, 8,688 faces between
// them, ran out of memory looking for where they meet.
Val MakeCompound(Js& js) {
  Val ids = js[0];
  BRep_Builder builder;
  TopoDS_Compound all;
  builder.MakeCompound(all);
  for (uint32_t i = 0; i < js.length(ids); i++)
    builder.Add(all, FetchShape(js.int32(js.at(ids, i))));
  return js.makeNumber(StoreShape(all));
}

// makeSolidFromMesh(positions: Float64Array, indices: Uint32Array|null) → shapeId
// Sew a triangle soup into a shell and make a solid, so imported meshes (STL, or
// a tessellated STEP) can take part in boolean operations.  Coplanar triangles
// are merged so flat-faced models become cheap to boolean.  Booleans on a solid
// with thousands of faces are pathologically slow and would freeze the (single-
// threaded) main process, so a too-dense mesh is rejected with a clear error
// rather than hanging — the caller surfaces it as a notification.
Val MakeSolidFromMesh(Js& js) {
  F64 pos = js.f64(js[0]);
  const double* p = pos.Data();
  const bool hasIdx = js.isTypedArray(js[1]);
  // Two independent knobs for the callers:
  //   skipCaps  — skip the tri/face REJECTION caps (which exist so an import's
  //               dense mesh can't hang a later boolean).  Export needs this
  //               (no boolean at all); the emboss stamp/body needs it too (a
  //               legitimately dense curved wrap that MUST be booleaned).
  //   fastSew   — sew with cutting OFF and skip the coplanar UnifySameDomain
  //               pass: near-instant, for EXPORT only (only tessellated/written,
  //               never booleaned).  A booleaned solid must keep cutting ON +
  //               unify so its faces share edges and the boolean stays cheap.
  // So: import = (false,false); export = (true,true); emboss = (true,false).
  const bool skipCaps =
      js.argc() > 2 && js.isBoolean(js[2]) && js.boolean(js[2]);
  const bool fastSew =
      js.argc() > 3 && js.isBoolean(js[3]) && js.boolean(js[3]);
  // keepApart -- points with normals (x, y, z, nx, ny, nz each): every
  // triangle a point lies on, facing that way, stays a face of its own
  // through the coplanar merge.  A Fusion Delete Face on a faceted body
  // removes ONE triangle, and merged into its flat neighbours it would take
  // them all with it.
  std::vector<double> keepPicks;
  if (js.argc() > 4 && js.isTypedArray(js[4])) {
    F64 k = js.f64(js[4]);
    keepPicks.assign(k.Data(), k.Data() + k.ElementLength());
  }

  // Sewing then unifying a very dense mesh is itself slow, so bail before that.
  const size_t kMaxTris = 50000;
  size_t triCount =
      hasIdx ? js.u32(js[1]).ElementLength() / 3
             : (pos.ElementLength() / 3) / 3;
  if (!skipCaps && triCount > kMaxTris)
    throw std::runtime_error(
        "Imported mesh is too detailed (" + std::to_string(triCount) +
        " triangles) to use in a boolean. Simplify or decimate it first.");

  const uint32_t nv = (uint32_t)(pos.ElementLength() / 3);
  // Each face handed to the sew, with the normal its triangle's winding
  // gives it -- see adoptWinding below.
  std::vector<TopoDS_Face> addedFaces;
  std::vector<gp_Dir> addedNormals;
  std::vector<TopoDS_Face> keptFaces;
  // Whether a pick lies on triangle abc and faces as it does.  The mesh is
  // float32 data, so a point is on the triangle within 1e-5 of its plane.
  auto picked = [&](const gp_Pnt& a, const gp_Pnt& b, const gp_Pnt& c,
                    const gp_Vec& n) {
    const double len = n.Magnitude();
    if (len <= 0) return false;
    const gp_Vec u = n / len;
    for (size_t i = 0; i + 5 < keepPicks.size(); i += 6) {
      const gp_Pnt q(keepPicks[i], keepPicks[i + 1], keepPicks[i + 2]);
      const gp_Vec qn(keepPicks[i + 3], keepPicks[i + 4], keepPicks[i + 5]);
      if (qn.Magnitude() <= 0 || u.Dot(qn) / qn.Magnitude() < 0.999) continue;
      if (std::abs(gp_Vec(a, q).Dot(u)) > 1e-5) continue;
      // Inside: q is on the inner side of each edge, within 1e-5.
      const gp_Pnt v[3] = {a, b, c};
      bool inside = true;
      for (int k = 0; k < 3 && inside; k++) {
        const gp_Vec e(v[k], v[(k + 1) % 3]);
        const gp_Vec side = u.Crossed(e);
        if (gp_Vec(v[k], q).Dot(side) / side.Magnitude() < -1e-5)
          inside = false;
      }
      if (inside) return true;
    }
    return false;
  };
  // Add every (non-degenerate) triangle as a face to a sewing pass, polling
  // the cancel flag periodically.  Reusable so we can try a fast pass then a
  // thorough fallback.
  auto fillSew = [&](BRepBuilderAPI_Sewing& sew) {
    auto addTri = [&](uint32_t ia, uint32_t ib, uint32_t ic) {
      gp_Pnt a(p[ia * 3], p[ia * 3 + 1], p[ia * 3 + 2]);
      gp_Pnt b(p[ib * 3], p[ib * 3 + 1], p[ib * 3 + 2]);
      gp_Pnt c(p[ic * 3], p[ic * 3 + 1], p[ic * 3 + 2]);
      if (a.Distance(b) < 1e-12 || b.Distance(c) < 1e-12 ||
          c.Distance(a) < 1e-12)
        return;
      BRepBuilderAPI_MakePolygon poly(a, b, c, Standard_True);
      if (!poly.IsDone()) return;
      BRepBuilderAPI_MakeFace face(poly.Wire(), Standard_True);
      if (!face.IsDone()) return;
      sew.Add(face.Face());
      gp_Vec n = gp_Vec(a, b).Crossed(gp_Vec(a, c));
      if (n.Magnitude() > 0) {
        addedFaces.push_back(face.Face());
        addedNormals.push_back(gp_Dir(n));
      }
      if (!keepPicks.empty() && picked(a, b, c, n))
        keptFaces.push_back(face.Face());
    };
    addedFaces.clear();
    addedNormals.clear();
    keptFaces.clear();
    if (hasIdx) {
      U32 idx = js.u32(js[1]);
      for (size_t i = 0; i + 2 < idx.ElementLength(); i += 3) {
        if ((i & 0x3FF) == 0 && CancelRequested())
          throw std::runtime_error("cancelled");
        addTri(idx[i], idx[i + 1], idx[i + 2]);
      }
    } else {
      for (uint32_t i = 0; i + 2 < nv; i += 3) {
        if ((i & 0x3FF) == 0 && CancelRequested())
          throw std::runtime_error("cancelled");
        addTri(i, i + 1, i + 2);
      }
    }
  };

  // Sewing options (tol, sewingMode, analysis, CUTTING, nonManifold).  The
  // cutting pass splits faces to resolve intersections; it's slow but produces
  // properly-shared edges so a later ShapeUpgrade_UnifySameDomain can merge
  // coplanar faces and the following BOOLEAN stays cheap.
  //   • Export (skipCaps): the solid is only tessellated / written, never
  //     booleaned, so cutting is pointless — disable it for a near-instant sew.
  //   • Boolean path (emboss stamp/body, STL import): cutting ON is REQUIRED —
  //     without it the un-cut per-triangle shell doesn't unify, the face count
  //     stays ~= the triangle count (blowing the kMaxFaces cap, or hanging the
  //     boolean), which broke emboss when this was globally disabled.
  // Is the mesh consistently wound?  Every edge (welded by position) walked
  // as often one way as the other -- which also holds where the surface
  // pinches and four triangles share an edge.
  bool windingConsistent = true;
  {
    std::map<std::tuple<double, double, double>, uint32_t> weld;
    auto vid = [&](uint32_t i) {
      return weld
          .emplace(std::make_tuple(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]),
                   (uint32_t)weld.size())
          .first->second;
    };
    std::unordered_map<uint64_t, int> balance;
    auto walk = [&](uint32_t ia, uint32_t ib, uint32_t ic) {
      const uint32_t v[3] = {vid(ia), vid(ib), vid(ic)};
      for (int k = 0; k < 3; k++) {
        const uint32_t u = v[k], w = v[(k + 1) % 3];
        if (u == w) continue;
        const uint64_t key = ((uint64_t)std::min(u, w) << 32) | std::max(u, w);
        balance[key] += u < w ? 1 : -1;
      }
    };
    if (hasIdx) {
      U32 idx = js.u32(js[1]);
      for (size_t i = 0; i + 2 < idx.ElementLength(); i += 3)
        walk(idx[i], idx[i + 1], idx[i + 2]);
    } else {
      for (uint32_t i = 0; i + 2 < nv; i += 3) walk(i, i + 1, i + 2);
    }
    for (const auto& kv : balance)
      if (kv.second != 0) {
        windingConsistent = false;
        break;
      }
  }

  // Sewing orients the faces by propagating across shared edges, and so
  // does ShapeFix_Shell; where the surface pinches (four triangles on one
  // edge) both can carry the orientation onto the wrong side, and a patch
  // comes out inside-out -- drawn from behind, so it looks missing (a wall
  // beside MultiSystem2's right boss, flipped by every boolean on the base
  // though the mesh itself was right).  A consistently wound mesh already
  // says which way every face faces: turn each sewn face to agree with the
  // triangle it came from.
  auto adoptWinding = [&](BRepBuilderAPI_Sewing& sew,
                          const TopoDS_Shape& shape) -> TopoDS_Shape {
    TopTools_DataMapOfShapeInteger source;
    for (size_t k = 0; k < addedFaces.size(); k++) {
      const TopoDS_Shape m = sew.IsModified(addedFaces[k])
                                 ? sew.Modified(addedFaces[k])
                                 : TopoDS_Shape(addedFaces[k]);
      for (TopExp_Explorer ex(m, TopAbs_FACE); ex.More(); ex.Next())
        if (!source.IsBound(ex.Current())) source.Bind(ex.Current(), (int)k);
    }
    // Whether each sewn face faces with its triangle or against it.  Which
    // of the two the sewn shell calls "outward" is the plane convention's
    // business, so no side is assumed: the faces are told apart, and the
    // smaller group -- the patch the orientation pass got wrong -- is
    // turned.  (Turning the larger one reversed the whole solid, which a
    // boolean then treats as everything outside it: every cut came back
    // empty.)
    std::vector<std::vector<std::pair<TopoDS_Face, int>>> shells;
    int with = 0, against = 0;
    for (TopExp_Explorer sx(shape, TopAbs_SHELL); sx.More(); sx.Next()) {
      shells.emplace_back();
      for (TopExp_Explorer fx(sx.Current(), TopAbs_FACE); fx.More();
           fx.Next()) {
        const TopoDS_Face face = TopoDS::Face(fx.Current());
        int k, side = 0;
        Handle(Geom_Plane) plane =
            Handle(Geom_Plane)::DownCast(BRep_Tool::Surface(face));
        if (!plane.IsNull() && source.Find(face, k)) {
          gp_Dir d = plane->Axis().Direction();
          if (face.Orientation() == TopAbs_REVERSED) d.Reverse();
          side = d.Dot(addedNormals[k]) < 0 ? -1 : 1;
          (side > 0 ? with : against)++;
        }
        shells.back().emplace_back(face, side);
      }
    }
    const int turn = against <= with ? -1 : 1;
    if ((turn < 0 ? against : with) == 0) return shape;
    BRep_Builder bb;
    TopoDS_Compound out;
    bb.MakeCompound(out);
    for (auto& faces : shells) {
      TopoDS_Shell shell;
      bb.MakeShell(shell);
      for (auto& [face, side] : faces) {
        if (side == turn) face.Reverse();
        bb.Add(shell, face);
      }
      shell.Closed(BRep_Tool::IsClosed(shell));
      bb.Add(out, shell);
    }
    return out;
  };

  // The sewn edges round each kept triangle, which the merge must not cross.
  TopTools_MapOfShape keptEdges;
  auto noteKept = [&](BRepBuilderAPI_Sewing& sew) {
    keptEdges.Clear();
    for (const TopoDS_Face& f : keptFaces) {
      const TopoDS_Shape m = sew.IsModified(f) ? sew.Modified(f)
                                               : TopoDS_Shape(f);
      for (TopExp_Explorer ex(m, TopAbs_EDGE); ex.More(); ex.Next())
        keptEdges.Add(ex.Current());
    }
  };

  TopoDS_Shape sewn;
  if (fastSew) {
    BRepBuilderAPI_Sewing sew(1.0e-6, Standard_True, Standard_True,
                              Standard_False, Standard_False);
    fillSew(sew);
    sew.Perform(CancelRange());
    sewn = sew.SewedShape();
    noteKept(sew);
    if (!sewn.IsNull() && windingConsistent) sewn = adoptWinding(sew, sewn);
    if (sewn.IsNull()) {
      // Fast pass produced nothing (a mesh that needs cutting) — retry full.
      BRepBuilderAPI_Sewing sewFull(1.0e-6);
      fillSew(sewFull);
      sewFull.Perform(CancelRange());
      sewn = sewFull.SewedShape();
      noteKept(sewFull);
      if (!sewn.IsNull() && windingConsistent)
        sewn = adoptWinding(sewFull, sewn);
    }
  } else {
    BRepBuilderAPI_Sewing sew(1.0e-6);
    fillSew(sew);
    sew.Perform(CancelRange());
    sewn = sew.SewedShape();
    noteKept(sew);
    if (!sewn.IsNull() && windingConsistent) sewn = adoptWinding(sew, sewn);
  }
  if (sewn.IsNull()) throw std::runtime_error("mesh sewing produced nothing");

  // Build a solid from EACH closed shell and orient each for positive volume
  // (material inside).  Orienting a multi-shell solid as a whole flips it by
  // TOTAL volume, so several disjoint shells (e.g. one per emboss letter) can
  // come out inside-out — wrong normals after the boolean, especially on the
  // fast (cutting-off) sew that doesn't re-orient faces itself.  Per-shell
  // orientation fixes each letter independently.
  TopoDS_Shape result = sewn;
  std::vector<TopoDS_Solid> solids;
  for (TopExp_Explorer ex(sewn, TopAbs_SHELL); ex.More(); ex.Next()) {
    TopoDS_Shell shell = TopoDS::Shell(ex.Current());
    if (fastSew && !windingConsistent) {
      // Cutting-off sewing keeps the mesh's own winding, which the developable
      // emboss wrap can leave INCONSISTENT (a curved / S-curve wall flips
      // handedness region to region — some triangles reversed).  Cutting-on
      // would re-orient them but hangs on this mesh; ShapeFix_Shell propagates a
      // consistent orientation across the shell (the same result, cheaply), so
      // the boolean and the rendered normals come out right.
      Handle(ShapeFix_Shell) sfs = new ShapeFix_Shell(shell);
      sfs->FixFaceOrientation(shell);
      if (!sfs->Shell().IsNull()) shell = sfs->Shell();
    }
    BRepBuilderAPI_MakeSolid ms(shell);
    if (!ms.IsDone()) {
      solids.clear();
      break;
    }
    TopoDS_Solid sol = ms.Solid();
    BRepLib::OrientClosedSolid(sol);
    // OrientClosedSolid can silently FAIL on a sewn triangle shell (its point
    // classification is unreliable there), leaving the solid inside-out —
    // negative volume.  An inside-out tool VANISHES from a union and inverts a
    // difference (the "missing letters" emboss bug).  Measure and flip: the
    // signed volume is ground truth.
    GProp_GProps props;
    BRepGProp::VolumeProperties(sol, props);
    if (props.Mass() < 0) sol = TopoDS::Solid(sol.Reversed());
    solids.push_back(sol);
  }
  if (solids.size() == 1) {
    result = solids[0];
  } else if (solids.size() > 1) {
    BRep_Builder bld;
    TopoDS_Compound comp;
    bld.MakeCompound(comp);
    for (const TopoDS_Solid& s : solids) bld.Add(comp, s);
    result = comp;
  }

  // Merge coplanar faces so a tessellated flat model collapses to a handful of
  // faces (a box: 12 triangles → 6 faces) the boolean can handle quickly.
  // Skipped only for the fast export sew (no boolean; unify is slow on a curved
  // mesh and would alter the triangles).
  if (!fastSew) {
    const TopoDS_Shape unmerged = result;
    try {
      ShapeUpgrade_UnifySameDomain unify(result, Standard_True, Standard_True,
                                         Standard_False);
      if (!keptEdges.IsEmpty()) unify.KeepShapes(keptEdges);
      unify.Build();
      if (!unify.Shape().IsNull()) result = unify.Shape();
    } catch (const std::exception&) {
      // keep the un-unified shape
    }
    // Merging can fold a mesh's sliver triangles into a face BRepMesh
    // cannot triangulate; the mesher leaves it out and the body is drawn --
    // and every boolean on it rebuilt -- with a hole (a 4 mm patch of
    // MultiSystem2's base top, lost at import and again each time the
    // recalc sewed a later step's mesh).  Keep the unmerged faces when
    // merging opened the mesh.
    if (!result.IsSame(unmerged)) {
      const long merged = OpenEdgeCount(result, 0.01);
      if (merged != 0) {
        const long before = OpenEdgeCount(unmerged, 0.01);
        if (before >= 0 && (merged < 0 || before < merged)) result = unmerged;
      }
    }
  }

  // After merging, a curved/organic mesh keeps roughly one face per triangle.
  // Reject one too big to boolean in reasonable time, UNLESS the caller opted
  // out (skipCaps): export never booleans, and the emboss stamp is a
  // legitimately dense curved wrap that must be booleaned.
  //
  // This was 5000, which refused an ordinary imported STL part (~14.6k faces).
  // Measured on clean curved meshes (this Mac, two runs): at 49k triangles
  // sewing took 5.0-5.3 s and the boolean after it under 2 s (1.1-1.9 s for
  // a fuse and a cut through a whole ring of faces); at 14.6k, 1.3 s and
  // 0.3-0.5 s.  The boolean is never the slow part, it runs in the OCC worker
  // and honours cancel, and this check comes AFTER the sew -- so a refusal
  // here had already paid the expensive stage.  It now matches kMaxTris,
  // which is checked BEFORE sewing and is the limit that actually saves
  // time.  A DIRTY mesh (open, self-intersecting) can be slow at any size;
  // no count tells clean from dirty.
  if (!skipCaps) {
    const int kMaxFaces = 50000;
    int faceCount = 0;
    for (TopExp_Explorer ex(result, TopAbs_FACE); ex.More(); ex.Next()) {
      if (++faceCount > kMaxFaces) break;
    }
    if (faceCount > kMaxFaces)
      throw std::runtime_error(
          "Imported mesh has too many curved faces to use in a boolean. "
          "Simplify it, or boolean against a primitive instead.");
  }

  return js.makeNumber(StoreShape(result));
}

// ════════════════════════════════════════════════════════════════════════
// Phase-0 full-pipeline smoke test (kept for existing test/ping.mjs)
// ════════════════════════════════════════════════════════════════════════

Val MakeCubeTessellated(Js& js) {
  double precision = js.argc() > 0 && js.isNumber(js[0]) ? js.number(js[0]) : 0.1;
  // Build the canonical 2×2×2 centred box from Phase 0.
  gp_Pnt p1(-1, -1, -1);
  gp_Pnt p2(1, 1, 1);
  BRepPrimAPI_MakeBox boxMaker(p1, p2);
  TopoDS_Shape shape = boxMaker.Shape();

  double linDefl = std::max(0.0001, precision / 10.0);
  std::vector<float> positions;
  std::vector<uint32_t> indices;
  TessellateInto(shape, linDefl, positions, indices);
  return MeshResult(js, positions, indices);
}

}  // namespace occ

namespace occ {
// Every op runs under OCC_CATCH_SIGNALS: a hardware fault inside OCC (a NULL
// dereference on a shape a cancelled boolean left empty, say) is rethrown as
// an exception the adapter returns to JS, where without it OCC printed
// "*** Abort ***" and exited -- taking the whole app with it, since the addon
// shares the process.  OSD::SetSignal alone does not do this: the fault needs a
// handler in scope to jump to.
template <occjs::Val (*F)(occjs::Js&)>
occjs::Val Guarded(occjs::Js& js) {
  OCC_CATCH_SIGNALS
  return F(js);
}
}  // namespace occ

const std::vector<occjs::Op>& occjs::Ops() {
  using namespace occ;
  static const std::vector<Op> ops = {
      // Smoke tests
      {"ping", Guarded<PingStr>},
      {"makeCubeTessellated", Guarded<MakeCubeTessellated>},

      // Primitives → shape ID
      {"makeBox", Guarded<MakeBox>},
      {"makeSphere", Guarded<MakeSphere>},
      {"makeCylinder", Guarded<MakeCylinder>},
      {"makeCone", Guarded<MakeCone>},
      {"makeEllipticCone", Guarded<MakeEllipticCone>},
      {"makeTorus", Guarded<MakeTorus>},
      {"makeExtrude", Guarded<MakeExtrude>},
      {"makeRevolve", Guarded<MakeRevolve>},
      {"makePipe", Guarded<MakePipe>},
      {"makeLoft", Guarded<MakeLoft>},

      // Transforms
      {"transformShape", Guarded<TransformShape>},
      {"mirrorShape", Guarded<MirrorShape>},
      {"rotateShapeAxis", Guarded<RotateShapeAxis>},
      {"scaleShape", Guarded<ScaleShape>},
      {"scaleShapeXYZ", Guarded<ScaleShapeXYZ>},

      // Boolean ops
      {"booleanOp", Guarded<BooleanOp>},

      // Chamfer / fillet and the other modify ops
      {"chamferShape", Guarded<ChamferShape>},
      {"filletShape", Guarded<FilletShape>},
      {"fullRoundFaces", Guarded<FullRoundFaces>},
      {"pushPullFaces", Guarded<PushPullFaces>},
      {"makeWrappedRelief", Guarded<MakeWrappedRelief>},
      {"draftFaces", Guarded<DraftFaces>},
      {"makeShell", Guarded<MakeShell>},
      {"deleteFaces", Guarded<DeleteFaces>},
      {"makeHole", Guarded<MakeHole>},
      {"makeThread", Guarded<MakeThread>},
      {"enrichSubGeo", Guarded<EnrichSubGeo>},
      {"faceNames", Guarded<FaceNames>},
      {"namedFacePoint", Guarded<NamedFacePoint>},
      {"faceOutline", Guarded<FaceOutline>},

      // Tessellation
      {"tessellate", Guarded<TessellateShape>},

      // Export / import and mesh tools
      {"exportSTEP", Guarded<ExportSTEP>},
      {"importSTEP", Guarded<ImportSTEP>},
      {"shapeSolids", Guarded<ShapeSolids>},
      {"separateSolids", Guarded<SeparateSolids>},
      {"makeCompound", Guarded<MakeCompound>},
      {"makeSolidFromMesh", Guarded<MakeSolidFromMesh>},
      {"weldMesh", Guarded<WeldMesh>},
      {"simplifyMesh", Guarded<SimplifyMesh>},
      {"recognizeSurfaces", Guarded<RecognizeSurfaces>},
      {"rebuildSurfaces", Guarded<RebuildSurfaces>},

      // Shape store management
      {"releaseShape", Guarded<ReleaseShape>},
      {"shapeVolume", Guarded<ShapeVolume>},
      {"shapeDistance", Guarded<ShapeDistance>},
      {"shapeToBrep", Guarded<ShapeToBrep>},
      {"shapeFromBrep", Guarded<ShapeFromBrep>},
      {"clearAll", Guarded<ClearAll>},
      {"shapeCount", Guarded<ShapeCount>},
      {"rememberedHits", Guarded<RememberedHitCount>},
      {"setCancelBuffer", Guarded<SetCancelBuffer>},
      {"timeLimit", Guarded<TimeLimit>},
  };
  return ops;
}
