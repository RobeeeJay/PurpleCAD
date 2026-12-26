// What a boolean hands back, checked: OCC can call one done, with no error or
// warning, that removed the wrong part of a body.
#include "occ_core.h"
#include <BRepBuilderAPI_Copy.hxx>
#include <BRepBuilderAPI_Transform.hxx>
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

static TopoDS_Shape Built(BooleanKind kind, const TopTools_ListOfShape& args,
                          const TopTools_ListOfShape& tools, double fuzzy) {
  auto run = [&](auto&& op) {
    op.SetArguments(args);
    op.SetTools(tools);
    op.SetFuzzyValue(fuzzy);
    op.Build(CancelRange());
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

// A boolean whose volumes add up.  Where OCC places the line two faces cross
// on badly it covers the gap by growing a vertex: a drip stand's notch and an
// arm's screw recess came back with vertices 4 and 9.7 mm wide, valid solids
// both, one of them short of a whole lump.  A result like that, or one that
// says two bodies with a face in common never met, is measured against its
// counterpart (what is cut away and what is left make up the body), and where
// they don't add up, the tools are lined up with the body, then looser fits
// tried, until they do.  With none that does, the first result stands, as it
// always did.
TopoDS_Shape BalancedBoolean(BooleanKind kind, const TopTools_ListOfShape& args,
                             const TopTools_ListOfShape& tools, double fuzzy) {
  // OCC widens the tolerances of the bodies it is given, so a second try on
  // the same ones starts from the damage.  (Its own non-destructive mode
  // isn't the same operation: the arm's recess failed in it at every fit but
  // the loosest.)
  const TopTools_ListOfShape cleanArgs = Copies(args), cleanTools = Copies(tools);
  const TopoDS_Shape first = Built(kind, args, tools, fuzzy);
  if (first.IsNull() || CancelRequested()) return first;

  const double grown = LargestVertexTolerance({first});
  const bool strained =
      grown > 1e-2 && grown > 10 * std::max(LargestVertexTolerance(cleanArgs),
                                            LargestVertexTolerance(cleanTools));
  bool turned = false;
  const TopTools_ListOfShape lined = LinedUp(cleanArgs, cleanTools, turned);
  if (!strained && (!turned || kind == BooleanKind::Union)) return first;
  const double body = VolumeOf(cleanArgs), tool = VolumeOf(cleanTools);
  if (!strained) {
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
  if (strained) {
    const TopoDS_Shape other =
        Built(counterpart, Copies(cleanArgs), Copies(cleanTools), fuzzy);
    if (addsUp(first, other) && (!turned || met(first, other))) return first;
  }
  auto tried = [&](const TopTools_ListOfShape& with, double fit) {
    const TopoDS_Shape made = Built(kind, Copies(cleanArgs), Copies(with), fit);
    const TopoDS_Shape other =
        Built(counterpart, Copies(cleanArgs), Copies(with), fit);
    if (CancelRequested() || !addsUp(made, other) ||
        (kind != BooleanKind::Union && !met(made, other)) ||
        !BRepCheck_Analyzer(made).IsValid())
      return TopoDS_Shape();
    return made;
  };
  if (turned)
    if (const TopoDS_Shape made = tried(lined, fuzzy); !made.IsNull())
      return made;
  if (strained)
    for (const double fit : {1e-6, 1e-5, 1e-4}) {
      if (CancelRequested()) break;
      if (const TopoDS_Shape made = tried(cleanTools, fit); !made.IsNull())
        return made;
    }
  return CancelRequested() ? TopoDS_Shape() : first;
}

}  // namespace occ
