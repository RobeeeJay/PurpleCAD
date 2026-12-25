#include "occ_core.h"
#include <TopoDS_Iterator.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <functional>

namespace occ {

// ════════════════════════════════════════════════════════════════════════
// Exported functions — boolean operations
// ════════════════════════════════════════════════════════════════════════

// Does a face's parameter range go further than one period of its surface?
bool WiderThanATurn(const TopoDS_Face& face) {
  BRepAdaptor_Surface s(face, false);
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  return (s.IsUPeriodic() && u1 - u0 > s.UPeriod() + 1e-6) ||
         (s.IsVPeriodic() && v1 - v0 > s.VPeriod() + 1e-6);
}

// UnifySameDomain, except where unifying spoils a round face:
//
// - It merges faces of one periodic surface into a face that goes more than a
//   full turn round it.  The Fusion medal's ring wall and its backing disc
//   became one cylinder face from 0 to 7.67 rad -- the disc's wall, open at
//   the hook, glued to the ring's full turn across the period -- and
//   MakeFillet's walk along its rim failed at any radius (StripeStatus
//   WalkingFailure).  BRepCheck calls the face valid; nothing but a fillet
//   minds.
// - It breaks a face it doesn't even merge.  Half a part joined to its mirror
//   image, with a bore centred on the mirror plane, has two half cylinders
//   whose axes turn opposite ways; one came out with an edge a full turn off
//   its surface.  It draws right, but it is invalid and has a negative area,
//   so a chip holder measured 110.7 cm3 instead of 68.5.
//
// Either way it is done again with the edges of those faces kept.  Each go
// works on a copy, because the unifier writes to the body it is given: a
// second go on the first one's leavings stayed broken, and a bevel's retry
// spoiled the stored body it was made from.
Unified UnifyWithinATurn(const TopoDS_Shape& body) {
  auto unify = [&](const std::function<void(ShapeUpgrade_UnifySameDomain&,
                                            const TopoDS_Shape&)>& keep) {
    BRepBuilderAPI_Copy copy(body);
    TopTools_ListOfShape from;
    from.Append(body);
    Handle(BRepTools_History) history = new BRepTools_History(from, copy);
    ShapeUpgrade_UnifySameDomain unifier(copy.Shape(), Standard_True,
                                         Standard_True, Standard_True);
    keep(unifier, copy.Shape());
    unifier.Build();
    history->Merge(unifier.History());
    return Unified{unifier.Shape(), history};
  };
  const Unified first = unify([](auto&, const TopoDS_Shape&) {});
  // Two cones in one line, a cone foot and the chamfer that carries it on up a
  // shaft, came back as one face whose rim lay 0.83 mm off, under a tolerance
  // as wide.  It is valid and has the right volume; it draws wrong, and the
  // next boolean goes wrong on it.
  const double loose = std::max(1e-3, 2 * Loosest(body));
  TopTools_IndexedMapOfShape wide, broken;
  for (TopExp_Explorer ex(first.shape, TopAbs_FACE); ex.More(); ex.Next()) {
    const TopoDS_Face face = TopoDS::Face(ex.Current());
    const BRepAdaptor_Surface s(face, false);
    if (!s.IsUPeriodic() && !s.IsVPeriodic()) continue;
    if (WiderThanATurn(face))
      wide.Add(face);
    else if (Loosest(face) > loose || !BRepCheck_Analyzer(face).IsValid())
      broken.Add(face);
  }
  if (wide.IsEmpty() && broken.IsEmpty()) return first;

  // Which of `into` a face of the body went into, if any.
  auto image = [&](const TopoDS_Shape& f,
                   const TopTools_IndexedMapOfShape& into) -> int {
    for (const TopoDS_Shape& m : first.history->Modified(f))
      if (into.Contains(m)) return into.FindIndex(m);
    return 0;
  };
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  return unify([&](ShapeUpgrade_UnifySameDomain& again,
                   const TopoDS_Shape& copy) {
    // A copy's parts come in the body's own order.
    TopTools_IndexedMapOfShape copied;
    TopExp::MapShapes(copy, TopAbs_EDGE, copied);
    TopTools_IndexedMapOfShape edges;
    TopExp::MapShapes(body, TopAbs_EDGE, edges);
    for (int i = 1; i <= edgeFaces.Extent(); ++i) {
      const TopTools_ListOfShape& faces = edgeFaces(i);
      bool keep = false;
      for (const TopoDS_Shape& f : faces) keep = keep || image(f, broken);
      if (!keep && faces.Extent() == 2 &&
          !faces.First().IsSame(faces.Last())) {
        const int a = image(faces.First(), wide);
        keep = a && a == image(faces.Last(), wide);
      }
      if (keep)
        again.KeepShape(copied(edges.FindIndex(edgeFaces.FindKey(i))));
    }
  });
}

// Whether a union is smaller than one of the bodies in it.  OCC's fuse of an
// arm cuff and the cylinder that had cut it came back empty, whatever the
// fuzzy value, with no error or warning, and a body turned inside out takes
// the other one with it.  One that isn't closed holds no volume to compare,
// and a join with an open mesh goes ahead, with a warning (openMeshNotice), so
// there only an empty result counts.
static bool LostABody(const TopoDS_Shape& result,
                      const std::vector<TopoDS_Shape>& in) {
  // Solid by solid: a volume is integrated from the middle of what it is of,
  // and the error grows with how far its faces are from there.
  auto volume = [](const TopoDS_Shape& s) {
    double sum = 0;
    TopExp_Explorer ex(s, TopAbs_SOLID);
    if (!ex.More()) return std::abs(AdaptiveVolume(s, 1e-3));
    for (; ex.More(); ex.Next())
      sum += std::abs(AdaptiveVolume(ex.Current(), 1e-3));
    return sum;
  };
  for (const auto& s : in)
    for (TopExp_Explorer ex(s, TopAbs_SHELL); ex.More(); ex.Next())
      if (!BRep_Tool::IsClosed(ex.Current()))
        return !TopExp_Explorer(result, TopAbs_FACE).More();
  const double whole = volume(result);
  return std::any_of(in.begin(), in.end(), [&](const TopoDS_Shape& s) {
    // Most of a pattern's copies can't fill the whole even as boxes.
    Bnd_Box box;
    BRepBndLib::Add(s, box, false);
    double x0, y0, z0, x1, y1, z1;
    if (box.IsVoid()) return false;
    box.Get(x0, y0, z0, x1, y1, z1);
    return (x1 - x0) * (y1 - y0) * (z1 - z0) > whole &&
           whole < 0.99 * volume(s);
  });
}

// booleanOp(shapeIds: number[], operation: "union"|"difference"|"intersection")
// → newShapeId
static TopoDS_Shape BuildBoolean(const std::string& op,
                                 const std::vector<TopoDS_Shape>& in) {
  // A small fuzzy value lets the fuse weld hairline gaps where independently
  // built solids touch (e.g. several extruded parts that abut) — each prism is
  // built in its own centroid-local frame and transformed back, so shared
  // faces aren't bit-for-bit coincident.  Value is in scene units (1 = 10 mm),
  // i.e. ~1e-4 mm: far above float round-off, far below any real feature.
  const Standard_Real kFuzzy = 1.0e-5;

  // A tool can be a COMPOUND of several solids (a sewn multi-letter emboss
  // stamp).  BRepAlgoAPI_Fuse's two-shape constructor silently DROPS a
  // compound tool (the union comes back as just the body — "missing
  // letters"), so explode compounds into the BOP tools list instead.
  auto appendSolids = [](const TopoDS_Shape& s, TopTools_ListOfShape& into) {
    if (s.ShapeType() == TopAbs_COMPOUND) {
      bool any = false;
      for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next()) {
        into.Append(ex.Current());
        any = true;
      }
      if (any) return;
    }
    into.Append(s);
  };

  TopoDS_Shape result = in[0];
  // A difference takes all its tools in ONE cut: A - B - C is A - (B + C).
  // Cut one tool at a time, every pass re-intersected the whole of A, which
  // is most of a cut's cost on a curved body: a flag cut by the 26 regions of
  // a traced graphic spent 11-12 s on each, 310 s in all, against 19 s for one
  // pass with the same volume.  An intersection stays a chain, since a cut's
  // or common's tools count as one group (A & (B + C) is not A & B & C).
  if (op == "difference" && in.size() > 2) {
    TopTools_ListOfShape args, tools;
    appendSolids(result, args);
    for (size_t i = 1; i < in.size(); i++) appendSolids(in[i], tools);
    BRepAlgoAPI_Cut cut;
    cut.SetArguments(args);
    cut.SetTools(tools);
    cut.Build(CancelRange());
    return cut.Shape();
  }
  for (size_t i = 1; i < in.size(); i++) {
    const TopoDS_Shape& tool = in[i];
    TopTools_ListOfShape args, tools;
    appendSolids(result, args);
    appendSolids(tool, tools);
    if (op == "union") {
      BRepAlgoAPI_Fuse fuse;
      fuse.SetArguments(args);
      fuse.SetTools(tools);
      fuse.SetFuzzyValue(kFuzzy);
      fuse.Build(CancelRange());
      result = fuse.Shape();
    } else if (op == "difference") {
      BRepAlgoAPI_Cut cut;
      cut.SetArguments(args);
      cut.SetTools(tools);
      cut.Build(CancelRange());
      result = cut.Shape();
    } else if (op == "intersection") {
      BRepAlgoAPI_Common common;
      common.SetArguments(args);
      common.SetTools(tools);
      common.Build(CancelRange());
      result = common.Shape();
    } else {
      throw std::runtime_error("unknown boolean operation: " + op);
    }
  }

  if (op == "union" && !result.IsNull() && LostABody(result, in))
    return TopoDS_Shape();

  // After fusing, the seams where the parts met are left as pairs of coplanar
  // faces split by sliver edges — exactly what a later chamfer/fillet chokes
  // on ("geometry rejected the operation").  Unify the same-domain faces/edges
  // so the body has clean single faces.  Only for union (the case that creates
  // those internal seams); fall back to the raw result if unification rejects.
  if (!result.IsNull() && op == "union") {
    try {
      result = UnifyWithinATurn(result).shape;
    } catch (const std::exception&) {
      // keep the un-unified fuse result
    }
  }
  return result;
}

Val BooleanOp(Js& js) {
  Val ids = js[0];
  const std::string op = js.string(js[1]);
  if (js.length(ids) < 2)
    throw std::runtime_error("booleanOp requires at least 2 shape ids");
  std::vector<TopoDS_Shape> in;
  for (uint32_t i = 0; i < js.length(ids); i++)
    in.push_back(FetchShape(js.int32(js.at(ids, i))));
  const TopoDS_Shape result = RememberedOr(
      DigestOf("boolean " + op, in), [&] { return BuildBoolean(op, in); });
  // A build that was cancelled (or failed) leaves an empty shape.  Returning
  // its id as a result let a caller go on to mesh it, which faulted and took
  // the app down; 0 is the "no result" every caller already handles.
  if (result.IsNull()) return js.makeNumber(0);
  return js.makeNumber(StoreShape(result));
}

// draftFaces(id, neutral{nx,ny,nz,cx,cy,cz}, subGeo, angleRad) → newShapeId
// Applies a draft (taper) to each selected face, pivoting it about its
// intersection with the NEUTRAL plane (the picked main face's plane) by
// `angleRad` along the pull direction (= the main face's normal).  Used for
// mould/cast draft.  0 = sentinel "operation rejected".
Val DraftFaces(Js& js) {
  int id               = js.int32(js[0]);
  Val neutral = js[1];
  Val sg      = js[2];
  double angle         = js.num(js[3], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  if (spec.faces.empty() || std::abs(angle) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  double nx = js.num(js.get(neutral, "nx")), ny = js.num(js.get(neutral, "ny")),
         nz = js.num(js.get(neutral, "nz"));
  double cx = js.num(js.get(neutral, "cx")), cy = js.num(js.get(neutral, "cy")),
         cz = js.num(js.get(neutral, "cz"));
  gp_Vec nv(nx, ny, nz);
  if (nv.Magnitude() < 1e-9) return js.makeNumber(0);
  gp_Dir pullDir(nv);
  gp_Pln neutralPlane(gp_Pnt(cx, cy, cz), pullDir);

  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  if (faces.empty()) return js.makeNumber(0);

  try {
    BRepOffsetAPI_DraftAngle draft(shape);
    bool any = false;
    for (const auto& face : faces) {
      draft.Add(face, pullDir, angle, neutralPlane);
      if (draft.AddDone()) {
        any = true;
        continue;
      }
      // Faces known to be the ones meant (a Fusion taper's) go together or not
      // at all: one left upright is a different body, with nothing said.
      if (spec.faces.front().onFace) return js.makeNumber(0);
      draft.Remove(face);  // skip a face the draft can't take
    }
    if (!any) return js.makeNumber(0);
    draft.Build(CancelRange());
    if (!draft.IsDone()) return js.makeNumber(0);
    return js.makeNumber(StoreNamedSolid(draft.Shape(),
                        PropagateFaceNames(draft, draft.Shape(), rec.faces)));
  } catch (const std::exception& e) {
    throw std::runtime_error(
      std::string("Draft failed — try a smaller angle or a different face (") +
      e.what() + ")");
  }
}

// `s` with each shell's faces in a fixed order, by centroid and then area:
// the same faces, sharing the same edges, only listed differently.  OCC
// hashes a shape by its address and its offset walks maps of shapes, so the
// same body shelled twice came back in a different face order almost every
// time, and a fillet on the result follows the order (three different meshes
// from four recalcs of the Pi 3 lid).
static TopoDS_Shape InFixedFaceOrder(const TopoDS_Shape& s) {
  BRep_Builder builder;
  TopoDS_Shape out;
  if (s.ShapeType() == TopAbs_SHELL) {
    TopoDS_Shell shell;
    builder.MakeShell(shell);
    out = shell;
  } else if (s.ShapeType() == TopAbs_SOLID) {
    TopoDS_Solid solid;
    builder.MakeSolid(solid);
    out = solid;
  } else if (s.ShapeType() == TopAbs_COMPOUND) {
    TopoDS_Compound all;
    builder.MakeCompound(all);
    out = all;
  } else {
    return s;
  }
  struct Keyed {
    double key[4];
    TopoDS_Shape shape;
  };
  std::vector<Keyed> kids;
  for (TopoDS_Iterator it(s, false, false); it.More(); it.Next()) {
    Keyed k{{0, 0, 0, 0}, it.Value()};
    if (s.ShapeType() == TopAbs_SHELL) {
      GProp_GProps props;
      BRepGProp::SurfaceProperties(it.Value(), props);
      const gp_Pnt c = props.CentreOfMass();
      k = {{c.X(), c.Y(), c.Z(), props.Mass()}, it.Value()};
    } else {
      k.shape = InFixedFaceOrder(it.Value());
    }
    kids.push_back(k);
  }
  if (s.ShapeType() == TopAbs_SHELL)
    std::stable_sort(kids.begin(), kids.end(), [](const Keyed& a, const Keyed& b) {
      for (int i = 0; i < 4; i++)
        if (std::abs(a.key[i] - b.key[i]) > 1e-7) return a.key[i] < b.key[i];
      return a.shape.Orientation() < b.shape.Orientation();
    });
  for (const auto& k : kids) builder.Add(out, k.shape);
  out.Closed(s.Closed());
  out.Orientable(s.Orientable());
  out.Orientation(s.Orientation());
  out.Location(s.Location());
  return out;
}

// MakeShell(shapeId, thickness, subGeo?) → hollow the solid inward by
// |thickness|.  With no faces in subGeo the result is a closed hollow; the
// faces it names (picked like draft's: normal + point, or a persistent name)
// are removed instead, leaving the shell open there -- a tray, a box with no
// lid.  0 = sentinel "operation rejected" — the JS bridge turns it into an
// error.
//
// Each SOLID is hollowed on its own.  A union comes back from OCC as a
// COMPOUND (even with one solid in it), and the offset of a compound is a bare
// shell with no solid, so cutting it out failed and every thickness was
// refused -- every extrudeUnion body hit this.
Val MakeShell(Js& js) {
  int id           = js.int32(js[0]);
  double thickness = js.num(js[1], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  if (std::abs(thickness) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  std::vector<TopoDS_Face> open;
  if (js.argc() > 2 && !js.isUndefined(js[2]) && !js.isNull(js[2])) {
    EdgeFaceSpec spec = ParseSubGeo(js, js[2]);
    if (!spec.faces.empty()) {
      open = SelectSubGeoFaces(shape, spec, &rec.faces);
      // Faces were asked for and none matched: a closed hollow instead would
      // look like success while ignoring the pick.
      if (open.empty()) return js.makeNumber(0);
    }
  }

  // Removing faces: MakeThickSolid offsets the remaining faces inward and
  // leaves the removed ones open.  Faces are given per solid, since a union
  // arrives as a compound (see below).
  auto openShell = [&](const TopoDS_Shape& solid,
                       const NCollection_List<TopoDS_Shape>& closing)
      -> TopoDS_Shape {
    try {
      BRepOffsetAPI_MakeThickSolid thick;
      thick.MakeThickSolidByJoin(solid, closing, -std::abs(thickness), 1e-3,
                                 BRepOffset_Skin, false, false, GeomAbs_Arc,
                                 false, CancelRange());
      if (!thick.IsDone()) return TopoDS_Shape();
      return thick.Shape();
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Shell failed — try a thinner wall or another face (") +
          e.what() + ")");
    }
  };

  // Closed hollow with a wall of |thickness|: offset every face inward to get
  // the inner void solid, then cut it from the original.  (MakeThickSolid's
  // join/simple paths need a face to remove or an open shell; this works on
  // any closed solid with no face selection.)
  auto hollow = [&](const TopoDS_Shape& solid) -> TopoDS_Shape {
    TopoDS_Shape inner;
    try {
      BRepOffsetAPI_MakeOffsetShape off;
      off.PerformByJoin(solid, -std::abs(thickness), 1e-3);
      if (!off.IsDone()) return TopoDS_Shape();
      inner = off.Shape();
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Shell failed — try a smaller thickness (") + e.what() +
          ")");
    }
    if (inner.IsNull()) return TopoDS_Shape();

    BRepAlgoAPI_Cut cut(solid, inner);
    cut.SetFuzzyValue(1.0e-5);
    cut.Build(CancelRange());
    if (!cut.IsDone()) return TopoDS_Shape();
    return cut.Shape();
  };

  std::vector<TopoDS_Shape> pieces;
  for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next()) {
    NCollection_List<TopoDS_Shape> closing;
    TopTools_IndexedMapOfShape own;
    TopExp::MapShapes(ex.Current(), TopAbs_FACE, own);
    for (const auto& f : open)
      if (own.Contains(f)) closing.Append(f);
    TopoDS_Shape piece =
        closing.IsEmpty() ? hollow(ex.Current()) : openShell(ex.Current(), closing);
    if (piece.IsNull()) return js.makeNumber(0);
    // A shell always removes material.  MakeThickSolid can report IsDone and
    // return the solid untouched (opening a small ledge face of a cut body),
    // which would be committed as a "shell" that did nothing.
    GProp_GProps was, now;
    BRepGProp::VolumeProperties(ex.Current(), was);
    BRepGProp::VolumeProperties(piece, now);
    if (std::abs(was.Mass()) - std::abs(now.Mass()) <
        1e-6 * std::abs(was.Mass()))
      return js.makeNumber(0);
    pieces.push_back(InFixedFaceOrder(piece));
  }
  if (pieces.empty()) return js.makeNumber(0);
  if (pieces.size() == 1) return js.makeNumber(StoreShape(pieces[0]));

  TopoDS_Compound all;
  BRep_Builder builder;
  builder.MakeCompound(all);
  for (const auto& piece : pieces) builder.Add(all, piece);
  return js.makeNumber(StoreShape(all));
}

// Build the helical thread groove solid for an internal (tapped) hole: an ISO
// 60° V profile swept along a helix on the bore wall.  Returns a null shape on
// failure so the caller can fall back to a plain bore.
static TopoDS_Shape BuildThreadGroove(
    const gp_Pnt& start, const gp_Dir& axisDir,
    double minR, double majR, double pitch, double length) {
  try {
    if (pitch < 1e-6 || majR <= minR) return TopoDS_Shape();
    gp_Ax3 cylAx(start, axisDir);
    Handle(Geom_CylindricalSurface) surf = new Geom_CylindricalSurface(cylAx, minR);
    const double TWO_PI = 2.0 * M_PI;
    // Cover the bore length plus an extra turn each end so the groove runs out
    // cleanly past the cut faces.  The caller offsets `start` into the part by
    // one pitch so this lead-in lands on the entry face, not above it.
    double vEnd = length + 2.0 * pitch;
    double uEnd = (vEnd / pitch) * TWO_PI;
    // Straight line in (u = angle, v = height) param space → a helix in 3D.
    // Bind Value()'s Handle(Geom2d_TrimmedCurve) to its own name before the
    // upcast: gcc rejects copy-initialising a Handle(Geom2d_Curve) directly
    // from the returned handle ("conversion to non-scalar type requested"),
    // though it accepts the identical upcast from a named handle.  clang
    // accepts both, so writing it the short way builds on macOS and breaks
    // the Linux build only.
    Handle(Geom2d_TrimmedCurve) segTrimmed =
      GCE2d_MakeSegment(gp_Pnt2d(0.0, -pitch), gp_Pnt2d(uEnd, vEnd - pitch))
        .Value();
    Handle(Geom2d_Curve) seg = segTrimmed;
    TopoDS_Edge helixE = BRepBuilderAPI_MakeEdge(seg, surf);
    BRepLib::BuildCurves3d(helixE);
    TopoDS_Wire helixW = BRepBuilderAPI_MakeWire(helixE);

    // Triangular V profile in the axial plane at the helix start, base on the
    // bore wall (minR) and apex outward at majR.
    gp_Dir xdir = cylAx.XDirection();
    gp_Vec vx(xdir), vz(axisDir);
    double axialHalf = (majR - minR) * 0.5774; // tan(30°) for a 60° thread
    gp_Pnt base(start.XYZ() + (minR * vx).XYZ());
    gp_Pnt pTop(base.XYZ() + (axialHalf * vz).XYZ());
    gp_Pnt pBot(base.XYZ() + (-axialHalf * vz).XYZ());
    gp_Pnt pApex(start.XYZ() + (majR * vx).XYZ());
    BRepBuilderAPI_MakePolygon poly(pTop, pApex, pBot, Standard_True);
    if (!poly.IsDone()) return TopoDS_Shape();
    TopoDS_Wire profile = poly.Wire();

    BRepOffsetAPI_MakePipeShell pipe(helixW);
    pipe.Add(profile);
    pipe.SetMode(Standard_True); // Frenet frame — stable on a constant helix
    pipe.Build(CancelRange());
    if (!pipe.IsDone()) return TopoDS_Shape();
    if (!pipe.MakeSolid()) return TopoDS_Shape();
    return pipe.Shape();
  } catch (const std::exception&) {
    return TopoDS_Shape();
  }
}

// MakeHole(px,py,pz, dx,dy,dz, length, diameter, tolerance) → a plain bore
// cylinder (the hole's negative volume) drilled from (p) along (d).  For a
// threaded hole the caller passes the MINOR diameter here and cuts MakeThread's
// groove as a second step (separate cuts are far more robust than fusing a
// helical solid).  `tolerance` adds radial clearance.
Val MakeHole(Js& js) {
  double px = js.num(js[0], 0.0), py = js.num(js[1], 0.0),
         pz = js.num(js[2], 0.0);
  double dx = js.num(js[3], 0.0), dy = js.num(js[4], -1.0),
         dz = js.num(js[5], 0.0);
  double length    = js.num(js[6], 1.0);
  double diameter  = js.num(js[7], 0.5);
  double tolerance = js.num(js[8], 0.0);

  if (length <= 1e-7 || diameter <= 1e-7) return js.makeNumber(0);
  gp_Vec dv(dx, dy, dz);
  if (dv.Magnitude() < 1e-9) return js.makeNumber(0);
  gp_Ax2 ax(gp_Pnt(px, py, pz), gp_Dir(dv));
  BRepPrimAPI_MakeCylinder cyl(ax, diameter / 2.0 + tolerance, length);
  cyl.Build(CancelRange());
  if (!cyl.IsDone()) return js.makeNumber(0);
  return js.makeNumber(StoreShape(cyl.Shape()));
}

// MakeThread(px,py,pz, dx,dy,dz, length, majorDia, pitch, tolerance) → the ISO
// internal thread groove solid (cut as a second tool after the bore).  Returns
// 0 when the helical sweep can't be built, so the caller just leaves a plain
// bore.  Crests at the minor radius, roots at majorDia/2.
Val MakeThread(Js& js) {
  double px = js.num(js[0], 0.0), py = js.num(js[1], 0.0),
         pz = js.num(js[2], 0.0);
  double dx = js.num(js[3], 0.0), dy = js.num(js[4], -1.0),
         dz = js.num(js[5], 0.0);
  double length    = js.num(js[6], 1.0);
  double majorDia  = js.num(js[7], 0.6);
  double pitch     = js.num(js[8], 0.1);
  double tolerance = js.num(js[9], 0.0);

  gp_Vec dv(dx, dy, dz);
  if (dv.Magnitude() < 1e-9 || pitch <= 1e-6) return js.makeNumber(0);
  gp_Dir axisDir(dv);
  gp_Pnt start(px, py, pz);
  double majR = majorDia / 2.0 + tolerance;
  double minR = majR - 0.5413 * pitch;
  if (minR < 1e-4) return js.makeNumber(0);
  TopoDS_Shape groove =
    BuildThreadGroove(start, axisDir, minR, majR, pitch, length);
  if (groove.IsNull()) return js.makeNumber(0);
  return js.makeNumber(StoreShape(groove));
}

// enrichSubGeo(shapeId, subGeo) → subGeo with each edge's two adjacent face
// normals resolved (n1, n2).  Called once at chamfer/fillet creation — when
// the stored endpoint coordinates still line up with the (pre-resize) shape —
// so later regens can re-find the edge by its resize-invariant normals after
// a parametric resize moves the endpoints.  Edges that already carry normals
// pass through untouched; faces are returned unchanged.
Val EnrichSubGeo(Js& js) {
  int id = js.int32(js[0]);
  Val sg = js[1];
  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec = ParseSubGeo(js, sg);

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaceMap;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaceMap);

  Val outEdges = js.makeArray(static_cast<uint32_t>(spec.edges.size()));
  for (size_t i = 0; i < spec.edges.size(); i++) {
    const auto& ep = spec.edges[i];
    Val eo = js.makeObject();
    js.set(eo, "ax", ep.ax); js.set(eo, "ay", ep.ay); js.set(eo, "az", ep.az);
    js.set(eo, "bx", ep.bx); js.set(eo, "by", ep.by); js.set(eo, "bz", ep.bz);

    // Stamp the persistent edge name (its adjacent face-pair) so a later regen
    // resolves the rim by name — robust to a re-tessellation that moves the
    // endpoints.  The picked coords come from the DISPLAY mesh, whose
    // tessellation may differ from this OCC solid, so match tolerantly:
    // exact endpoints first, then midpoint-on-segment (same as the regen
    // selector), before naming the edge from rec.edges.
    if (ep.name.empty() && !rec.edges.empty()) {
      TopoDS_Shape hit;
      for (TopExp_Explorer ee(shape, TopAbs_EDGE); ee.More(); ee.Next()) {
        if (EdgeMatchesEndpoints(TopoDS::Edge(ee.Current()),
                                 {ep.ax, ep.ay, ep.az},
                                 {ep.bx, ep.by, ep.bz})) {
          hit = ee.Current();
          break;
        }
      }
      if (hit.IsNull()) {
        for (TopExp_Explorer ee(shape, TopAbs_EDGE); ee.More(); ee.Next()) {
          if (EdgeMidpointOnSegment(TopoDS::Edge(ee.Current()),
                                    {ep.ax, ep.ay, ep.az},
                                    {ep.bx, ep.by, ep.bz}, 0.05)) {
            hit = ee.Current();
            break;
          }
        }
      }
      if (!hit.IsNull())
        for (const auto& kv : rec.edges)
          if (kv.second.IsSame(hit)) {
            js.set(eo, "name", js.makeString(kv.first));
            break;
          }
    } else if (!ep.name.empty()) {
      js.set(eo, "name", js.makeString(ep.name));
    }

    double n1[3], n2[3];
    bool have = false;
    if (ep.hasNormals) {
      n1[0] = ep.n1x; n1[1] = ep.n1y; n1[2] = ep.n1z;
      n2[0] = ep.n2x; n2[1] = ep.n2y; n2[2] = ep.n2z;
      have = true;
    } else {
      TopExp_Explorer eexp(shape, TopAbs_EDGE);
      for (; eexp.More(); eexp.Next()) {
        TopoDS_Edge edge = TopoDS::Edge(eexp.Current());
        if (EdgeMatchesEndpoints(edge, {ep.ax, ep.ay, ep.az},
                                 {ep.bx, ep.by, ep.bz})) {
          auto norms = EdgeAdjacentNormals(edge, edgeFaceMap);
          if (norms.size() >= 2) {
            n1[0] = norms[0].x; n1[1] = norms[0].y; n1[2] = norms[0].z;
            n2[0] = norms[1].x; n2[1] = norms[1].y; n2[2] = norms[1].z;
            have = true;
          }
          break;
        }
      }
    }
    if (have) {
      Val a1 = js.makeArray(3);
      Val a2 = js.makeArray(3);
      for (int k = 0; k < 3; k++) {
        js.setAt(a1, uint32_t(k), js.makeNumber(n1[k]));
        js.setAt(a2, uint32_t(k), js.makeNumber(n2[k]));
      }
      js.set(eo, "n1", a1);
      js.set(eo, "n2", a2);
    }
    // The pick is rebuilt field by field, so its direction is carried over
    // by hand; dropped, an angle chamfer measures on an arbitrary face.
    if (ep.hasDir) {
      Val dir = js.makeArray(3);
      js.setAt(dir, 0, js.makeNumber(ep.dx));
      js.setAt(dir, 1, js.makeNumber(ep.dy));
      js.setAt(dir, 2, js.makeNumber(ep.dz));
      js.set(eo, "dir", dir);
    }
    js.setAt(outEdges, uint32_t(i), eo);
  }

  // Faces: pass through unchanged, but stamp each with the persistent NAME of
  // the face it currently selects, so later regens resolve it by name instead
  // of coordinates.  Resolve the pick to a face (coord/normal), then match it
  // to a named face by identity (IsSame).
  Val outFaces;
  if (js.has(sg, "faces") && js.isArray(js.get(sg, "faces"))) {
    Val inFaces = js.get(sg, "faces");
    outFaces = js.makeArray(js.length(inFaces));
    for (uint32_t i = 0; i < js.length(inFaces) && i < spec.faces.size(); i++) {
      Val fo = js.at(inFaces, i);
      if (spec.faces[i].name.empty()) {
        EdgeFaceSpec one;
        one.faces.push_back(spec.faces[i]);
        auto sel = SelectSubGeoFaces(shape, one);
        if (!sel.empty()) {
          for (const auto& kv : rec.faces) {
            if (kv.second.IsSame(sel[0])) {
              js.set(fo, "name", js.makeString(kv.first));
              break;
            }
          }
        }
      }
      js.setAt(outFaces, i, fo);
    }
  } else {
    outFaces = js.makeArray(0);
  }

  Val out = js.makeObject();
  js.set(out, "edges", outEdges);
  js.set(out, "faces", outFaces);
  return out;
}


// The picked faces less every connected group of them lying in one plane
// beside a face that stays in that plane: extending that face over the gap
// gives the body back as it was, which is Fusion's result (a faceted body's
// flat triangles deleted from a flat top keep its volume), but OCC's
// defeaturing refuses it with a warning.
static std::vector<TopoDS_Face> WithoutFlatGroups(
    const TopoDS_Shape& shape, const std::vector<TopoDS_Face>& faces) {
  auto planeOf = [](const TopoDS_Face& f, gp_Pln& p) {
    BRepAdaptor_Surface s(f, false);
    if (s.GetType() != GeomAbs_Plane) return false;
    p = s.Plane();
    return true;
  };
  // Same plane as the import sew's merge would find: normals within about
  // 1.4e-5 rad, and each plane's origin within 1e-6 of the other.
  auto samePlane = [](const gp_Pln& a, const gp_Pln& b) {
    return std::abs(a.Axis().Direction().Dot(b.Axis().Direction())) >
               1.0 - 1e-10 &&
           a.Distance(b.Location()) < 1e-6 && b.Distance(a.Location()) < 1e-6;
  };
  TopTools_IndexedMapOfShape picked;
  for (const auto& f : faces) picked.Add(f);
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  const int n = picked.Extent();
  std::vector<int> parent(n + 1);
  for (int i = 0; i <= n; i++) parent[i] = i;
  std::function<int(int)> root = [&](int i) {
    return parent[i] == i ? i : parent[i] = root(parent[i]);
  };
  for (int e = 1; e <= edgeFaces.Extent(); e++) {
    int first = 0;
    for (const auto& f : edgeFaces(e)) {
      const int k = picked.FindIndex(f);
      if (!k) continue;
      if (first) parent[root(k)] = root(first);
      else first = k;
    }
  }
  std::map<int, std::vector<int>> groups;
  for (int i = 1; i <= n; i++) groups[root(i)].push_back(i);
  std::vector<bool> drop(n + 1, false);
  for (const auto& [r, members] : groups) {
    gp_Pln plane, p;
    if (!planeOf(TopoDS::Face(picked(members[0])), plane)) continue;
    bool flat = true;
    for (int k : members)
      if (!planeOf(TopoDS::Face(picked(k)), p) || !samePlane(plane, p)) {
        flat = false;
        break;
      }
    if (!flat) continue;
    bool besideKept = false;
    for (int k : members) {
      for (TopExp_Explorer ex(picked(k), TopAbs_EDGE); ex.More() && !besideKept;
           ex.Next()) {
        const int e = edgeFaces.FindIndex(ex.Current());
        if (!e) continue;
        for (const auto& g : edgeFaces(e))
          if (!picked.Contains(g) && planeOf(TopoDS::Face(g), p) &&
              samePlane(plane, p)) {
            besideKept = true;
            break;
          }
      }
      if (besideKept) break;
    }
    if (besideKept)
      for (int k : members) drop[k] = true;
  }
  std::vector<TopoDS_Face> out;
  for (int i = 1; i <= n; i++)
    if (!drop[i]) out.push_back(TopoDS::Face(picked(i)));
  return out;
}

// Delete faces and close the gap by extending the faces around them, as
// Fusion's Delete Face does on a solid: the result is a solid or the op fails.
Val DeleteFaces(Js& js) {
  int id = js.int32(js[0]);
  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec = ParseSubGeo(js, js[1]);
  if (spec.faces.empty()) return js.makeNumber(StoreShape(shape));
  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  if (faces.empty()) return js.makeNumber(0);
  faces = WithoutFlatGroups(shape, faces);
  if (faces.empty()) return js.makeNumber(StoreShape(shape));

  BRepAlgoAPI_Defeaturing defeature;
  defeature.SetShape(shape);
  for (const auto& f : faces) defeature.AddFaceToRemove(f);
  defeature.SetRunParallel(false);
  defeature.SetToFillHistory(false);
  defeature.Build(CancelRange());
  // A face whose neighbours can't be extended over it is a WARNING
  // (BOPAlgo_AlertUnableToRemoveTheFeature), and the algorithm keeps it and
  // reports success, so a warning has to refuse too.
  if (!defeature.IsDone() || defeature.HasErrors() || defeature.HasWarnings())
    throw std::runtime_error(
        "The faces around them can't be extended to close the gap");
  TopoDS_Shape out = defeature.Shape();
  if (out.IsNull() || !BRepCheck_Analyzer(out).IsValid())
    throw std::runtime_error(
        "Deleting them left a broken body");
  return js.makeNumber(StoreShape(out));
}

}  // namespace occ
