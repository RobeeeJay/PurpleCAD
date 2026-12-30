// Whether a bevel, or anything else that cuts an edge away (the full round,
// occ_round.cc), left the body sound, and what can be mended when it didn't.
#include "occ_core.h"
#include <BRepLib.hxx>
#include <set>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepCheck_Shell.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepTools.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <BRepTopAdaptor_FClass2d.hxx>
#include <BRep_CurveRepresentation.hxx>
#include <BRep_ListOfCurveRepresentation.hxx>
#include <BRep_TEdge.hxx>
#include <BRep_TFace.hxx>
#include <BRep_TVertex.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <Geom_Surface.hxx>
#include <Poly_Triangulation.hxx>
#include <ShapeFix_Shape.hxx>
#include <ShapeFix_Wireframe.hxx>

namespace occ {

namespace {

// A body's faces, for asking where a ball lies among them.
class Walls {
 public:
  Walls(const TopoDS_Shape& body, double r) : r_(r) {
    for (TopExp_Explorer ex(body, TopAbs_FACE); ex.More(); ex.Next()) {
      Wall w{TopoDS::Face(ex.Current()), {}, {}, {}};
      w.surface = BRep_Tool::Surface(w.face);
      BRepBndLib::Add(w.face, w.box);
      walls_.push_back(w);
    }
    TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
    TopExp::MapShapesAndAncestors(body, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
    for (int i = 1; i <= edgeFaces.Extent(); i++) {
      const TopTools_ListOfShape& two = edgeFaces(i);
      if (two.Extent() != 2 || two.First().IsSame(two.Last()) ||
          TurnOf(TopoDS::Edge(edgeFaces.FindKey(i)), edgeFaces) != 0)
        continue;
      size_t a = 0, b = 0;
      while (!walls_[a].face.IsSame(two.First())) a++;
      while (!walls_[b].face.IsSame(two.Last())) b++;
      walls_[a].on.push_back(b);
      walls_[b].on.push_back(a);
    }
  }

  // Whether a ball there touches two of the faces, or their surfaces run on:
  // near a run's end it can be nearer the end face than its radius.
  bool TouchesTwo(const gp_Pnt& centre, double within) const {
    std::vector<gp_Pnt> met;
    for (const Wall& w : walls_) {
      if (w.box.Distance(BoxAt(centre)) > 1.5 * r_) continue;
      GeomAPI_ProjectPointOnSurf on(centre, w.surface);
      for (int i = 1; i <= on.NbPoints(); i++) {
        if (std::abs(on.Distance(i) - r_) > within * r_) continue;
        bool other = true;
        for (const gp_Pnt& m : met)
          other = other && m.Distance(on.Point(i)) > 1e-3 * r_;
        if (other) met.push_back(on.Point(i));
        if (met.size() > 1) return true;
      }
    }
    return false;
  }

  // How far a ball there goes through a face that carries smoothly on from one
  // it touches.  It goes through others too, wherever a round ends at a wall.
  double Into(const gp_Pnt& centre, double within) const {
    std::vector<bool> asked(walls_.size());
    double into = 0;
    for (const Wall& w : walls_) {
      if (w.on.empty() || w.box.Distance(BoxAt(centre)) > 1.5 * r_) continue;
      GeomAPI_ProjectPointOnSurf touch(centre, w.surface);
      if (!touch.NbPoints() ||
          std::abs(touch.LowerDistance() - r_) > within * r_)
        continue;
      for (const size_t n : w.on) {
        if (asked[n]) continue;
        asked[n] = true;
        GeomAPI_ProjectPointOnSurf on(centre, walls_[n].surface);
        if (!on.NbPoints() || r_ - on.LowerDistance() <= into) continue;
        double u, v;
        on.LowerDistanceParameters(u, v);
        BRepClass_FaceClassifier in(walls_[n].face, gp_Pnt2d(u, v), 1e-7);
        if (in.State() == TopAbs_IN) into = r_ - on.LowerDistance();
      }
    }
    return into;
  }

  bool Has(const gp_Pnt& p) const {
    for (const Wall& w : walls_) {
      if (w.box.Distance(BoxAt(p)) > 1e-4) continue;
      GeomAPI_ProjectPointOnSurf on(p, w.surface);
      if (on.NbPoints() && on.LowerDistance() < 1e-4) return true;
    }
    return false;
  }

 private:
  struct Wall {
    TopoDS_Face face;
    Handle(Geom_Surface) surface;
    Bnd_Box box;
    std::vector<size_t> on;  // the faces it runs smoothly into
  };

  static Bnd_Box BoxAt(const gp_Pnt& p) {
    Bnd_Box b;
    b.Add(p);
    return b;
  }

  double r_;
  std::vector<Wall> walls_;
};

// A few points of each of a body's faces that lie on none of the walls, and
// the way it faces there, for as long as `each` says to go on.
bool ForNewPoints(const Walls& walls, const TopoDS_Shape& after,
                  const std::function<bool(const gp_Pnt&, const gp_Vec&)>& each) {
  for (TopExp_Explorer ex(after, TopAbs_FACE); ex.More(); ex.Next()) {
    const TopoDS_Face f = TopoDS::Face(ex.Current());
    const BRepAdaptor_Surface s(f);
    BRepTopAdaptor_FClass2d in(f, 1e-9);
    double u0, u1, v0, v1;
    BRepTools::UVBounds(f, u0, u1, v0, v1);
    int asked = 0;
    for (const int n : {5, 23}) {
      if (asked) break;
      for (int i = 0; i < n * n; i++) {
        const gp_Pnt2d uv(u0 + (u1 - u0) * (i % n + 0.5) / n,
                          v0 + (v1 - v0) * (i / n + 0.5) / n);
        if (in.Perform(uv) != TopAbs_IN) continue;
        gp_Pnt p;
        gp_Vec du, dv;
        s.D1(uv.X(), uv.Y(), p, du, dv);
        gp_Vec out = du.Crossed(dv);
        if (out.Magnitude() < 1e-14 || walls.Has(p)) continue;
        asked++;
        if (!each(p, out.Normalized())) return false;
      }
    }
  }
  return true;
}

}  // namespace

bool RollsTrue(const TopoDS_Shape& before, const TopoDS_Shape& after, double r,
               double within) {
  const Walls walls(before, r);
  return ForNewPoints(walls, after, [&](const gp_Pnt& p, const gp_Vec& out) {
    return walls.TouchesTwo(p.Translated(out * r), within) ||
           walls.TouchesTwo(p.Translated(out * -r), within);
  });
}

double RollsInto(const TopoDS_Shape& before, const TopoDS_Shape& after,
                 double r) {
  const Walls walls(before, r);
  double into = 0;
  ForNewPoints(walls, after, [&](const gp_Pnt& p, const gp_Vec& out) {
    for (const double side : {r, -r}) {
      const gp_Pnt centre = p.Translated(out * side);
      if (!walls.TouchesTwo(centre, 1e-2)) continue;
      into = std::max(into, walls.Into(centre, 1e-2));
      break;
    }
    return true;
  });
  return into;
}

// How much of a small cube round a point is body: OCC can say a point just
// off a face is inside, on a body of thousands of them.
static double Filled(const TopoDS_Shape& body, const gp_Pnt& at, double half) {
  const gp_Vec to(0.97 * half, 1.01 * half, 1.03 * half);
  TopTools_ListOfShape whole, box;
  whole.Append(body);
  box.Append(
      BRepPrimAPI_MakeBox(at.Translated(-to), at.Translated(to)).Shape());
  BRepAlgoAPI_Common near;
  near.SetArguments(whole);
  near.SetTools(box);
  near.SetNonDestructive(true);
  near.Build(CancelRange());
  return near.IsDone() ? AdaptiveVolume(near.Shape(), 1e-9) /
                             (8 * to.X() * to.Y() * to.Z())
                       : 0;
}

// Whether `to` has something where `from` had nothing, going by a few points
// just under the faces only it has, and just over those only `from` has.
static bool Grew(const TopoDS_Shape& from, const TopoDS_Shape& to, double by,
                 const std::function<bool(const gp_Pnt&)>& excused) {
  TopTools_IndexedMapOfShape was, now;
  TopExp::MapShapes(from, TopAbs_FACE, was);
  TopExp::MapShapes(to, TopAbs_FACE, now);
  // A face that was only cut back or run on is still on the same surface.
  // Asked of the solid instead, every point on such faces cost 12 s on a body
  // of splines.
  using Surfaces = std::map<const Geom_Surface*, std::vector<TopoDS_Face>>;
  auto on = [](const TopTools_IndexedMapOfShape& faces) {
    Surfaces out;
    TopLoc_Location at;
    for (const TopoDS_Shape& f : faces)
      out[BRep_Tool::Surface(TopoDS::Face(f), at).get()].push_back(
          TopoDS::Face(f));
    return out;
  };
  const Surfaces before = on(was), after = on(now);
  BRepClass3d_SolidClassifier inFrom(from), inTo(to);
  auto state = [](BRepClass3d_SolidClassifier& body, const gp_Pnt& p) {
    body.Perform(p, 1e-7);
    return body.State();
  };
  for (const bool made : {true, false})
    for (const TopoDS_Shape& s : made ? now : was) {
      if ((made ? was : now).Contains(s)) continue;
      const TopoDS_Face f = TopoDS::Face(s);
      const BRepAdaptor_Surface surface(f);
      BRepTopAdaptor_FClass2d inside(f, 1e-9);
      TopLoc_Location at;
      const auto same =
          (made ? before : after).find(BRep_Tool::Surface(f, at).get());
      std::vector<std::unique_ptr<BRepTopAdaptor_FClass2d>> others;
      if (same != (made ? before : after).end())
        for (const TopoDS_Face& o : same->second)
          if (o.Location() == f.Location())
            others.push_back(std::make_unique<BRepTopAdaptor_FClass2d>(o, 1e-9));
      double u0, u1, v0, v1;
      BRepTools::UVBounds(f, u0, u1, v0, v1);
      int asked = 0;
      for (const int n : {5, 23}) {
        if (asked) break;
        for (int i = 0; i < n * n && asked < 3; i++) {
          // Not row by row, or a long face is only asked at one end.
          const int k = (i * 7) % (n * n);
          const gp_Pnt2d uv(u0 + (u1 - u0) * (k % n + 0.5) / n,
                            v0 + (v1 - v0) * (k / n + 0.5) / n);
          if (inside.Perform(uv) != TopAbs_IN) continue;
          bool there = false;
          for (const auto& o : others)
            there = there || o->Perform(uv) != TopAbs_OUT;
          if (there) {
            asked = std::max(asked, 1);
            continue;
          }
          gp_Pnt p;
          gp_Vec du, dv;
          surface.D1(uv.X(), uv.Y(), p, du, dv);
          gp_Vec out = du.Crossed(dv);
          if (out.Magnitude() < 1e-14) continue;
          asked++;
          out.Normalize();
          if (f.Orientation() == TopAbs_REVERSED) out.Reverse();
          const gp_Pnt q = p.Translated(out * (made ? -by : by));
          if (state(made ? inFrom : inTo, q) != (made ? TopAbs_OUT : TopAbs_IN) ||
              state(made ? inTo : inFrom, q) != (made ? TopAbs_IN : TopAbs_OUT) ||
              excused(q) ||
              Filled(to, q, by / 2) - Filled(from, q, by / 2) < 0.1)
            continue;
          return true;
        }
      }
    }
  return false;
}

std::vector<TopoDS_Edge> RoundedBy(const BRepFilletAPI_MakeFillet& mk) {
  std::vector<TopoDS_Edge> all;
  try {
    OCC_CATCH_SIGNALS
    for (int i = 1; i <= mk.NbContours(); i++)
      for (int k = 1; k <= mk.NbEdges(i); k++) all.push_back(mk.Edge(i, k));
  } catch (const Standard_Failure&) {
    // It won't list a run past a corner where an edge has four faces.
  }
  return all;
}

// Whether something that stood on a wall is gone while the wall it stood on is
// still there, along its foot.  Past a post standing partly on what the round
// takes, MakeFillet can leave the whole of it out; one that stands wholly on
// that goes with it, and the wall under its foot too.  A round running on along
// a wall an earlier one had nearly used up takes the wall and leaves what is
// behind it, so all of it has to be gone, as far in as a round goes.
static bool LostWhatStood(
    const TopoDS_Shape& before, const TopoDS_Shape& after, const std::vector<TopoDS_Edge>& picked, double r,
    const TopTools_IndexedDataMapOfShapeListOfShape& edgeFaces) {
  std::set<const Geom_Surface*> still;
  TopLoc_Location at;
  for (TopExp_Explorer f(after, TopAbs_FACE); f.More(); f.Next())
    still.insert(BRep_Tool::Surface(TopoDS::Face(f.Current()), at).get());
  std::vector<Bnd_Box> near;
  TopTools_IndexedMapOfShape picks;
  for (const TopoDS_Edge& e : picked) {
    Bnd_Box box;
    BRepBndLib::Add(e, box);
    box.Enlarge(3 * r);
    near.push_back(box);
    picks.Add(e);
  }
  std::unique_ptr<BRepClass3d_SolidClassifier> in[2];
  auto holds = [&](const gp_Pnt& p, bool was = false) {
    auto& body = in[was];
    if (!body)
      body = std::make_unique<BRepClass3d_SolidClassifier>(was ? before : after);
    body->Perform(p, 1e-7);
    return body->State() == TopAbs_IN;
  };
  // Whether the wall facing `up` is there yet at a foot, and what rose from it,
  // its own side facing `out`, is not.  Steps go along the wall, which can slope
  // away under it.  The wall is asked about close under its surface: a round
  // runs out so gently that 1% of it down is still body.
  auto lost = [&](const gp_Pnt& p, const gp_Dir& up, const gp_Dir& out) {
    const gp_Vec away = gp_Vec(out) - gp_Vec(up) * up.Dot(out);
    if (away.Magnitude() < 1e-3) return false;
    auto at = [&](double high, double back) {
      return p.Translated(gp_Vec(up) * (high * r) -
                          away.Normalized() * (back * r));
    };
    if (!holds(at(-0.001, -0.01))) return false;
    bool stood = false;
    for (const double back : {0.01, 0.25, 0.5, 0.75, 1.01}) {
      if (holds(at(0.25, back))) return false;
      stood = stood || holds(at(0.25, back), true);
    }
    return stood;
  };
  for (int i = 1; i <= edgeFaces.Extent(); i++) {
    const TopoDS_Edge foot = TopoDS::Edge(edgeFaces.FindKey(i));
    const TopTools_ListOfShape& two = edgeFaces(i);
    if (two.Extent() != 2 || BRep_Tool::Degenerated(foot) ||
        picks.Contains(foot) || TurnOf(foot, edgeFaces) >= 0)
      continue;
    const TopoDS_Face a = TopoDS::Face(two.First()), b = TopoDS::Face(two.Last());
    if (still.count(BRep_Tool::Surface(a, at).get()) ==
        still.count(BRep_Tool::Surface(b, at).get()))
      continue;
    Bnd_Box box;
    BRepBndLib::Add(foot, box);
    if (std::all_of(near.begin(), near.end(),
                    [&](const Bnd_Box& n) { return n.IsOut(box); }))
      continue;
    const BRepAdaptor_Curve c(foot);
    int gone = 0;
    for (const double t : {0.1, 0.3, 0.5, 0.7, 0.9}) {
      gp_Dir na, nb;
      if (!NormalAlongEdge(a, foot, t, na) || !NormalAlongEdge(b, foot, t, nb))
        continue;
      const gp_Pnt p = c.Value(c.FirstParameter() * (1 - t) + c.LastParameter() * t);
      gone += lost(p, na, nb) || lost(p, nb, na);
    }
    if (gone > 1) return true;
  }
  return false;
}

bool GoesOneWay(const TopoDS_Shape& before, const TopoDS_Shape& after,
                const std::vector<TopoDS_Edge>& picked, double r) {
  // Only something within the ball's reach has been seen to put it wrong, and
  // asking a body of splines takes seconds.
  std::vector<SelectedEdge> all;
  for (const TopoDS_Edge& e : picked) all.push_back({e, TopoDS_Face()});
  if (!InTheWayOf(before, all, r)) return true;
  if (RestsOnObstacle(before, after, picked, r)) return false;
  TopTools_IndexedDataMapOfShapeListOfShape edgeFaces;
  TopExp::MapShapesAndAncestors(before, TopAbs_EDGE, TopAbs_FACE, edgeFaces);
  if (LostWhatStood(before, after, picked, r, edgeFaces)) return false;
  std::vector<TopoDS_Edge> of[2];  // inside edges, and outside ones
  for (const TopoDS_Edge& e : picked)
    if (edgeFaces.Contains(e))
      if (const int turn = TurnOf(e, edgeFaces)) of[turn > 0].push_back(e);
  for (const int outside : {0, 1}) {
    if (of[outside].empty()) continue;
    auto excused = [&](const gp_Pnt& q) {
      const TopoDS_Vertex v = BRepBuilderAPI_MakeVertex(q);
      for (const TopoDS_Edge& e : of[!outside]) {
        BRepExtrema_DistShapeShape gap(v, e);
        if (gap.IsDone() && gap.Value() < 3 * r) return true;
      }
      return false;
    };
    if (Grew(outside ? before : after, outside ? after : before, 0.01 * r,
             excused))
      return false;
  }
  return true;
}

struct AsItWas::Parts {
  struct Edge {
    Handle(BRep_TEdge) edge;
    double tolerance;
    bool sameParameter, sameRange, degenerated, checked;
    BRep_ListOfCurveRepresentation curves;
  };
  struct Vertex {
    Handle(BRep_TVertex) vertex;
    gp_Pnt at;
    double tolerance;
    bool checked;
  };
  struct Face {
    Handle(BRep_TFace) face;
    Handle(Geom_Surface) surface;
    TopLoc_Location location;
    double tolerance;
    bool checked;
    NCollection_List<Handle(Poly_Triangulation)> meshes;
    Handle(Poly_Triangulation) mesh;
  };
  std::vector<Edge> edges;
  std::vector<Vertex> vertices;
  std::vector<Face> faces;
};

AsItWas::AsItWas(const TopoDS_Shape& body) : was_(std::make_unique<Parts>()) {
  if (body.IsNull()) return;
  TopTools_IndexedMapOfShape all;
  TopExp::MapShapes(body, TopAbs_EDGE, all);
  for (const TopoDS_Shape& s : all) {
    const Handle(BRep_TEdge) e = Handle(BRep_TEdge)::DownCast(s.TShape());
    Parts::Edge was{e,
                    e->Tolerance(),
                    e->SameParameter(),
                    e->SameRange(),
                    e->Degenerated(),
                    e->Checked(),
                    {}};
    for (const auto& c : e->Curves()) was.curves.Append(c->Copy());
    was_->edges.push_back(was);
  }
  all.Clear();
  TopExp::MapShapes(body, TopAbs_VERTEX, all);
  for (const TopoDS_Shape& s : all) {
    const Handle(BRep_TVertex) v = Handle(BRep_TVertex)::DownCast(s.TShape());
    was_->vertices.push_back({v, v->Pnt(), v->Tolerance(), v->Checked()});
  }
  all.Clear();
  TopExp::MapShapes(body, TopAbs_FACE, all);
  for (const TopoDS_Shape& s : all) {
    const Handle(BRep_TFace) f = Handle(BRep_TFace)::DownCast(s.TShape());
    was_->faces.push_back({f, f->Surface(), f->Location(), f->Tolerance(),
                           f->Checked(), f->Triangulations(),
                           f->ActiveTriangulation()});
  }
}

TopoDS_Shape AsItWas::Made(const TopoDS_Shape& made) {
  if (!made.IsNull()) was_.reset();
  return made;
}

AsItWas::~AsItWas() {
  if (!was_) return;
  for (const Parts::Edge& e : was_->edges) {
    e.edge->Tolerance(e.tolerance);
    e.edge->SameParameter(e.sameParameter);
    e.edge->SameRange(e.sameRange);
    e.edge->Degenerated(e.degenerated);
    e.edge->ChangeCurves() = e.curves;
    e.edge->Checked(e.checked);
  }
  for (const Parts::Vertex& v : was_->vertices) {
    v.vertex->Pnt(v.at);
    v.vertex->Tolerance(v.tolerance);
    v.vertex->Checked(v.checked);
  }
  for (const Parts::Face& f : was_->faces) {
    f.face->Surface(f.surface);
    f.face->Location(f.location);
    f.face->Tolerance(f.tolerance);
    f.face->Triangulations(f.meshes, f.mesh);
    f.face->Checked(f.checked);
  }
}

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

// A bevel stays within its body: what it takes lies inside, and what it adds is
// in a corner.  MakeFillet can fling a surface a hundred times the body's size
// off and call it done, and meshing that to look for open edges ran for
// minutes.
static bool FlungOut(const TopoDS_Shape& result, const TopoDS_Shape& source) {
  Bnd_Box was, now;
  BRepBndLib::Add(source, was, false);
  BRepBndLib::Add(result, now, false);
  if (was.IsVoid() || now.IsVoid()) return false;
  was.Enlarge(std::sqrt(was.SquareExtent()));
  return was.IsOut(now.CornerMin()) || was.IsOut(now.CornerMax());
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
  if (FlungOut(result, source)) return true;
  // Something left hanging in the air: a boss whose foot the bevel took.
  auto lumps = [](const TopoDS_Shape& s) {
    int n = 0;
    for (TopExp_Explorer e(s, TopAbs_SOLID); e.More(); e.Next()) n++;
    return n;
  };
  if (lumps(result) > lumps(source)) return true;
  const int invalid = InvalidFaces(result);
  if (invalid > 0 && invalid > SourceInvalidFaces(source)) return true;
  const long open = OpenEdgeCount(result, 0.01);
  if (open < 0) return true;
  if (invalid == 0 && open == 0) return false;
  const long sourceOpen = SourceOpenEdges(source);
  return sourceOpen < 0 || open > sourceOpen;
}

// Whether some edge of a shell has a face on one side only.
static bool HasOpenShell(const TopoDS_Shape& s) {
  for (TopExp_Explorer e(s, TopAbs_SHELL); e.More(); e.Next())
    if (BRepCheck_Shell(TopoDS::Shell(e.Current())).Closed() !=
        BRepCheck_NoError)
      return true;
  return false;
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
// exists for open hundreds of mesh edges and stay refused.  One whose shell is
// open is refused before it is meshed: of 64 such none could be repaired, and a
// bolt's rounded thread, its outline running past the end of the bolt, kept the
// mesher busy for good.
static TopoDS_Shape RepairedBevel(const TopoDS_Shape& result,
                                  const TopoDS_Shape& source) {
  if (FlungOut(result, source) ||
      (HasOpenShell(result) && !HasOpenShell(source)))
    return TopoDS_Shape();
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

// MakeFillet can mark a round's end arc as a point and give it no curve, where
// an outside edge goes on in the same line as an inside one (a wall flush with
// a block).  BRepCheck and the volume are both content, but it is drawn with a
// flat across the end, a sixth of the round short.
static void GiveLostCurves(const TopoDS_Shape& s) {
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(s, TopAbs_EDGE, edges);
  for (int k = 1; k <= edges.Extent(); k++) {
    const TopoDS_Edge& e = TopoDS::Edge(edges(k));
    TopoDS_Vertex a, b;
    TopExp::Vertices(e, a, b);
    if (!BRep_Tool::Degenerated(e) || a.IsNull() || b.IsNull() ||
        BRep_Tool::Pnt(a).Distance(BRep_Tool::Pnt(b)) < 1e-6)
      continue;
    BRep_Builder().Degenerated(e, false);
    if (!BRepLib::BuildCurve3d(e, 1e-7)) {
      BRep_Builder().Degenerated(e, true);
      continue;
    }
    BRep_Builder().SameParameter(e, false);
    BRepLib::SameParameter(e, 1e-7);
  }
}

// `repair` only where the caller uses the shape returned.  A chamfer run into
// a flange its face is flush with needs it as much as the fillets above.
// MakeFillet can leave a corner it made a tolerance far wider than the gap
// there: 41 mm on a ring where a round dies out, for a gap of 10 nm.  The next
// boolean or offset takes everything within it for that one point.
static void TakeUpSlack(const TopoDS_Shape& result, const TopoDS_Shape& source) {
  const double wide = 1e-4;
  TopTools_IndexedMapOfShape were, now;
  TopExp::MapShapes(result, TopAbs_VERTEX, now);
  std::vector<std::pair<Handle(BRep_TVertex), double>> slack;
  for (int k = 1; k <= now.Extent(); k++) {
    const Handle(BRep_TVertex) v = Handle(BRep_TVertex)::DownCast(now(k).TShape());
    if (v->Tolerance() <= wide) continue;
    if (were.IsEmpty()) TopExp::MapShapes(source, TopAbs_VERTEX, were);
    if (!were.Contains(now(k))) slack.push_back({v, v->Tolerance()});
  }
  if (slack.empty()) return;
  for (const auto& [v, tolerance] : slack) v->Tolerance(1e-7);
  BRepLib::UpdateTolerances(result);
  if (InvalidFaces(result) <= SourceInvalidFaces(source)) return;
  for (const auto& [v, tolerance] : slack)
    v->Tolerance(std::max(v->Tolerance(), tolerance));
}

TopoDS_Shape RequireValidBevel(const TopoDS_Shape& result, const char* what,
                               const TopoDS_Shape& source, bool repair) {
  GiveLostCurves(result);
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
  TakeUpSlack(mended, source);
  return mended;
}

// Merging can break a round face, or a wall beside one, that was sound in
// pieces, and can hold two of them together by a corner with a tolerance of a
// tenth of the body.
TopoDS_Shape RequireMergedBevel(const TopoDS_Shape& result, const char* what,
                                const TopoDS_Shape& source, bool repair) {
  const TopoDS_Shape merged = UnifyWithinATurn(result).shape;
  if (Loosest(merged) < 2 * Loosest(result) + 1e-6) {
    try {
      return RequireValidBevel(merged, what, source, repair);
    } catch (const InvalidBevel&) {
    }
  }
  return RequireValidBevel(result, what, source, repair);
}

}  // namespace occ
