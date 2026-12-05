// The full-round fillet: a wall's top replaced by a half-round.  Split out of
// occ_bevel.cc, whose bevel check it shares.
#include "occ_core.h"
#include <ShapeAnalysis_FreeBounds.hxx>
#include <TopTools_HSequenceOfShape.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <BRepOffsetAPI_MakeOffset.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepGProp_Face.hxx>
#include <GeomAPI_Interpolate.hxx>
#include <TColgp_HArray1OfPnt.hxx>
#include <BRepLProp_CLProps.hxx>

namespace occ {

// Cut `box` away and fuse `cap` back on, as a full round is always built
// (see FullRoundFaces for why it is never one cut).
static TopoDS_Shape RoundCutAndFuse(const TopoDS_Shape& shape,
                                    const TopoDS_Shape& box,
                                    const TopoDS_Shape& cap) {
  auto boolean = [&](BRepAlgoAPI_BooleanOperation& op, const TopoDS_Shape& a,
                     const TopoDS_Shape& b) {
    TopTools_ListOfShape args, tools;
    args.Append(a);
    tools.Append(b);
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(1.0e-5);
    // In parallel: a lofted round's cap meets hundreds of ruled faces, and
    // the coaster holder's fuse took 30.2 s on one thread and 5.7 s on this
    // machine's 18, with the same body to the last digit.  Safe with the
    // signal handling the op table relies on (see "OCC kernel faults" in
    // CLAUDE.md): each of OCC's parallel boolean work items wraps its own
    // work in OCC_CATCH_SIGNALS, on whichever thread runs it
    // (BOPAlgo_PaveFiller_*.cxx), and checks the cancel range.
    op.SetRunParallel(Standard_True);
    op.Build(CancelRange());
    if (!op.IsDone() || op.Shape().IsNull())
      throw std::runtime_error("Full round failed: the cut was refused.");
    return op.Shape();
  };
  BRepAlgoAPI_Cut cut;
  BRepAlgoAPI_Fuse fuse;
  TopoDS_Shape result = boolean(fuse, boolean(cut, shape, box), cap);
  try {
    ShapeUpgrade_UnifySameDomain u(result, Standard_True, Standard_True,
                                   Standard_True);
    u.Build();
    result = u.Shape();
  } catch (const Standard_Failure&) {
  }
  try {
    return RequireValidBevel(result, "fillet", shape, true);
  } catch (const InvalidBevel&) {
    throw std::runtime_error(
        "Full round failed: the rounded body came out broken.");
  }
}

// One place along a full round's strip: the round's axis point `c`, the face
// normal `up` and the direction `across` from rail A to rail B, all measured
// there, and how far each side wall runs down from the strip (at most r).
struct RoundStation {
  gp_Pnt c;
  gp_Dir up, across;
  double wallA, wallB;
  bool axisInside;  // the round's axis runs through material
  bool square;      // each side wall at least r tall runs along `up`
};

// Stations along rail A, in wire order, at most `spacing` apart and closer on
// a tight curve: ruled between sections, a loft cuts each curve's corners,
// and on a ring 8 r across that was 0.7% of the volume at a spacing of r.  A
// sixteenth of the tightest radius, down to r / 4.  A side wall's height is
// probed just outside it: the wall has ended where the probe goes into the
// body (into a floor, say).  `walls` holds the faces beside the strip.
static std::vector<RoundStation> RoundStations(const TopoDS_Shape& shape,
                                               const TopoDS_Shape& strip,
                                               const TopoDS_Shape& walls,
                                               const TopoDS_Wire& railA,
                                               const TopoDS_Wire& railB,
                                               double r, double spacing) {
  std::vector<gp_Pnt> along;
  for (BRepTools_WireExplorer we(railA); we.More(); we.Next()) {
    BRepAdaptor_Curve c(we.Current());
    GProp_GProps g;
    BRepGProp::LinearProperties(we.Current(), g);
    double step = spacing;
    if (c.GetType() != GeomAbs_Line) {
      double kMax = 0;
      for (int k = 0; k <= 16; ++k) {
        BRepLProp_CLProps props(c, c.FirstParameter() +
                                       k / 16.0 * (c.LastParameter() -
                                                   c.FirstParameter()),
                                2, 1e-9);
        if (props.IsTangentDefined())
          kMax = std::max(kMax, props.Curvature());
      }
      if (kMax > 0)
        step = std::max(std::min(step, 1.0 / kMax / 16), r / 4);
    }
    const int n = std::max(2, (int)std::ceil(g.Mass() / step));
    const bool rev = we.Current().Orientation() == TopAbs_REVERSED;
    const double a = c.FirstParameter(), b = c.LastParameter();
    for (int k = 0; k < n; ++k) {
      const double t = (double)k / n;
      along.push_back(c.Value(rev ? b - t * (b - a) : a + t * (b - a)));
    }
  }
  BRepClass3d_SolidClassifier inside(shape);
  auto isIn = [&](const gp_Pnt& p) {
    inside.Perform(p, 1e-7);
    return inside.State() == TopAbs_IN;
  };
  auto wallHeight = [&](const gp_Pnt& p, const gp_Vec& down,
                        const gp_Vec& out) {
    auto at = [&](double t) {
      return p.Translated(down * t + out * (0.05 * r));
    };
    if (!isIn(at(r))) return r;
    double lo = 0, hi = r;
    for (int k = 0; k < 14; ++k) {
      const double mid = (lo + hi) / 2;
      (isIn(at(mid)) ? hi : lo) = mid;
    }
    return lo;
  };
  std::vector<RoundStation> out;
  for (const gp_Pnt& p : along) {
    if (CancelRequested()) throw std::runtime_error("cancelled");
    BRepExtrema_DistShapeShape toB(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   railB);
    if (!toB.IsDone() || toB.NbSolution() < 1) continue;
    const gp_Pnt q = toB.PointOnShape2(1);
    const gp_Pnt m((p.XYZ() + q.XYZ()) / 2);
    BRepExtrema_DistShapeShape toF(BRepBuilderAPI_MakeVertex(m).Vertex(),
                                   strip);
    if (!toF.IsDone() || toF.NbSolution() < 1 ||
        toF.SupportTypeShape2(1) != BRepExtrema_IsInFace)
      continue;
    double u, v;
    toF.ParOnFaceS2(1, u, v);
    gp_Pnt sp;
    gp_Vec nv;
    BRepGProp_Face(TopoDS::Face(toF.SupportOnShape2(1))).Normal(u, v, sp, nv);
    if (nv.Magnitude() < 1e-12) continue;
    const gp_Dir up(nv);
    gp_Vec across(p, q);
    across -= gp_Vec(up) * across.Dot(gp_Vec(up));
    if (across.Magnitude() < 1e-9) continue;
    const gp_Dir B(across);
    const gp_Pnt c = toF.PointOnShape2(1).Translated(-gp_Vec(up) * r);
    const double la = wallHeight(p, -gp_Vec(up), -gp_Vec(B));
    const double lb = wallHeight(q, -gp_Vec(up), gp_Vec(B));
    // The wall half way down the round: its normal must be square to `up`.
    // (Not where the wall is shorter than r -- there the nearest face can be
    // the floor it runs into.)
    auto squareAt = [&](const gp_Pnt& rail, double l, const gp_Vec& out) {
      if (l < r) return true;
      const gp_Pnt probe =
          rail.Translated(-gp_Vec(up) * (r / 2) + out * (0.05 * r));
      BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(probe).Vertex(),
                                   walls);
      if (!d.IsDone() || d.NbSolution() < 1 ||
          d.SupportTypeShape2(1) != BRepExtrema_IsInFace)
        return true;
      double wu, wv;
      d.ParOnFaceS2(1, wu, wv);
      gp_Pnt wp;
      gp_Vec wn;
      BRepGProp_Face(TopoDS::Face(d.SupportOnShape2(1))).Normal(wu, wv, wp, wn);
      return wn.Magnitude() < 1e-12 ||
             std::abs(wn.Normalized().Dot(gp_Vec(up))) < 0.02;
    };
    out.push_back({c, up, B, la, lb, isIn(c),
                   squareAt(p, la, -gp_Vec(B)) && squareAt(q, lb, gp_Vec(B))});
  }
  return out;
}

// The full round lofted through sections at stations along the strip, for a
// strip that isn't flat (it climbs and dips, like the coaster holder's wall
// top running down into a slot) or whose side walls run down into a floor.
// Each section lies in the plane square to the strip at its station, built
// from directions measured there, so nothing can twist: a sweep along the
// coaster's strip twisted (an invalid cutter 58% too big) and the
// auxiliary-spine sweep failed ("No geometry").
//
// Where a side wall is at least r tall, that side is the rolling ball's
// quarter circle, as Fusion builds it.  Where it is shorter, a ball can't
// touch it, and the side becomes a quarter ellipse from the crest down to
// where the wall ends -- which turns back into the circle exactly where the
// wall reaches r.  Fusion's own blend there is different (it runs level
// from the crest and meets the floor at a slope), so that part is ours.
//
// Ruled between sections.  A smooth loft wiggled between closely spaced
// sections until it intersected itself, and failed outright at wider
// spacing; ruled, the result converges as the spacing shrinks: the coaster
// holder, sectioned evenly every 2 r, r and r / 2, comes out 7.1 mm3 under,
// 0.05 under and 0.33 over Fusion's 41205.4 mm3 (read with the adaptive
// volume integration -- the default one misreads these ruled faces, and an
// earlier version of this comment quoted it).  RoundStations sets the
// spacing.
//
// A cut and a fuse, never one cut with the round bitten out (tangent to the
// walls; OCC left a concave wall uncut).  The box rises 45 degrees beyond
// each wall, so it never lies on a floor, and the cap's V-shaped bottom dips
// into the wall left below, so the two lofts only meet the body along lines.
static TopoDS_Shape FullRoundLoft(const TopoDS_Shape& shape,
                                  const std::vector<RoundStation>& stations,
                                  double r) {
  std::vector<TopoDS_Wire> boxes, caps;
  for (const RoundStation& st : stations) {
    const double la = st.wallA, lb = st.wallB;
    auto at = [&](double b, double h) {
      return gp_Pnt(st.c.XYZ() + st.across.XYZ() * b + st.up.XYZ() * h);
    };
    const double o = 0.25 * r;
    BRepBuilderAPI_MakePolygon box;
    box.Add(at(-r, r - la));
    box.Add(at(-r - o, r - la + o));
    box.Add(at(-r - o, r + o));
    box.Add(at(r + o, r + o));
    box.Add(at(r + o, r - lb + o));
    box.Add(at(r, r - lb));
    box.Close();

    // The crest: side A's quarter (circle or squashed ellipse) from its wall
    // up to the top, then side B's down to its wall.
    const int M = 32;
    Handle(TColgp_HArray1OfPnt) pts = new TColgp_HArray1OfPnt(1, M + 1);
    for (int k = 0; k <= M; ++k) {
      const double th = M_PI * (1.0 - (double)k / M);
      const double l = th >= M_PI / 2 ? la : lb;
      pts->SetValue(k + 1, at(r * std::cos(th), (r - l) + l * std::sin(th)));
    }
    GeomAPI_Interpolate crest(pts, Standard_False, 1e-9);
    crest.Perform();
    if (!crest.IsDone()) continue;
    const gp_Pnt dip = at(0, std::min(r - la, r - lb) - 0.1 * r);
    BRepBuilderAPI_MakeWire cap;
    cap.Add(BRepBuilderAPI_MakeEdge(crest.Curve()).Edge());
    cap.Add(BRepBuilderAPI_MakeEdge(at(r, r - lb), dip).Edge());
    cap.Add(BRepBuilderAPI_MakeEdge(dip, at(-r, r - la)).Edge());
    boxes.push_back(box.Wire());
    caps.push_back(cap.Wire());
  }
  if (boxes.size() < 8)
    throw std::runtime_error("Full round couldn't follow these faces.");

  auto loft = [&](const std::vector<TopoDS_Wire>& sections) {
    BRepOffsetAPI_ThruSections l(Standard_True, Standard_True, 1e-6);
    l.CheckCompatibility(Standard_False);
    for (const auto& w : sections) l.AddWire(w);
    l.AddWire(sections.front());  // closed: the loop ends where it began
    l.Build(CancelRange());
    if (!l.IsDone())
      throw std::runtime_error("Full round couldn't loft along these faces.");
    TopoDS_Shape solid = l.Shape();
    GProp_GProps g;
    BRepGProp::VolumeProperties(solid, g);
    if (g.Mass() < 0) solid.Reverse();
    return solid;
  };
  return RoundCutAndFuse(shape, loft(boxes), loft(caps));
}

// fullRoundFaces(id, subGeo, radius) → newShapeId
// A full-round fillet: the selected faces are a strip of constant width (the
// top of a wall), and the strip is replaced by a half-round of radius
// width / 2 that meets both side walls tangentially and leaves no face of the
// strip behind.  MakeFillet can't make it: two fillets of half the width meet
// in the middle, and it has to leave some of every face.
//
// The strip must go all the way round (its side rails two closed loops), on
// a wall at least r deep, with its side walls square to it.  A flat strip
// facing one way, with walls at least r tall, gets the exact construction
// below: a box over the strip cut away and the half-round fused back, both
// swept along the round's axis -- one side rail offset inward by r, sunk r
// under the face -- with the face normal as a fixed binormal.  The offset is
// exact (lines stay lines, arcs arcs), so the round is too.  Any other strip
// is lofted through sections (FullRoundLoft).
//
// `radius` > 0 must agree with the measured half-width (a Fusion import says
// what it expects); 0 takes the half-width.
Val FullRoundFaces(Js& js) {
  int id = js.int32(js[0]);
  Val sg = js[1];
  double wanted = js.num(js[2], 0.0);

  ShapeRecord rec = FetchRecord(id);
  const TopoDS_Shape& shape = rec.shape;
  EdgeFaceSpec spec = ParseSubGeo(js, sg);
  auto faces = SelectSubGeoFaces(shape, spec, &rec.faces);
  if (faces.empty()) return js.makeNumber(0);

  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, edgeFaces);

  // The picked faces may fall into several groups (a Fusion face point that
  // lands where the strip meets the floor picks the floor too), so take the
  // one group whose rails -- its edges bordering faces outside it -- make two
  // closed loops, one each side of a wall.
  std::vector<std::vector<TopoDS_Face>> groups;
  {
    TopTools_IndexedMapOfShape all;
    for (const auto& f : faces) all.Add(f);
    std::vector<bool> done(all.Extent() + 1, false);
    for (int s0 = 1; s0 <= all.Extent(); ++s0) {
      if (done[s0]) continue;
      std::vector<TopoDS_Face> g{TopoDS::Face(all(s0))};
      done[s0] = true;
      for (size_t q = 0; q < g.size(); ++q)
        for (TopExp_Explorer ex(g[q], TopAbs_EDGE); ex.More(); ex.Next())
          for (const auto& af : edgeFaces.FindFromKey(ex.Current())) {
            int k = all.FindIndex(af);
            if (k && !done[k]) {
              done[k] = true;
              g.push_back(TopoDS::Face(af));
            }
          }
      groups.push_back(g);
    }
  }
  auto railsOf = [&](const std::vector<TopoDS_Face>& g, TopoDS_Wire& a,
                     TopoDS_Wire& b) {
    TopTools_IndexedMapOfShape in;
    for (const auto& f : g) in.Add(f);
    Handle(TopTools_HSequenceOfShape) rails = new TopTools_HSequenceOfShape;
    TopTools_IndexedMapOfShape seen;
    for (const auto& f : g)
      for (TopExp_Explorer ex(f, TopAbs_EDGE); ex.More(); ex.Next()) {
        const TopoDS_Edge& e = TopoDS::Edge(ex.Current());
        if (BRep_Tool::Degenerated(e) || seen.Contains(e)) continue;
        seen.Add(e);
        for (const auto& af : edgeFaces.FindFromKey(e))
          if (!in.Contains(af)) {
            rails->Append(e);
            break;
          }
      }
    Handle(TopTools_HSequenceOfShape) wires;
    ShapeAnalysis_FreeBounds::ConnectEdgesToWires(rails, 1e-6, Standard_True,
                                                  wires);
    if (wires.IsNull() || wires->Length() != 2 ||
        !BRep_Tool::IsClosed(wires->Value(1)) ||
        !BRep_Tool::IsClosed(wires->Value(2)))
      return false;
    a = TopoDS::Wire(wires->Value(1));
    b = TopoDS::Wire(wires->Value(2));
    return true;
  };
  TopoDS_Wire railA, railB;
  int strips = 0;
  for (const auto& g : groups) {
    TopoDS_Wire a, b;
    if (railsOf(g, a, b)) {
      ++strips;
      faces = g;
      railA = a;
      railB = b;
    }
  }
  if (strips != 1)
    throw std::runtime_error(
        strips ? "Full round takes one wall at a time; these faces are the "
                 "tops of several."
               : "Full round needs faces that go all the way round a wall, "
                 "with one closed edge loop each side.");

  // A flat strip facing one way gets the exact construction below; any
  // other, the lofted one (FullRoundLoft).
  const FaceNormal n0 = ComputeFaceNormal(faces[0]);
  bool flat = n0.valid;
  for (const auto& f : faces) {
    FaceNormal n = ComputeFaceNormal(f);
    if (BRepAdaptor_Surface(f, false).GetType() != GeomAbs_Plane ||
        !n.valid ||
        std::abs(n.x - n0.x) + std::abs(n.y - n0.y) + std::abs(n.z - n0.z) >
            1e-6)
      flat = false;
  }

  // The width, measured from points along one rail to the other.
  double sumW = 0, minW = 1e300, maxW = 0;
  int count = 0;
  for (TopExp_Explorer ex(railA, TopAbs_EDGE); ex.More(); ex.Next()) {
    BRepAdaptor_Curve c(TopoDS::Edge(ex.Current()));
    for (int k = 0; k < 12; ++k) {
      gp_Pnt p = c.Value(c.FirstParameter() +
                         (k + 0.5) / 12 * (c.LastParameter() -
                                           c.FirstParameter()));
      BRepExtrema_DistShapeShape d(BRepBuilderAPI_MakeVertex(p).Vertex(),
                                   railB);
      if (!d.IsDone() || d.NbSolution() < 1) continue;
      double w = d.Value();
      sumW += w;
      minW = std::min(minW, w);
      maxW = std::max(maxW, w);
      ++count;
    }
  }
  if (!count) throw std::runtime_error("Full round couldn't measure these faces.");
  const double r = sumW / count / 2;
  // One width all round, to a hundredth of the radius: a strip that narrows
  // would need a radius that changes along it.
  if ((maxW - minW) / 2 > 0.01 * r) {
    char msg[200];
    snprintf(msg, sizeof msg,
             "Full round needs faces of one width all the way; these run "
             "from %.4g to %.4g mm.",
             minW * 10, maxW * 10);
    throw std::runtime_error(msg);
  }
  if (wanted > 0 && std::abs(wanted - r) > 0.01 * r) {
    char msg[200];
    snprintf(msg, sizeof msg,
             "A full round of these faces has radius %.4g mm (half their "
             "width), not %.4g mm.",
             r * 10, wanted * 10);
    throw std::runtime_error(msg);
  }

  // A strip whose side walls run down into a floor somewhere needs the
  // lofted construction even when it is flat: the exact one below would cut
  // a groove into the floor beside the wall.
  BRep_Builder bb;
  TopoDS_Compound stripShape;
  bb.MakeCompound(stripShape);
  for (const auto& f : faces) bb.Add(stripShape, f);
  // The faces either side: every face outside the strip on a rail edge.
  TopoDS_Compound wallShape;
  bb.MakeCompound(wallShape);
  {
    TopTools_IndexedMapOfShape in, added;
    for (const auto& f : faces) in.Add(f);
    for (const TopoDS_Wire& rail : {railA, railB})
      for (TopExp_Explorer ex(rail, TopAbs_EDGE); ex.More(); ex.Next())
        for (const auto& af : edgeFaces.FindFromKey(ex.Current()))
          if (!in.Contains(af) && !added.Contains(af)) {
            added.Add(af);
            bb.Add(wallShape, af);
          }
  }
  GProp_GProps railLength;
  BRepGProp::LinearProperties(railA, railLength);
  const double length = railLength.Mass();
  // The round's axis is r under the faces, so the material under them must
  // be at least r deep: picked across the side of a thin wall, the faces'
  // edge loops look like a wide strip, and its round would bulge into
  // whatever is past the wall.
  bool fullWalls = flat;
  const std::vector<RoundStation> stations = RoundStations(
      shape, stripShape, wallShape, railA, railB, r,
      std::max(r, length / 600));
  for (const RoundStation& st : stations) {
    if (!st.axisInside)
      throw std::runtime_error(
          "Full round needs the wall under these faces to be at least "
          "half their width deep; here it is thinner.");
    // A ball touching walls that slant to the faces isn't the round this
    // builds (its radius is half the gap between the walls, and it sits
    // midway between them), so it isn't faked.
    if (!st.square)
      throw std::runtime_error(
          "Full round needs the walls either side of these faces to stand "
          "square to them.");
    if (st.wallA < r || st.wallB < r) fullWalls = false;
  }
  if (!fullWalls)
    return js.makeNumber(StoreShape(FullRoundLoft(shape, stations, r)));
  const gp_Dir up(n0.x, n0.y, n0.z);

  // MakeOffset reads an edge's curve without the edge's placement: on an
  // extrude's top, where the edges are placed by a location, it offset the
  // right circle a whole wall height away.  So offset a copy of rail A whose
  // curves have their placement built in.
  BRepBuilderAPI_MakeWire bareWire;
  for (BRepTools_WireExplorer we(railA); we.More(); we.Next()) {
    double f, l;
    Handle(Geom_Curve) c = BRep_Tool::Curve(we.Current(), f, l);
    TopoDS_Edge e = BRepBuilderAPI_MakeEdge(c, f, l).Edge();
    e.Orientation(we.Current().Orientation());
    bareWire.Add(e);
  }
  if (!bareWire.IsDone())
    throw std::runtime_error("Full round couldn't follow the edge of these faces.");
  const TopoDS_Wire bareRail = bareWire.Wire();

  // The centre line: rail A offset by r towards rail B.  Which sign that is
  // depends on the wire's direction, so take the one r from both rails.
  TopoDS_Wire centre;
  for (double sign : {1.0, -1.0}) {
    try {
      BRepOffsetAPI_MakeOffset off(bareRail, GeomAbs_Arc);
      off.Perform(sign * r);
      if (!off.IsDone()) continue;
      TopExp_Explorer w(off.Shape(), TopAbs_WIRE);
      if (!w.More()) continue;
      TopoDS_Wire cand = TopoDS::Wire(w.Current());
      BRepExtrema_DistShapeShape d(cand, railB);
      if (d.IsDone() && std::abs(d.Value() - r) < 0.01 * r) {
        centre = cand;
        break;
      }
    } catch (const Standard_Failure&) {
    }
  }
  if (centre.IsNull())
    throw std::runtime_error("Full round couldn't find the middle of these faces.");
  gp_Trsf sink;
  sink.SetTranslation(-gp_Vec(up) * r);
  const TopoDS_Wire spine =
      TopoDS::Wire(BRepBuilderAPI_Transform(centre, sink, true).Shape());

  // Two sweeps along the axis, square to it at the spine's start (h up the
  // face normal, b across the strip): a box over the strip down to the axis,
  // cut away, and the half-round, fused back.  One cut by a box with the
  // round bitten out of it was tried first: its round is tangent to both
  // side walls along their whole length, and on a ring OCC's boolean left
  // the inner (concave) wall's corner uncut -- 11.8 mm3 removed of 21.6, no
  // warning, a valid solid.  Split like this, nothing touches tangentially:
  // the half-round's base lies on the cut floor and meets the walls only
  // along their top edges.
  BRepTools_WireExplorer first(spine);
  BRepAdaptor_Curve c0(first.Current());
  const bool rev = first.Current().Orientation() == TopAbs_REVERSED;
  gp_Pnt o;
  gp_Vec t;
  c0.D1(rev ? c0.LastParameter() : c0.FirstParameter(), o, t);
  if (rev) t.Reverse();
  const gp_Dir B(t.Crossed(gp_Vec(up)));
  const double over = 0.25 * r;
  auto at = [&](double h, double b) {
    return gp_Pnt(o.XYZ() + up.XYZ() * h + B.XYZ() * b);
  };
  auto line = [](gp_Pnt a, gp_Pnt b) {
    return BRepBuilderAPI_MakeEdge(a, b).Edge();
  };
  BRepBuilderAPI_MakeWire box;
  box.Add(line(at(0, -r - over), at(0, r + over)));
  box.Add(line(at(0, r + over), at(r + over, r + over)));
  box.Add(line(at(r + over, r + over), at(r + over, -r - over)));
  box.Add(line(at(r + over, -r - over), at(0, -r - over)));
  BRepBuilderAPI_MakeWire half;
  half.Add(BRepBuilderAPI_MakeEdge(
               GC_MakeArcOfCircle(at(0, -r), at(r, 0), at(0, r)).Value())
               .Edge());
  half.Add(line(at(0, r), at(0, -r)));

  auto sweep = [&](const TopoDS_Wire& section) {
    BRepOffsetAPI_MakePipeShell pipe(spine);
    pipe.SetMode(up);
    // The sweep approximates its surfaces; at the default 1e-4 a 9 mm ring
    // came out 0.15% off its exact volume, at 1e-6 to the sixth figure.
    pipe.SetTolerance(1e-6);
    pipe.Add(section, Standard_False, Standard_False);
    pipe.Build(CancelRange());
    if (!pipe.IsDone() || !pipe.MakeSolid())
      throw std::runtime_error("Full round couldn't sweep along these faces.");
    TopoDS_Shape solid = pipe.Shape();
    GProp_GProps g;
    BRepGProp::VolumeProperties(solid, g);
    if (g.Mass() < 0) solid.Reverse();
    return solid;
  };
  return js.makeNumber(
      StoreShape(RoundCutAndFuse(shape, sweep(box.Wire()), sweep(half.Wire()))));
}

}  // namespace occ
