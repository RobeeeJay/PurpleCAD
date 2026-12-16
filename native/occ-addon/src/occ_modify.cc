#include "occ_core.h"
#include <GeomLib_IsPlanarSurface.hxx>

#include <TopoDS_Iterator.hxx>

namespace occ {

// ════════════════════════════════════════════════════════════════════════
// Exported functions — boolean operations
// ════════════════════════════════════════════════════════════════════════

// Does a face's parameter range go further than one period of its surface?
static bool WiderThanATurn(const TopoDS_Face& face) {
  BRepAdaptor_Surface s(face, false);
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  return (s.IsUPeriodic() && u1 - u0 > s.UPeriod() + 1e-6) ||
         (s.IsVPeriodic() && v1 - v0 > s.VPeriod() + 1e-6);
}

// UnifySameDomain, except where unifying merged faces of one periodic surface
// into a face that goes more than a full turn round it.  The Fusion medal's
// ring wall and its backing disc became one cylinder face from 0 to 7.67 rad
// -- the disc's wall, open at the hook, glued to the ring's full turn across
// the period -- and MakeFillet's walk along its rim failed at any radius
// (StripeStatus WalkingFailure).  BRepCheck calls the face valid; nothing but
// a fillet minds.  Those faces are unified again with the edges between them
// kept, so they stay apart, each within a turn.
Unified UnifyWithinATurn(const TopoDS_Shape& body) {
  ShapeUpgrade_UnifySameDomain unifier(body, Standard_True, Standard_True,
                                       Standard_True);
  unifier.Build();
  TopTools_IndexedMapOfShape wide;
  for (TopExp_Explorer ex(unifier.Shape(), TopAbs_FACE); ex.More(); ex.Next())
    if (WiderThanATurn(TopoDS::Face(ex.Current()))) wide.Add(ex.Current());
  if (wide.IsEmpty()) return {unifier.Shape(), unifier.History()};

  // Which wide face each face of the body went into, if any.
  const Handle(BRepTools_History) history = unifier.History();
  auto wideImage = [&](const TopoDS_Shape& f) -> int {
    if (wide.Contains(f)) return wide.FindIndex(f);
    for (const TopoDS_Shape& m : history->Modified(f))
      if (wide.Contains(m)) return wide.FindIndex(m);
    return 0;
  };
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  ShapeUpgrade_UnifySameDomain again(body, Standard_True, Standard_True,
                                     Standard_True);
  for (int i = 1; i <= edgeFaces.Extent(); ++i) {
    const TopTools_ListOfShape& faces = edgeFaces(i);
    if (faces.Extent() != 2 || faces.First().IsSame(faces.Last())) continue;
    const int a = wideImage(faces.First());
    if (a && a == wideImage(faces.Last())) again.KeepShape(edgeFaces.FindKey(i));
  }
  again.Build();
  return {again.Shape(), again.History()};
}

// booleanOp(shapeIds: number[], operation: "union"|"difference"|"intersection")
// → newShapeId
Val BooleanOp(Js& js) {
  Val ids = js[0];
  std::string op  = js.string(js[1]);
  if (js.length(ids) < 2)
    throw std::runtime_error("booleanOp requires at least 2 shape ids");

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

  TopoDS_Shape result = FetchShape(js.int32(js.at(ids, 0)));
  for (uint32_t i = 1; i < js.length(ids); i++) {
    TopoDS_Shape tool = FetchShape(js.int32(js.at(ids, i)));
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

  // After fusing, the seams where the parts met are left as pairs of coplanar
  // faces split by sliver edges — exactly what a later chamfer/fillet chokes
  // on ("geometry rejected the operation").  Unify the same-domain faces/edges
  // so the body has clean single faces.  Only for union (the case that creates
  // those internal seams); fall back to the raw result if unification rejects.
  // A build that was cancelled (or failed) leaves an empty shape.  Returning
  // its id as a result let a caller go on to mesh it, which faulted and took
  // the app down; 0 is the "no result" every caller already handles.
  if (result.IsNull()) return js.makeNumber(0);
  if (op == "union") {
    try {
      result = UnifyWithinATurn(result).shape;
    } catch (const std::exception&) {
      // keep the un-unified fuse result
    }
  }
  return js.makeNumber(StoreShape(result));
}

// Whether offsetting `faces` is the same solid as sweeping each into a prism:
// every face flat, and every face beside one that isn't itself moving a plane
// square to it or a cylinder along its normal, so the side the offset would
// extend or trim runs straight along the prism's wall.  Two moving faces that
// meet need the offset to close the corner between them.  The prism is the
// sturdier of the two: four pocket ceilings pulled down flush with a base's
// bottom came back from BRepOffset as an invalid solid, and as prisms they
// are filled and unified into one bottom face, as Fusion shows it.
static bool PrismMatchesOffset(const TopoDS_Shape& shape,
                               const std::vector<TopoDS_Face>& faces) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto moving = [&](const TopoDS_Shape& f) {
    for (const auto& m : faces)
      if (m.IsSame(f)) return true;
    return false;
  };
  for (const auto& face : faces) {
    BRepAdaptor_Surface s(face, false);
    if (s.GetType() != GeomAbs_Plane) return false;
    const gp_Dir n = s.Plane().Axis().Direction();
    for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
      const int k = edgeFaces.FindIndex(ex.Current());
      if (k == 0) return false;
      for (const auto& g : edgeFaces(k)) {
        if (g.IsSame(face)) continue;
        if (moving(g)) return false;
        BRepAdaptor_Surface gs(TopoDS::Face(g), false);
        if (gs.GetType() == GeomAbs_Plane) {
          if (std::abs(gs.Plane().Axis().Direction().Dot(n)) > 1e-9)
            return false;
        } else if (gs.GetType() == GeomAbs_Cylinder) {
          if (std::abs(gs.Cylinder().Axis().Direction().Dot(n)) < 1 - 1e-12)
            return false;
        } else {
          return false;
        }
      }
    }
  }
  return true;
}

// pushPullFaces(id, subGeo, distance[, offset]) → newShapeId
// Moves each selected planar face along its OUTWARD normal by `distance`
// (signed: +pull grows the solid, -push shrinks it).  Each face is swept into
// a feature prism that is fused (pull) or cut (push) from the solid; a final
// ShapeUpgrade_UnifySameDomain welds the resulting coplanar side-wall seams so
// the body stays a clean single solid — the same fuzzy-fuse + unify recipe the
// union path uses to keep abutting geometry valid.
//
// subGeo: { faces?: [{nx,ny,nz,cx?,cy?,cz?}] }.  Edges are ignored — push/pull
// operates on faces only.  `offset` (4th argument) offsets the faces however
// they lie, as Offset Faces does: the faces around them are extended or
// trimmed to meet them, where a prism would stand square off the face.
Val PushPullFaces(Js& js) {
  int id          = js.int32(js[0]);
  Val sg = js[1];
  double distance = js.num(js[2], 0.0);
  const bool asOffset =
      js.argc() > 3 && js.isBoolean(js[3]) && js.boolean(js[3]);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec  = ParseSubGeo(js, sg);
  // No faces, or a zero move — nothing to do; hand back the input unchanged.
  if (spec.faces.empty() || std::abs(distance) < 1e-9)
    return js.makeNumber(StoreShape(shape));

  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  // 0 = sentinel "no faces matched" — the JS bridge turns this into a
  // descriptive error (same convention as chamfer/fillet).
  if (faces.empty()) return js.makeNumber(0);

  // Faces that don't all face one way -- a bore's wall, a curved region taken
  // whole by curve detection -- can't each be swept along their own normal:
  // pushed, neighbouring prisms diverge and leave wedges of uncut material
  // between them; pulled, they overlap at every seam.  Offset them together
  // instead, so neighbouring faces are extended or trimmed to meet
  // (GeomAbs_Intersection), as a single face's prism does for its sides.
  bool oneWay = !asOffset || PrismMatchesOffset(shape, faces);
  if (oneWay && !asOffset) {
    FaceNormal n0 = ComputeFaceNormal(faces[0]);
    // A stretched body's flat faces are planar B-splines (a per-axis scale is
    // a general transform), and sent to the offset they failed wherever a
    // neighbour was a stretched curve, as a bore's wall is.
    for (const auto& face : faces) {
      BRepAdaptor_Surface s(face, false);
      FaceNormal n = ComputeFaceNormal(face);
      if ((s.GetType() != GeomAbs_Plane &&
           !GeomLib_IsPlanarSurface(BRep_Tool::Surface(face)).IsPlanar()) ||
          !n.valid || !n0.valid ||
          std::abs(n.x - n0.x) + std::abs(n.y - n0.y) + std::abs(n.z - n0.z) >
              1e-6) {
        oneWay = false;
        break;
      }
    }
  }
  if (!oneWay) {
    try {
      BRepOffset_MakeOffset offset;
      offset.Initialize(shape, 0.0, 1.0e-5, BRepOffset_Skin, false, false,
                        GeomAbs_Intersection);
      for (const auto& face : faces) offset.SetOffsetOnFace(face, distance);
      offset.MakeOffsetShape(CancelRange());
      if (!offset.IsDone() || offset.Shape().IsNull())
        throw std::runtime_error("the faces could not be offset together");
      TopoDS_Shape moved = offset.Shape();
      // Skin offset of a solid hands back a solid inside a compound, or a
      // shell; push/pull returns a solid like the prism path.
      TopoDS_Shape solid;
      for (TopExp_Explorer ex(moved, TopAbs_SOLID); ex.More(); ex.Next()) {
        solid = ex.Current();
        break;
      }
      // A body with a hole through it comes back as a closed SHELL and no
      // solid.  Stored as it was, it drew and measured like a solid, and every
      // boolean after it refused it (BOPAlgo_AlertBOPNotAllowed: a shell can't
      // be fused with a solid), so the step after it failed instead.
      if (solid.IsNull()) {
        for (TopExp_Explorer ex(moved, TopAbs_SHELL); ex.More(); ex.Next()) {
          if (!BRep_Tool::IsClosed(ex.Current())) continue;
          BRepBuilderAPI_MakeSolid mk(TopoDS::Shell(ex.Current()));
          if (!mk.IsDone()) continue;
          TopoDS_Solid made = mk.Solid();
          BRepLib::OrientClosedSolid(made);
          solid = made;
          break;
        }
      }
      if (solid.IsNull())
        throw std::runtime_error("the offset didn't close into a solid");
      moved = solid;
      // An invalid result looks fine drawn and breaks every boolean after
      // it, which then reads as that later step failing.
      if (!BRepCheck_Analyzer(moved).IsValid())
        throw std::runtime_error("the offset came out as a broken solid");
      return js.makeNumber(StoreShape(moved));
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Push/pull failed — try a smaller distance (") +
          e.what() + ")");
    }
  }

  const bool pull = distance > 0;
  const Standard_Real kFuzzy = 1.0e-5;
  TopoDS_Shape result = shape;
  try {
    for (const auto& face : faces) {
      FaceNormal n = ComputeFaceNormal(face);
      if (!n.valid) continue;
      // Signed sweep: outward (pull) or inward (push) by |distance|.  The
      // prism is built from the ORIGINAL face geometry; since distinct faces
      // don't overlap, fusing / cutting them onto the running result in any
      // order yields the same solid.
      gp_Vec vec(n.x * distance, n.y * distance, n.z * distance);
      if (vec.Magnitude() < 1e-12) continue;
      BRepPrimAPI_MakePrism prismMk(face, vec, Standard_False, Standard_True);
      prismMk.Build(CancelRange());
      if (!prismMk.IsDone()) continue;
      TopoDS_Shape prism = prismMk.Shape();
      if (pull) {
        BRepAlgoAPI_Fuse fuse(result, prism);
        fuse.SetFuzzyValue(kFuzzy);
        fuse.Build(CancelRange());
        if (!fuse.IsDone()) throw std::runtime_error("fuse rejected the prism");
        result = fuse.Shape();
      } else {
        BRepAlgoAPI_Cut cut(result, prism);
        cut.SetFuzzyValue(kFuzzy);
        cut.Build(CancelRange());
        if (!cut.IsDone()) throw std::runtime_error("cut rejected the prism");
        result = cut.Shape();
      }
    }
  } catch (const std::exception& e) {
    throw std::runtime_error(
      std::string("Push/pull failed — try a smaller distance or a different "
                  "face (") + e.what() + ")");
  }

  // Weld coplanar seams the fuse/cut left behind.  Fall back to the raw
  // boolean result if unification rejects it (matches the union path).
  try {
    ShapeUpgrade_UnifySameDomain unifier(
      result, Standard_True, Standard_True, Standard_True);
    unifier.Build();
    result = unifier.Shape();
  } catch (const std::exception&) {
    // keep the un-unified result
  }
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
      if (draft.AddDone()) any = true;
      else draft.Remove(face);  // skip a face the draft can't take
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

}  // namespace occ
