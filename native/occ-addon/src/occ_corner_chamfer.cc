// A chamfer at least as wide as the radius of a rounded corner it runs round.
// The corner's cone reaches its apex before the chamfer's edge on the face,
// and from there on the sides either side of it meet in a mitre.  MakeChamfer
// has no room for the cone on the face and refuses.
#include "occ_core.h"
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <gp_Circ.hxx>
#include <gp_Lin.hxx>

namespace occ {

namespace {

// One picked edge, run from `from` to `to`, with the way into the face.
struct Side {
  TopoDS_Edge edge;
  bool round = false;
  double onFace = 0, onWall = 0;  // the chamfer's two legs
  gp_Circ circle;
  bool aroundMaterial = false;  // an arc whose centre is on the face's side
  TopoDS_Vertex ends[2];
  gp_Pnt at[2];
  gp_Vec along[2];   // from each end, along the edge
  gp_Vec inward[2];  // at each end, into the face
};

// The one flat face every edge bounds; null when there is no such face.
TopoDS_Face SharedFlat(const TopoDS_Shape& s,
                       const std::vector<SelectedEdge>& edges) {
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(s, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  TopoDS_Face found;
  for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next()) {
    const TopoDS_Face f = TopoDS::Face(ex.Current());
    if (BRepAdaptor_Surface(f).GetType() != GeomAbs_Plane) continue;
    bool all = true;
    for (const auto& se : edges) {
      bool on = false;
      if (edgeFaces.Contains(se.edge))
        for (const TopoDS_Shape& g : edgeFaces.FindFromKey(se.edge))
          on = on || g.IsSame(f);
      all = all && on;
    }
    if (!all) continue;
    if (!found.IsNull()) return {};
    found = f;
  }
  return found;
}

// `edge` as the face's outline has it: which way is into the face follows from
// its direction there.
bool ReadSide(const TopoDS_Face& face, const gp_Dir& up, Side& side) {
  TopoDS_Edge oriented;
  for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next())
    if (ex.Current().IsSame(side.edge)) oriented = TopoDS::Edge(ex.Current());
  if (oriented.IsNull()) return false;
  const BRepAdaptor_Curve c(oriented);
  if (c.GetType() == GeomAbs_Circle) {
    side.round = true;
    side.circle = c.Circle();
    if (c.LastParameter() - c.FirstParameter() > 2 * M_PI - 1e-9) return false;
  } else if (c.GetType() != GeomAbs_Line) {
    return false;
  }
  TopExp::Vertices(oriented, side.ends[0], side.ends[1]);
  const bool reversed = oriented.Orientation() == TopAbs_REVERSED;
  for (int i = 0; i < 2; i++) {
    gp_Vec d;
    c.D1(i == 0 ? c.FirstParameter() : c.LastParameter(), side.at[i], d);
    if (d.Magnitude() < 1e-12) return false;
    d.Normalize();
    // A face lies to the left of its outline, seen from outside.
    side.inward[i] = gp_Vec(up).Crossed(reversed ? -d : d);
    side.along[i] = i == 0 ? d : -d;
  }
  if (side.round)
    side.aroundMaterial =
        gp_Vec(side.at[0], side.circle.Location()).Dot(side.inward[0]) > 0;
  return true;
}

TopoDS_Face Polygon(const std::vector<gp_Pnt>& points) {
  BRepBuilderAPI_MakePolygon wire;
  for (const gp_Pnt& p : points) wire.Add(p);
  wire.Close();
  return BRepBuilderAPI_MakeFace(wire.Wire(), Standard_True).Face();
}

// The triangle under a straight side, from its end `i` on: `run` along it from
// there.
TopoDS_Shape Wedge(const Side& s, int i, const gp_Dir& up, const gp_Vec& run) {
  const gp_Pnt p = s.at[i];
  return BRepPrimAPI_MakePrism(
             Polygon({p, p.Translated(s.inward[i] * s.onFace),
                      p.Translated(gp_Vec(up) * -s.onWall)}),
             run)
      .Shape();
}

// The same turned round an arc, no further in than the arc's own axis: what
// lies past that is nearer another side.
TopoDS_Shape Sector(const Side& s, const gp_Dir& up) {
  const gp_Pnt p = s.at[0];
  const gp_Vec down = gp_Vec(up) * -1.0;
  const double r = s.circle.Radius();
  std::vector<gp_Pnt> section = {p};
  if (s.aroundMaterial && s.onFace > r - 1e-7) {
    const gp_Pnt centre = s.circle.Location();
    section.push_back(centre);
    const double left = s.onWall * (1 - r / s.onFace);
    if (left > 1e-7) section.push_back(centre.Translated(down * left));
  } else {
    section.push_back(p.Translated(s.inward[0] * s.onFace));
  }
  section.push_back(p.Translated(down * s.onWall));
  const BRepAdaptor_Curve c(s.edge);
  return BRepPrimAPI_MakeRevol(Polygon(section), s.circle.Axis(),
                               c.LastParameter() - c.FirstParameter())
      .Shape();
}

// The angle inside the face at end `i` of a side, on to a neighbour that sets
// off along `away`: over a straight angle at a corner that points into it.
double InsideAngle(const Side& s, int i, const gp_Vec& away) {
  const double a = std::atan2(away.Dot(s.inward[i]), away.Dot(s.along[i]));
  return a < 0 ? a + 2 * M_PI : a;
}

}  // namespace

TopoDS_Shape ChamferPastCorners(const TopoDS_Shape& block,
                                const std::vector<SelectedEdge>& edges,
                                double amount, double other) {
  const TopoDS_Face face = SharedFlat(block, edges);
  if (face.IsNull()) return {};
  gp_Dir up = BRepAdaptor_Surface(face).Plane().Axis().Direction();
  if (face.Orientation() == TopAbs_REVERSED) up.Reverse();

  std::vector<Side> sides;
  bool tight = false;
  for (const auto& se : edges) {
    Side s;
    s.edge = se.edge;
    const bool first = se.refFace.IsNull() || se.refFace.IsSame(face);
    s.onFace = first ? amount : other;
    s.onWall = first ? other : amount;
    if (!ReadSide(face, up, s)) return {};
    // Sides with different legs don't meet where this has them meet.
    if (!sides.empty() && std::abs(s.onFace - sides[0].onFace) > 1e-9)
      return {};
    tight = tight || (s.round && s.aroundMaterial &&
                      s.onFace > s.circle.Radius() - 1e-7);
    sides.push_back(s);
  }
  // Without such a corner MakeChamfer refused for a reason this doesn't cure.
  if (!tight) return {};

  std::vector<TopoDS_Shape> pieces;
  for (const Side& s : sides)
    pieces.push_back(s.round ? Sector(s, up)
                             : Wedge(s, 0, up, gp_Vec(s.at[0], s.at[1])));
  // What the sides leave at their ends.
  for (size_t k = 0; k < sides.size(); k++) {
    const Side& s = sides[k];
    for (int i = 0; i < 2; i++) {
      bool joined = false;
      for (size_t m = 0; m < sides.size(); m++) {
        const Side& t = sides[m];
        for (int j = 0; j < 2; j++) {
          if (m == k || !t.ends[j].IsSame(s.ends[i])) continue;
          joined = true;
          const double in = InsideAngle(s, i, t.along[j]);
          if (in < M_PI + 1e-4 || m < k) continue;
          // A sharp corner pointing into the face: both chamfers run on until
          // they meet.
          if (s.round || t.round || in > 1.75 * M_PI) return {};
          const double on = 1.01 * s.onFace * std::tan((in - M_PI) / 2);
          BRepAlgoAPI_Common both(Wedge(s, i, up, s.along[i] * -on),
                                  Wedge(t, j, up, t.along[j] * -on),
                                  CancelRange());
          if (!both.IsDone() || both.Shape().IsNull()) return {};
          pieces.push_back(both.Shape());
        }
      }
      if (joined) continue;
      // An end of the chamfer: it runs on to the side the outline takes there.
      for (TopExp_Explorer ex(face, TopAbs_EDGE); ex.More(); ex.Next()) {
        Side next;
        next.edge = TopoDS::Edge(ex.Current());
        if (next.edge.IsSame(s.edge)) continue;
        TopoDS_Vertex v[2];
        TopExp::Vertices(next.edge, v[0], v[1]);
        if (!v[0].IsSame(s.ends[i]) && !v[1].IsSame(s.ends[i])) continue;
        if (!ReadSide(face, up, next)) return {};
        const int j = next.ends[0].IsSame(s.ends[i]) ? 0 : 1;
        const double in = InsideAngle(s, i, next.along[j]);
        if (std::abs(in - M_PI / 2) < 1e-6) continue;
        if (s.round || next.round || in > M_PI - 1e-2) return {};
        if (in > M_PI / 2)
          pieces.push_back(
              Wedge(s, i, up, s.along[i] * (s.onFace / std::tan(in))));
      }
    }
  }

  TopoDS_Shape cut = block;
  for (const TopoDS_Shape& piece : pieces) {
    // On a copy: a boolean widens the tolerances of what it is given.
    BRepAlgoAPI_Cut next(cut, BRepBuilderAPI_Copy(piece).Shape(),
                         CancelRange());
    if (!next.IsDone() || next.Shape().IsNull()) return {};
    cut = next.Shape();
  }
  // Each piece is gone, all of it: OCC can leave one standing and say nothing.
  for (const TopoDS_Shape& piece : pieces) {
    BRepAlgoAPI_Common left(BRepBuilderAPI_Copy(cut).Shape(),
                            BRepBuilderAPI_Copy(piece).Shape(), CancelRange());
    if (!left.IsDone()) return {};
    if (!left.Shape().IsNull() &&
        std::abs(AdaptiveVolume(left.Shape(), 1e-6)) >
            1e-6 * std::abs(AdaptiveVolume(piece, 1e-6)))
      return {};
  }
  // Some of the face has to be left, or this is a roof and not a chamfer.
  const gp_Pln plane = BRepAdaptor_Surface(face).Plane();
  for (TopExp_Explorer ex(cut, TopAbs_FACE); ex.More(); ex.Next()) {
    const BRepAdaptor_Surface f(TopoDS::Face(ex.Current()));
    if (f.GetType() == GeomAbs_Plane &&
        f.Plane().Axis().Direction().IsParallel(gp_Dir(up), 1e-9) &&
        plane.Distance(f.Plane().Location()) < 1e-7)
      return cut;
  }
  return {};
}

}  // namespace occ
