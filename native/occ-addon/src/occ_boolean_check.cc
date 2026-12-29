// What a boolean hands back, checked: OCC can call one done, with no error or
// warning, that removed the wrong part of a body.
#include "occ_core.h"
#include <BOPTools_AlgoTools3D.hxx>
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <IntCurvesFace_ShapeIntersector.hxx>
#include <IntTools_Context.hxx>
#include <gp_Lin.hxx>
#include <gp_Pln.hxx>

namespace occ {

static double LargestVertexTolerance(const TopTools_ListOfShape& shapes) {
  double most = 0;
  for (const TopoDS_Shape& s : shapes)
    for (TopExp_Explorer v(s, TopAbs_VERTEX); v.More(); v.Next())
      most = std::max(most, BRep_Tool::Tolerance(TopoDS::Vertex(v.Current())));
  return most;
}

static double VolumeOf(const TopTools_ListOfShape& shapes) {
  double sum = 0;
  for (const TopoDS_Shape& s : shapes)
    for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next())
      sum += std::abs(AdaptiveVolume(ex.Current(), 1e-7));
  return sum;
}

// Copies that share the curves and surfaces, so they cost little.
static TopTools_ListOfShape Copies(const TopTools_ListOfShape& shapes) {
  TopTools_ListOfShape out;
  for (const TopoDS_Shape& s : shapes)
    out.Append(BRepBuilderAPI_Copy(s, Standard_False, Standard_False).Shape());
  return out;
}

// The bodies with no face to themselves left in a join: each is inside the
// others, or was left out.
static std::vector<TopoDS_Shape> Hidden(BRepAlgoAPI_BooleanOperation& op,
                                        const TopTools_ListOfShape& args,
                                        const TopTools_ListOfShape& tools) {
  std::vector<TopoDS_Shape> bodies(args.begin(), args.end());
  bodies.insert(bodies.end(), tools.begin(), tools.end());
  TopTools_IndexedMapOfShape kept;
  TopExp::MapShapes(op.Shape(), TopAbs_FACE, kept);
  const size_t none = bodies.size(), several = none + 1;
  std::vector<size_t> owner(kept.Extent() + 1, none);
  for (size_t i = 0; i < bodies.size(); i++)
    for (TopExp_Explorer f(bodies[i], TopAbs_FACE); f.More(); f.Next()) {
      TopTools_ListOfShape now = op.Modified(f.Current());
      if (now.IsEmpty()) now.Append(f.Current());
      for (const TopoDS_Shape& g : now) {
        size_t& o = owner[kept.FindIndex(g)];
        o = o == none || o == i ? i : several;
      }
    }
  std::set<size_t> seen(owner.begin() + 1, owner.end());
  std::vector<TopoDS_Shape> out;
  for (size_t i = 0; i < bodies.size(); i++)
    if (!seen.count(i)) out.push_back(bodies[i]);
  return out;
}

static TopoDS_Shape Built(BooleanKind kind, const TopTools_ListOfShape& args,
                          const TopTools_ListOfShape& tools, double fuzzy,
                          std::vector<TopoDS_Shape>* hidden = nullptr) {
  auto run = [&](auto&& op) {
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(fuzzy);
    op.Build(CancelRange());
    if (hidden && op.IsDone()) *hidden = Hidden(op, args, tools);
    return op.Shape();
  };
  if (kind == BooleanKind::Union) return run(BRepAlgoAPI_Fuse());
  if (kind == BooleanKind::Cut) return run(BRepAlgoAPI_Cut());
  return run(BRepAlgoAPI_Common());
}

struct FlatFace {
  gp_Dir normal;
  gp_Pnt at;  // a corner of the face, so the gap is measured where it is
};

static std::vector<FlatFace> FlatFaces(const TopoDS_Shape& s) {
  std::vector<FlatFace> out;
  for (TopExp_Explorer f(s, TopAbs_FACE); f.More(); f.Next()) {
    const BRepAdaptor_Surface surface(TopoDS::Face(f.Current()), Standard_False);
    const TopExp_Explorer corner(f.Current(), TopAbs_VERTEX);
    if (surface.GetType() != GeomAbs_Plane || !corner.More()) continue;
    out.push_back({surface.Plane().Axis().Direction(),
                   BRep_Tool::Pnt(TopoDS::Vertex(corner.Current()))});
  }
  return out;
}

// `tools` turned so each flat face lying a hair off one of `args` lies in it.
// Two planes under 1e-5 rad apart cross along a line somewhere in the middle
// of both faces, and OCC cuts along that line instead of taking them as one:
// of 400 bars laid along a plate's side that far out, it got 59 joins, 57
// commons and 23 cuts wrong, at any fuzzy value, and none once turned.  The
// turn moves nothing by more than about 0.1 um.  `turned` says if any did.
static TopTools_ListOfShape LinedUp(const TopTools_ListOfShape& args,
                                    const TopTools_ListOfShape& tools,
                                    bool& turned) {
  const double kHair = 1e-5;
  turned = false;
  std::vector<FlatFace> still;
  for (const TopoDS_Shape& a : args)
    for (const FlatFace& f : FlatFaces(a)) still.push_back(f);
  TopTools_ListOfShape out;
  for (const TopoDS_Shape& tool : tools) {
    const std::vector<FlatFace> own = FlatFaces(tool);
    gp_Trsf all;
    // Two meshed bodies have too many pairs to look through.
    if (still.size() * own.size() < 1000000)
      for (const FlatFace& f : own) {
        const gp_Pnt at = f.at.Transformed(all);
        const gp_Vec normal = gp_Vec(f.normal).Transformed(all);
        double least = kHair;
        gp_Trsf turn;
        for (const FlatFace& g : still) {
          const gp_Vec n = normal * gp_Vec(g.normal) < 0
                               ? gp_Vec(g.normal).Reversed()
                               : gp_Vec(g.normal);
          const gp_Vec axis = normal.Crossed(n);
          const double angle = axis.Magnitude();
          const double gap = gp_Vec(at, g.at) * n;
          if (angle >= least || std::abs(gap) >= kHair || normal * n < 0.5 ||
              (angle < 1e-13 && std::abs(gap) < 1e-13))
            continue;
          least = angle;
          turn = gp_Trsf();
          if (angle > 1e-13) turn.SetRotation(gp_Ax1(at, gp_Dir(axis)), angle);
          gp_Trsf along;
          along.SetTranslation(n * gap);
          turn.PreMultiply(along);
        }
        if (least == kHair) continue;
        all.PreMultiply(turn);
        turned = true;
      }
    out.Append(turned ? BRepBuilderAPI_Transform(tool, all, Standard_True).Shape()
                      : tool);
  }
  return out;
}

// A point well inside a solid: half way through it from the middle of a face.
static bool PointInside(const TopoDS_Shape& solid, gp_Pnt& inside) {
  const Handle(IntTools_Context) context = new IntTools_Context;
  IntCurvesFace_ShapeIntersector through;
  through.Load(solid, 1e-9);
  for (TopExp_Explorer ex(solid, TopAbs_FACE); ex.More(); ex.Next()) {
    const TopoDS_Face face = TopoDS::Face(ex.Current());
    gp_Pnt at;
    gp_Pnt2d uv;
    gp_Dir out;
    if (BOPTools_AlgoTools3D::PointInFace(face, at, uv, context) != 0 ||
        !BOPTools_AlgoTools3D::GetNormalToSurface(BRep_Tool::Surface(face),
                                                  uv.X(), uv.Y(), out))
      continue;
    const gp_Dir in = face.Orientation() == TopAbs_REVERSED ? out : out.Reversed();
    through.PerformNearest(gp_Lin(at, in), 1e-5, 1e6);
    if (through.NbPnt() == 0 || through.WParameter(1) < 1e-3) continue;
    inside = at.Translated(gp_Vec(in) * (through.WParameter(1) / 2));
    return true;
  }
  return false;
}

// The first of a join's `hidden` bodies it left out, null when there is none: a
// point well inside it isn't in the result.  OCC did that to 17 of 600 blocks
// set against a curved wall that had been fitted apart from their own side of
// it, 0.1 to 4 um off: it took the block to be inside the other body, so the
// volumes of what was joined and what was shared added up.
static TopoDS_Shape LeftOut(const std::vector<TopoDS_Shape>& hidden,
                            const TopoDS_Shape& made) {
  if (hidden.empty()) return TopoDS_Shape();
  if (!TopExp_Explorer(made, TopAbs_FACE).More()) return hidden.front();
  // A body with a hole in its surface has no inside to look in.
  auto closed = [](const TopoDS_Shape& s) {
    for (TopExp_Explorer ex(s, TopAbs_SHELL); ex.More(); ex.Next())
      if (!BRep_Tool::IsClosed(ex.Current())) return false;
    return s.ShapeType() == TopAbs_SOLID;
  };
  BRepClass3d_SolidClassifier in(made);
  for (const TopoDS_Shape& s : hidden) {
    gp_Pnt p;
    if (!closed(s) || !PointInside(s, p)) continue;
    in.Perform(p, 1e-7);
    if (in.State() == TopAbs_OUT) return s;
  }
  return TopoDS_Shape();
}

// A boolean whose volumes add up.  Where OCC places the line two faces cross
// on badly it covers the gap by growing a vertex: a drip stand's notch and an
// arm's screw recess came back with vertices 4 and 9.7 mm wide, valid solids
// both, one of them short of a whole lump.  A result like that, or one that
// says two bodies with a face in common never met, is measured against its
// counterpart (what is cut away and what is left make up the body), and where
// they don't add up, the tools are lined up with the body, then looser fits
// tried, until they do.  With none that does, the first result stands, as it
// always did.  A join that left a body out is tried again the same way, the
// loose fits first: they take the two walls for one, where a fine fit makes
// slivers of the gaps between them.  It is refused if none does.
TopoDS_Shape BalancedBoolean(BooleanKind kind, const TopTools_ListOfShape& args,
                             const TopTools_ListOfShape& tools, double fuzzy) {
  // OCC widens the tolerances of the bodies it is given, so a second try on
  // the same ones starts from the damage.  (Its own non-destructive mode
  // isn't the same operation: the arm's recess failed in it at every fit but
  // the loosest.)
  const TopTools_ListOfShape cleanArgs = Copies(args), cleanTools = Copies(tools);
  std::vector<TopoDS_Shape> hidden;
  std::vector<TopoDS_Shape>* look =
      kind == BooleanKind::Union ? &hidden : nullptr;
  const TopoDS_Shape first = Built(kind, args, tools, fuzzy, look);
  if (first.IsNull() || CancelRequested()) return first;

  const double grown = LargestVertexTolerance({first});
  const bool strained =
      grown > 1e-2 && grown > 10 * std::max(LargestVertexTolerance(cleanArgs),
                                            LargestVertexTolerance(cleanTools));
  bool turned = false;
  const TopTools_ListOfShape lined = LinedUp(cleanArgs, cleanTools, turned);
  const TopoDS_Shape missing = LeftOut(hidden, first);
  if (!strained && missing.IsNull() && (!turned || kind == BooleanKind::Union))
    return first;
  const double body = VolumeOf(cleanArgs), tool = VolumeOf(cleanTools);
  // One left out takes its whole volume with it, so a point misjudged is told
  // apart from it.
  const bool leftOut = !missing.IsNull() && body + tool - VolumeOf({first}) >
                                                0.99 * VolumeOf({missing});
  if (!strained && !leftOut) {
    if (kind == BooleanKind::Union) return first;
    const double made = VolumeOf({first});
    if ((kind == BooleanKind::Cut ? body - made : made) > 1e-5 * body)
      return first;
  }

  auto addsUp = [&](const TopoDS_Shape& made, const TopoDS_Shape& other) {
    if (made.IsNull() || other.IsNull()) return false;
    const double sum = VolumeOf({made}) + VolumeOf({other});
    const double want = kind == BooleanKind::Union ? body + tool : body;
    return std::abs(sum - want) < 1e-5 * want;
  };
  const BooleanKind counterpart =
      kind == BooleanKind::Common ? BooleanKind::Cut : BooleanKind::Common;
  // Bodies that never met add up too, so sharing nothing is believed only
  // where no face had to be lined up.
  auto met = [&](const TopoDS_Shape& made, const TopoDS_Shape& other) {
    return VolumeOf({kind == BooleanKind::Common ? made : other}) > 1e-5 * body;
  };
  if (strained && !leftOut) {
    const TopoDS_Shape other =
        Built(counterpart, Copies(cleanArgs), Copies(cleanTools), fuzzy);
    if (addsUp(first, other) && (!turned || met(first, other))) return first;
  }
  auto tried = [&](const TopTools_ListOfShape& with, double fit) {
    const TopoDS_Shape made =
        Built(kind, Copies(cleanArgs), Copies(with), fit, look);
    const TopoDS_Shape other =
        Built(counterpart, Copies(cleanArgs), Copies(with), fit);
    if (CancelRequested() || !addsUp(made, other) ||
        (look ? !LeftOut(hidden, made).IsNull() : !met(made, other)) ||
        !BRepCheck_Analyzer(made).IsValid())
      return TopoDS_Shape();
    return made;
  };
  if (turned)
    if (const TopoDS_Shape made = tried(lined, fuzzy); !made.IsNull())
      return made;
  const std::vector<double> fits =
      leftOut ? std::vector<double>{1e-4, 3e-4, 3e-5, 1e-6}
              : std::vector<double>{1e-6, 1e-5, 1e-4};
  if (strained || leftOut)
    for (const double fit : fits) {
      if (CancelRequested()) break;
      if (const TopoDS_Shape made = tried(cleanTools, fit); !made.IsNull())
        return made;
    }
  return CancelRequested() || leftOut ? TopoDS_Shape() : first;
}

}  // namespace occ
