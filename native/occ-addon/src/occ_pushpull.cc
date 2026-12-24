// Push/pull and Offset Faces: a face swept off itself as a prism, or the
// faces offset together, and the cases where a ring cut or the faces
// thickened is the offset (where the prism is: occ_offset_prism.cc).  Split
// out of occ_modify.cc, which keeps the other ops that change an existing
// body.
#include "occ_core.h"
#include <GeomLib_IsPlanarSurface.hxx>
#include <TopTools_MapOfShape.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepOffset_Analyse.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <Geom_BSplineSurface.hxx>
#include <Geom_RectangularTrimmedSurface.hxx>
#include <memory>

namespace occ {

// BRepOffset rebuilds every face of the body, not only the moved ones, and
// where it meets two spline sides again it can leave a vertex a hair further
// from the new edge than the tolerance it gave it: a Fusion label cog came
// back with two vertices 0.84 and 0.11 um off, BRepCheck called the solid
// invalid, and the offset was refused although it matched Fusion's volume to
// 2e-7.  Widening tolerances to their gaps mends exactly that and nothing
// else -- a missing edge stays invalid -- but it would cover a gap of any
// width, and a lid's 0.28 mm gap was a real defect (PrismMatchesOffset), so a
// mend needing more than 10 um is refused.  Null when it can't be mended.
static TopoDS_Shape WithTolerancesMended(const TopoDS_Shape& shape) {
  // On a copy: the offset may share faces with the stored body it came from.
  TopoDS_Shape s = BRepBuilderAPI_Copy(shape).Shape();
  BRepLib::UpdateTolerances(s, true);
  if (!BRepCheck_Analyzer(s).IsValid()) return TopoDS_Shape();
  const double kMaxGap = 1.0e-3;  // scene units (cm): 10 um
  for (TopExp_Explorer ex(s, TopAbs_VERTEX); ex.More(); ex.Next())
    if (BRep_Tool::Tolerance(TopoDS::Vertex(ex.Current())) > kMaxGap)
      return TopoDS_Shape();
  for (TopExp_Explorer ex(s, TopAbs_EDGE); ex.More(); ex.Next())
    if (BRep_Tool::Tolerance(TopoDS::Edge(ex.Current())) > kMaxGap)
      return TopoDS_Shape();
  return s;
}

// Pushing in a cylinder face that goes all the way round -- a bore widened,
// a boss thinned -- is cutting a ring from the body: r to r + d for a bore,
// r - d to r for a boss, along the face's length.  BRepOffset can't offset
// such a face: a Ryobi bit adapter's bore, one face once the offset of its
// keyway had unified it, failed "could not be offset together".  The ring is
// the offset when every edge of the face is a circle beside a plane square to
// the axis, or a line along the axis beside a face leaning away from it (the
// keyway's walls) that reaches past the ring, so the ring meets only air
// there.  And what it took must be the face's own band, A d (1 + d/2r), plus
// at most a sliver along each line.  The body with the ring cut, or null.
static TopoDS_Shape RingMatchingOffset(const TopoDS_Shape& shape,
                                       const std::vector<TopoDS_Face>& faces,
                                       double distance) {
  if (distance >= 0 || faces.size() != 1) return TopoDS_Shape();
  const TopoDS_Face& face = faces[0];
  BRepAdaptor_Surface s(face, false);
  if (s.GetType() != GeomAbs_Cylinder) return TopoDS_Shape();
  double u0, u1, v0, v1;
  BRepTools::UVBounds(face, u0, u1, v0, v1);
  if (u1 - u0 < 2 * M_PI - 1e-9) return TopoDS_Shape();
  const gp_Ax1 axis = s.Cylinder().Axis();
  const gp_Vec along(axis.Direction());
  const double r = s.Cylinder().Radius(), d = -distance;
  auto radial = [&](const gp_Pnt& p) {
    const gp_Vec rel(axis.Location(), p);
    return rel - along * rel.Dot(along);
  };
  gp_Pnt p;
  gp_Vec du, dv;
  s.D1((u0 + u1) / 2, (v0 + v1) / 2, p, du, dv);
  gp_Vec out = du.Crossed(dv);
  if (face.Orientation() == TopAbs_REVERSED) out.Reverse();
  const bool bore = out.Dot(radial(p)) < 0;
  const double inner = bore ? r : r - d, outer = bore ? r + d : r;
  if (inner < 1e-9) return TopoDS_Shape();

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  std::unique_ptr<BRepOffset_Analyse> analyse;
  double lo = 1e100, hi = -1e100, lines = 0, slope = 0;
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
    const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
    if (BRep_Tool::IsClosed(edge, face)) continue;  // the seam
    BRepAdaptor_Curve c(edge);
    for (const double t : {c.FirstParameter(), c.LastParameter()}) {
      const double a = gp_Vec(axis.Location(), c.Value(t)).Dot(along);
      lo = std::min(lo, a);
      hi = std::max(hi, a);
    }
    const int k = edgeFaces.FindIndex(edge);
    if (k == 0) return TopoDS_Shape();
    for (const auto& g : edgeFaces(k)) {
      if (g.IsSame(face)) continue;
      BRepAdaptor_Surface gs(TopoDS::Face(g), false);
      if (c.GetType() == GeomAbs_Circle) {
        if (std::abs(c.Circle().Axis().Direction().Dot(axis.Direction())) <
                1 - 1e-12 ||
            gs.GetType() != GeomAbs_Plane ||
            std::abs(gs.Plane().Axis().Direction().Dot(axis.Direction())) <
                1 - 1e-12)
          return TopoDS_Shape();
      } else if (c.GetType() == GeomAbs_Line &&
                 std::abs(c.Line().Direction().Dot(axis.Direction())) >=
                     1 - 1e-12) {
        if (!analyse)
          analyse = std::make_unique<BRepOffset_Analyse>(shape, 1.0e-4);
        const auto& spans = analyse->Type(edge);
        if (spans.IsEmpty()) return TopoDS_Shape();
        for (const auto& span : spans)
          if (span.Type() != ChFiDS_Convex) return TopoDS_Shape();
        double cMax = 0;
        for (const double t : {0.0, 0.5, 1.0}) {
          gp_Dir fn, gn;
          if (!NormalAlongEdge(face, edge, t, fn) ||
              !NormalAlongEdge(TopoDS::Face(g), edge, t, gn))
            return TopoDS_Shape();
          const double cos = fn.Dot(gn);
          if (cos <= 1e-9 || cos > 0.9) return TopoDS_Shape();
          cMax = std::max(cMax, cos);
        }
        bool reaches = false;
        for (TopExp_Explorer vx(g, TopAbs_VERTEX); vx.More(); vx.Next()) {
          const double rv =
              radial(BRep_Tool::Pnt(TopoDS::Vertex(vx.Current()))).Magnitude();
          if (bore ? rv >= outer + d : rv <= inner - d) reaches = true;
        }
        if (!reaches) return TopoDS_Shape();
        lines += c.LastParameter() - c.FirstParameter();
        slope = std::max(slope, cMax / std::sqrt(1 - cMax * cMax));
      } else {
        return TopoDS_Shape();
      }
    }
  }
  if (hi - lo < 1e-9) return TopoDS_Shape();
  const gp_Ax2 base(axis.Location().Translated(along * lo), axis.Direction());
  const TopoDS_Shape ring =
      BRepAlgoAPI_Cut(BRepPrimAPI_MakeCylinder(base, outer, hi - lo).Shape(),
                      BRepPrimAPI_MakeCylinder(base, inner, hi - lo).Shape())
          .Shape();
  BRepAlgoAPI_Cut cut(shape, ring);
  cut.SetFuzzyValue(1.0e-5);
  cut.Build(CancelRange());
  if (!cut.IsDone()) return TopoDS_Shape();
  GProp_GProps before, after, area;
  BRepGProp::VolumeProperties(shape, before);
  BRepGProp::VolumeProperties(cut.Shape(), after);
  BRepGProp::SurfaceProperties(face, area);
  const double band = area.Mass() * d * (bore ? 1 + d / (2 * r) : 1 - d / (2 * r));
  const double taken = before.Mass() - after.Mass();
  if (taken < band * (1 - 1e-6) ||
      taken > band * (1 + 1e-6) + lines * d * d * (slope + 1))
    return TopoDS_Shape();
  return cut.Shape();
}

// Offsetting faces that aren't flat when every face beside them stands
// square to them and runs straight on along their normals -- a pocket's
// floor on a curved wall, its sides flat or ruled straight out from it (an
// exact emboss leaves such pockets, occ_wrap.cc): what the offset takes away
// or adds is each face thickened by the distance, walls ruled between its
// edges and their offsets (BRepOffset's simple offset).  BRepOffset_MakeOffset
// has to extend the ruled sides itself, and refused the Pac-Man tape
// dispenser's pockets ("could not be offset together", and a broken solid).
// The thickened faces, or none when the neighbours don't allow it.
static std::vector<TopoDS_Shape> FaceSweeps(
    const TopoDS_Shape& shape, const std::vector<TopoDS_Face>& faces,
    double distance) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  auto moving = [&](const TopoDS_Shape& f) {
    for (const auto& m : faces)
      if (m.IsSame(f)) return true;
    return false;
  };
  // A neighbour runs on along the normal `n` at fraction t of the edge: a
  // plane does whenever it is square, a cylinder or extrusion along n, and
  // a ruled B-spline when its rulings go along n there.
  auto runsOn = [&](const TopoDS_Face& g, const TopoDS_Edge& e, double t,
                    const gp_Dir& n) {
    BRepAdaptor_Surface gs(g, false);
    if (gs.GetType() == GeomAbs_Plane) return true;
    if (gs.GetType() == GeomAbs_Cylinder)
      return gs.Cylinder().Axis().Direction().IsParallel(n, 1e-7);
    if (gs.GetType() == GeomAbs_SurfaceOfExtrusion)
      return gs.Direction().IsParallel(n, 1e-7);
    if (gs.GetType() != GeomAbs_BSplineSurface) return false;
    Handle(Geom_Surface) surf = BRep_Tool::Surface(g);
    Handle(Geom_RectangularTrimmedSurface) trimmed =
        Handle(Geom_RectangularTrimmedSurface)::DownCast(surf);
    if (!trimmed.IsNull()) surf = trimmed->BasisSurface();
    Handle(Geom_BSplineSurface) bs = Handle(Geom_BSplineSurface)::DownCast(surf);
    if (bs.IsNull()) return false;
    double f, l;
    Handle(Geom2d_Curve) pc = BRep_Tool::CurveOnSurface(e, g, f, l);
    if (pc.IsNull()) return false;
    const gp_Pnt2d uv = pc->Value(f + (l - f) * t);
    gp_Pnt p;
    gp_Vec du, dv;
    gs.D1(uv.X(), uv.Y(), p, du, dv);
    for (const auto& [degree, d] :
         {std::pair{bs->UDegree(), du}, std::pair{bs->VDegree(), dv}}) {
      if (degree != 1 || d.Magnitude() < 1e-12) continue;
      if (d.Crossed(gp_Vec(n)).Magnitude() <= 1e-6 * d.Magnitude())
        return true;
    }
    return false;
  };
  std::vector<TopoDS_Shape> out;
  for (const auto& face : faces) {
    for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
      const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
      if (BRep_Tool::Degenerated(edge)) continue;
      const int k = edgeFaces.FindIndex(edge);
      if (k == 0) return {};
      for (const auto& g : edgeFaces(k)) {
        if (g.IsSame(face)) continue;
        if (moving(g)) return {};
        for (const double t : {0.0, 0.25, 0.5, 0.75, 1.0}) {
          gp_Dir nf, ng;
          if (!NormalAlongEdge(face, edge, t, nf) ||
              !NormalAlongEdge(TopoDS::Face(g), edge, t, ng) ||
              std::abs(nf.Dot(ng)) > 1e-7 ||
              !runsOn(TopoDS::Face(g), edge, t, nf))
            return {};
        }
      }
    }
    // Which way the simple offset thickens is the face's own normal; the
    // sweep must hold the point the distance takes the face's middle to.
    double u0, u1, v0, v1;
    BRepTools::UVBounds(face, u0, u1, v0, v1);
    BRepAdaptor_Surface fs(face, false);
    gp_Pnt mid;
    gp_Vec du, dv;
    fs.D1((u0 + u1) / 2, (v0 + v1) / 2, mid, du, dv);
    gp_Vec n = du.Crossed(dv);
    if (n.Magnitude() < 1e-12) return {};
    if (face.Orientation() == TopAbs_REVERSED) n.Reverse();
    const gp_Pnt probe = mid.Translated(n.Normalized() * (distance / 2));
    TopoDS_Shape sweep;
    for (const double d : {distance, -distance}) {
      BRepOffsetAPI_MakeThickSolid mk;
      mk.MakeThickSolidBySimple(face, d);
      if (!mk.IsDone()) continue;
      // The simple offset can hand its solid back inside out.
      TopoDS_Shape made = mk.Shape();
      GProp_GProps g;
      BRepGProp::VolumeProperties(made, g, 1e-7);
      if (g.Mass() < 0) made.Reverse();
      BRepClass3d_SolidClassifier inside(made, probe, 1e-7);
      if (inside.State() == TopAbs_IN) {
        sweep = made;
        break;
      }
    }
    if (sweep.IsNull()) return {};
    out.push_back(sweep);
  }
  return out;
}

// One solid's faces offset together by BRepOffset; throws with the reason.
static TopoDS_Shape OffsetSolid(const TopoDS_Shape& shape,
                                const std::vector<TopoDS_Face>& faces,
                                double distance) {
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
  if (!BRepCheck_Analyzer(moved).IsValid()) {
    moved = WithTolerancesMended(moved);
    if (moved.IsNull())
      throw std::runtime_error("the offset came out as a broken solid");
  }
  return moved;
}

// The id of an offset's result, refusing one that isn't a body any more.  A
// face pushed out through the far side leaves an empty shape, and BRepOffset
// turned a speaker's back of 1,437 faces into two faces, inside out (320 cm3
// into -0.05) and called it done: both passed as the moved body.
static int StoreMoved(const TopoDS_Shape& before, const TopoDS_Shape& after) {
  GProp_GProps was, is;
  BRepGProp::VolumeProperties(before, was);
  if (!after.IsNull()) BRepGProp::VolumeProperties(after, is);
  if (was.Mass() * is.Mass() <= 0)
    throw std::runtime_error(
        "Push/pull failed — try a smaller distance (nothing of the body would "
        "be left)");
  return StoreShape(after);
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
  std::vector<EdgeColumn> columns;
  bool oneWay =
      !asOffset || PrismMatchesOffset(shape, faces, distance, &columns);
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
  const TopoDS_Shape ringCut =
      oneWay ? TopoDS_Shape() : RingMatchingOffset(shape, faces, distance);
  auto offsetTogether = [&]() -> Val {
    TopoDS_Shape moved;
    try {
      // A body of several solids -- the lumps a cut left, which Fusion names
      // apart -- can't be offset as one: BRepOffset refuses shells that
      // aren't connected (BRepOffset_NotConnectedShell).  Each solid holding
      // a picked face is offset on its own and the others are kept as they
      // are, as MakeShell hollows each solid.
      std::vector<TopoDS_Shape> solids;
      for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next())
        solids.push_back(ex.Current());
      if (solids.size() < 2) {
        moved = OffsetSolid(shape, faces, distance);
      } else {
        BRep_Builder bb;
        TopoDS_Compound out;
        bb.MakeCompound(out);
        for (const auto& solid : solids) {
          TopTools_IndexedMapOfShape own;
          TopExp::MapShapes(solid, TopAbs_FACE, own);
          std::vector<TopoDS_Face> mine;
          for (const auto& face : faces)
            if (own.Contains(face)) mine.push_back(face);
          bb.Add(out,
                 mine.empty() ? solid : OffsetSolid(solid, mine, distance));
        }
        moved = out;
      }
    } catch (const std::exception& e) {
      throw std::runtime_error(
          std::string("Push/pull failed — try a smaller distance (") +
          e.what() + ")");
    }
    return js.makeNumber(StoreMoved(shape, moved));
  };
  const std::vector<TopoDS_Shape> sweeps =
      !oneWay && ringCut.IsNull() && asOffset
          ? FaceSweeps(shape, faces, distance)
          : std::vector<TopoDS_Shape>();
  if (!oneWay && ringCut.IsNull() && sweeps.empty()) return offsetTogether();

  const bool pull = distance > 0;
  const Standard_Real kFuzzy = 1.0e-5;
  TopoDS_Shape result = ringCut.IsNull() ? shape : ringCut;
  const std::vector<TopoDS_Face> swept = ringCut.IsNull() && sweeps.empty()
                                            ? faces
                                            : std::vector<TopoDS_Face>();
  if (!sweeps.empty()) {
    // All in one boolean, and only when it moved exactly the sweeps'
    // material: a sweep reaching past the body (a neighbour this didn't
    // see) would leave a lip, so that offset goes to BRepOffset after all.
    TopTools_ListOfShape args, tools;
    args.Append(result);
    double sweptVolume = 0;
    for (const auto& sw : sweeps) {
      tools.Append(sw);
      GProp_GProps g;
      BRepGProp::VolumeProperties(sw, g, 1e-7);
      sweptVolume += std::abs(g.Mass());
    }
    std::unique_ptr<BRepAlgoAPI_BooleanOperation> op;
    if (pull)
      op = std::make_unique<BRepAlgoAPI_Fuse>();
    else
      op = std::make_unique<BRepAlgoAPI_Cut>();
    op->SetArguments(args);
    op->SetTools(tools);
    op->SetFuzzyValue(kFuzzy);
    op->Build(CancelRange());
    GProp_GProps before, after;
    BRepGProp::VolumeProperties(result, before, 1e-7);
    if (op->IsDone()) BRepGProp::VolumeProperties(op->Shape(), after, 1e-7);
    // Each volume is integrated to 1e-7 of itself, the body's too.
    const double moved = after.Mass() - before.Mass();
    if (!op->IsDone() ||
        std::abs(std::abs(moved) - sweptVolume) >
            1e-3 * sweptVolume + 1e-6 * std::abs(before.Mass()) ||
        (moved > 0) != pull)
      return offsetTogether();
    result = op->Shape();
  }
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  if (asOffset)
    TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  try {
    for (const auto& face : swept) {
      FaceNormal n = ComputeFaceNormal(face);
      if (!n.valid) continue;
      // Signed sweep: outward (pull) or inward (push) by |distance|.  The
      // prism is built from the ORIGINAL face geometry; since distinct faces
      // don't overlap, fusing / cutting them onto the running result in any
      // order yields the same solid.
      gp_Vec vec(n.x * distance, n.y * distance, n.z * distance);
      if (vec.Magnitude() < 1e-12) continue;
      TopoDS_Shape prism;
      if (asOffset) {
        prism = OffsetColumn(face, vec, gp_Dir(n.x, n.y, n.z), edgeFaces);
      } else {
        BRepPrimAPI_MakePrism prismMk(face, vec, Standard_False, Standard_True);
        prismMk.Build(CancelRange());
        if (!prismMk.IsDone()) continue;
        prism = prismMk.Shape();
      }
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
    if (!columns.empty()) {
      TopTools_ListOfShape args, tools;
      args.Append(result);
      for (const auto& col : columns) {
        const TopoDS_Shape strip =
            BRepPrimAPI_MakePrism(col.edge, col.a, Standard_True).Shape();
        tools.Append(BRepPrimAPI_MakePrism(strip, col.b, Standard_True).Shape());
      }
      std::unique_ptr<BRepAlgoAPI_BooleanOperation> op;
      if (pull)
        op = std::make_unique<BRepAlgoAPI_Fuse>();
      else
        op = std::make_unique<BRepAlgoAPI_Cut>();
      op->SetArguments(args);
      op->SetTools(tools);
      op->SetFuzzyValue(kFuzzy);
      op->Build(CancelRange());
      if (!op->IsDone())
        throw std::runtime_error("the corners beside the faces would not move");
      result = op->Shape();
    }
  } catch (const std::exception& e) {
    throw std::runtime_error(
      std::string("Push/pull failed — try a smaller distance or a different "
                  "face (") + e.what() + ")");
  }

  // Weld coplanar seams the fuse/cut left behind.  Fall back to the raw
  // boolean result if unification rejects it (matches the union path).
  if (!asOffset) {
    try {
      ShapeUpgrade_UnifySameDomain unifier(
        result, Standard_True, Standard_True, Standard_True);
      unifier.Build();
      result = unifier.Shape();
    } catch (const std::exception&) {
      // keep the un-unified result
    }
    return js.makeNumber(StoreMoved(shape, result));
  }
  // An offset's prisms split the walls of revolution beside them -- a bore
  // in three, where a chamfer round it was filled, swept and cut again.
  // Merged back, a mirrored bore came back invalid, and one whose pieces'
  // seams fell apart became a face going 2 rad past a full turn, which
  // BRepCheck passes and the mesher draws 0.004 cm3 out; so those edges are
  // kept if merging fails.  Each try unifies a COPY: the unifier rewrites
  // the shapes it is given, and the chess board base fell back to a raw
  // result it had already broken, invalid and meshing 0.02 cm3 too big.
  // (UnifyWithinATurn re-unifies the body its first pass rewrote, and on
  // that wide bore handed back a broken solid, so it isn't used here.)
  try {
    ShapeUpgrade_UnifySameDomain unifier(BRepBuilderAPI_Copy(result).Shape(),
                                         Standard_True, Standard_True,
                                         Standard_True);
    unifier.Build();
    bool withinATurn = true;
    for (TopExp_Explorer ex(unifier.Shape(), TopAbs_FACE); ex.More(); ex.Next())
      if (WiderThanATurn(TopoDS::Face(ex.Current()))) withinATurn = false;
    if (withinATurn && BRepCheck_Analyzer(unifier.Shape()).IsValid())
      return js.makeNumber(StoreMoved(shape, unifier.Shape()));
  } catch (const std::exception&) {
    // try again keeping the round seams
  }
  try {
    const TopoDS_Shape copy = BRepBuilderAPI_Copy(result).Shape();
    ShapeUpgrade_UnifySameDomain unifier(copy, Standard_True, Standard_True,
                                         Standard_True);
    TopTools_IndexedDataMapOfShapeListOfShape ef;
    TopExp::MapShapesAndAncestors(copy, TopAbs_EDGE, TopAbs_FACE, ef);
    TopTools_MapOfShape keep;
    for (int i = 1; i <= ef.Extent(); i++) {
      TopTools_MapOfShape cones, cylinders;
      for (const auto& f : ef(i)) {
        const GeomAbs_SurfaceType t =
            BRepAdaptor_Surface(TopoDS::Face(f), false).GetType();
        if (t == GeomAbs_Cone) cones.Add(f);
        if (t == GeomAbs_Cylinder) cylinders.Add(f);
      }
      if (cones.Extent() == 2 || cylinders.Extent() == 2)
        keep.Add(ef.FindKey(i));
    }
    unifier.KeepShapes(keep);
    unifier.Build();
    if (BRepCheck_Analyzer(unifier.Shape()).IsValid())
      return js.makeNumber(StoreMoved(shape, unifier.Shape()));
  } catch (const std::exception&) {
    // keep the un-unified result
  }
  return js.makeNumber(StoreMoved(shape, result));
}

}  // namespace occ
