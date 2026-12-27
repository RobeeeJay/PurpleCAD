"""Tests for the fillet blocks of PurpleCADRuleProbe, without Fusion.

The stand-in for Fusion's solid builder answers whether a point is inside, so
where the script puts and turns each block is checked by the angle of material
round every edge it means to fillet.  Whether the real API behaves like the
stand-in is only known from a run in Fusion.

    PYTHONDONTWRITEBYTECODE=1 python3 tools/fusion-probe/test_fillet_probe.py
"""
import importlib.util
import json
import math
import os
import random
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True


class Vec:
    def __init__(self, x, y, z):
        self.x, self.y, self.z = x, y, z

    def asArray(self):
        return (self.x, self.y, self.z)

    def distanceTo(self, o):
        return math.dist(self.asArray(), o.asArray())


def dot(a, b):
    return sum(i * j for i, j in zip(a, b))


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0])


class Solid:
    def __init__(self, inside):
        self.inside = inside


class Manager:
    def createBox(self, box):
        mid, u, v, sizes = box
        axes = (u, v, cross(u, v))

        def inside(p):
            rel = [a - b for a, b in zip(p, mid)]
            return all(abs(dot(rel, a)) < s / 2 for a, s in zip(axes, sizes))
        return Solid(inside)

    def createCylinderOrCone(self, a, r, b, r2):
        a, b = a.asArray(), b.asArray()
        along = [j - i for i, j in zip(a, b)]
        length = math.sqrt(dot(along, along))
        along = [v / length for v in along]

        def inside(p):
            rel = [i - j for i, j in zip(p, a)]
            h = dot(rel, along)
            return 0 < h < length and dot(rel, rel) - h * h < r * r
        return Solid(inside)

    def booleanOperation(self, body, tool, how):
        was, also = body.inside, tool.inside
        body.inside = (lambda p: was(p) or also(p)) if how == "union" \
            else (lambda p: was(p) and not also(p))
        return True


def install_adsk():
    adsk = types.ModuleType("adsk")
    core = types.ModuleType("adsk.core")
    fusion = types.ModuleType("adsk.fusion")
    vec = types.SimpleNamespace(create=lambda x, y, z: Vec(x, y, z))
    core.Point3D = core.Vector3D = vec
    core.OrientedBoundingBox3D = types.SimpleNamespace(
        create=lambda mid, u, v, *size: (
            mid.asArray(), u.asArray(), v.asArray(), size))
    core.ObjectCollection = types.SimpleNamespace(
        create=lambda: types.SimpleNamespace(add=lambda e: None))
    core.ValueInput = types.SimpleNamespace(createByReal=lambda v: v)
    core.DocumentTypes = types.SimpleNamespace(FusionDesignDocumentType=0)
    fusion.DesignTypes = types.SimpleNamespace(ParametricDesignType=1)
    fusion.Design = types.SimpleNamespace(cast=lambda d: d)
    fusion.BooleanTypes = types.SimpleNamespace(
        UnionBooleanType="union", DifferenceBooleanType="difference")
    fusion.TemporaryBRepManager = types.SimpleNamespace(get=Manager)
    adsk.core, adsk.fusion = core, fusion
    adsk.doEvents = lambda: None
    sys.modules.update({"adsk": adsk, "adsk.core": core, "adsk.fusion": fusion})


install_adsk()
spec = importlib.util.spec_from_file_location(
    "fillet_probe_under_test",
    os.path.join(HERE, "PurpleCADRuleProbe", "fillet_probe.py"))
fp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fp)
with open(fp.CASES) as f:
    BLOCKS = json.load(f)["blocks"]


def share_inside(solid, p, n=6000):
    rng = random.Random(1)
    hits = 0
    for _ in range(n):
        d = [rng.gauss(0, 1) for _ in range(3)]
        k = 0.01 / math.sqrt(dot(d, d))
        hits += solid.inside([a + k * b for a, b in zip(p, d)])
    return hits / n


class Blocks(unittest.TestCase):
    def test_every_edge_has_the_material_round_it_that_the_case_says(self):
        for record in fp.cases(BLOCKS):
            block = next(b for b in BLOCKS if b["name"] == record["block"])
            if "sum" not in block:
                continue
            solid = fp.make_block(Manager(), block, record["at"], record["angle"])
            turn = fp.degrees(block["sum"].get("turn", 90), record["angle"])
            want = (180 + block["sum"]["sign"] * turn) / 360
            for p in block["stages"][0][0]["picks"]:
                got = share_inside(solid, fp.point(p, record["at"]).asArray())
                self.assertAlmostEqual(
                    got, want, delta=0.025,
                    msg="{}: {:.3f} of a ball round the pick is material, "
                        "not {:.3f}".format(record["name"], got, want))

    def test_blocks_keep_to_their_own_place_on_the_grid(self):
        records = fp.cases(BLOCKS)
        self.assertEqual(len({r["name"] for r in records}), len(records))
        for i, r in enumerate(records):
            block = next(b for b in BLOCKS if b["name"] == r["block"])
            added = [op for op in block["ops"] if op[0] == "add"]
            pad = [op[4] if op[1] == "cylinder" else 0 for op in added]
            box = types.SimpleNamespace()
            ends = [(min, "minPoint", -1), (max, "maxPoint", 1)]
            for pick, name, sign in ends:
                setattr(box, name, fp.point([
                    pick(pick(op[2][k], op[3][k]) + sign * g
                         for op, g in zip(added, pad)) for k in range(3)
                ], r["at"]))
            body = types.SimpleNamespace(boundingBox=box)
            self.assertEqual(fp.cell(body), i, r["name"])


class Edge:
    """A straight edge along x, or a whole circle about the origin."""
    def __init__(self, a, b=None, radius=None):
        self.a, self.b, self.r = a, b, radius
        self.startVertex, self.endVertex = (0, 0) if radius else (0, 1)
        self.geometry = types.SimpleNamespace(**(
            {"radius": radius, "center": Vec(*a), "normal": Vec(0, 0, -1)}
            if radius else {}))
        self.evaluator = self

    def getParameterExtents(self):
        return True, 0, 2 * math.pi if self.r else self.b[0] - self.a[0]

    def getParameterAtPoint(self, p):
        # A circle running the other way round answers off its own extents, as
        # Fusion did for a blind hole's floor.
        return True, 1e3 if self.r else p.x - self.a[0]

    def getPointAtParameter(self, t):
        if self.r:
            return True, Vec(self.r * math.cos(t), self.r * math.sin(t), self.a[2])
        return True, Vec(self.a[0] + t, self.a[1], self.a[2])


class Picks(unittest.TestCase):
    def body(self, *edges):
        return types.SimpleNamespace(edges=edges)

    def test_a_pick_past_an_edges_end_does_not_take_it(self):
        near, far = Edge((0, 0, 1), (1, 0, 1)), Edge((1, 0, 1), (2, 0, 1))
        got = fp.edge_at(self.body(near, far), Vec(1.6, 0, 1))
        self.assertIs(got, far)

    def test_a_circle_is_found_whichever_way_round_it_runs(self):
        rim = Edge((0, 0, 1), radius=0.5)
        other = Edge((0, 0, 0.4), radius=0.5)
        self.assertIs(fp.edge_at(self.body(other, rim), Vec(0.3, -0.4, 1)), rim)

    def test_a_pick_on_no_edge_is_an_error_not_a_guess(self):
        with self.assertRaises(LookupError):
            fp.edge_at(self.body(Edge((0, 0, 1), (1, 0, 1))), Vec(0.5, 0.1, 1))


class Refusals(unittest.TestCase):
    def record(self, fail_at):
        calls = []

        def add(inp):
            calls.append(1)
            if len(calls) == fail_at:
                raise RuntimeError("3 : the fillet could not be made")
            return types.SimpleNamespace(
                name="", healthState=0, errorOrWarningMessage="")
        feats = types.SimpleNamespace(
            createInput=lambda: types.SimpleNamespace(
                edgeSetInputs=types.SimpleNamespace(
                    addConstantRadiusEdgeSet=lambda *a: None)),
            add=add)
        root = types.SimpleNamespace(
            features=types.SimpleNamespace(filletFeatures=feats))
        body = types.SimpleNamespace(
            volume=1.0, edges=[Edge((0, 0, 1), (2, 0, 1))])
        probe = types.SimpleNamespace(
            attempt=lambda out, key, fn: out.__setitem__(key, fn()))
        block = {"stages": [[{"picks": [[10, 0, 10]], "r": 1}],
                            [{"picks": [[10, 0, 10]]}]]}
        record = {"name": "x", "radius": 2, "at": [0, 0, 0]}
        fp.round_off(probe, root, body, block, record)
        return record["stages"]

    def test_a_refusal_is_recorded_in_fusions_words_and_ends_the_case(self):
        first = self.record(fail_at=1)
        self.assertEqual(len(first), 1)
        self.assertIn("could not be made", first[0]["refused"])
        second = self.record(fail_at=2)
        self.assertEqual(second[0]["volume"], 1.0)
        self.assertIn("could not be made", second[1]["refused"])


if __name__ == "__main__":
    unittest.main()
