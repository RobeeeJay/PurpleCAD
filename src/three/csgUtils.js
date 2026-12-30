import {
  polyContainsPoint,
  polyCentroid,
  polyAreaCentroid,
  polyArea,
  profileAnchor,
} from "./sceneObjects/polygonUtil.js";
import {
  loopShapesKey,
  regionsWithShapes,
  regionsForProfile,
  withWinding,
} from "./sceneObjects/closedLoops.js";

// A vector turned by XYZ Euler angles (THREE's 'XYZ' order), with
// occ-bridge.cjs's arithmetic to the last bit.  THREE's applyEuler goes through
// a quaternion and rounds differently, by up to 3e-14, and OCC's mesher
// settles ties on less than that: placed that way, the same body triangulated
// differently under vitest and in the app.
export function applyEulerXYZ(vx, vy, vz, rx, ry, rz) {
  const a = Math.cos(rx),
    b = Math.sin(rx),
    c = Math.cos(ry),
    d = Math.sin(ry),
    e = Math.cos(rz),
    f = Math.sin(rz);
  const ae = a * e,
    af = a * f,
    be = b * e,
    bf = b * f;
  return {
    x: c * e * vx + -c * f * vy + d * vz,
    y: (af + be * d) * vx + (ae - bf * d) * vy + -b * c * vz,
    z: (bf - ae * d) * vx + (be + af * d) * vy + a * c * vz,
  };
}

// Its inverse (the transpose): a world vector back into the rotated frame.
export function applyInverseEulerXYZ(vx, vy, vz, rx, ry, rz) {
  const a = Math.cos(rx),
    b = Math.sin(rx),
    c = Math.cos(ry),
    d = Math.sin(ry),
    e = Math.cos(rz),
    f = Math.sin(rz);
  const ae = a * e,
    af = a * f,
    be = b * e,
    bf = b * f;
  return {
    x: c * e * vx + (af + be * d) * vy + (bf - ae * d) * vz,
    y: -c * f * vx + (ae - bf * d) * vy + (be + af * d) * vz,
    z: d * vx + -b * c * vy + a * c * vz,
  };
}

// World-space transform for placing a CSG input.  Extruded items keep
// their original centroid-offset behaviour so the solid sits on the sketch
// plane rather than at the sketch origin.
export function buildBrushTransform(item) {
  const r = item.rotation || { x: 0, y: 0, z: 0 };
  // Full per-axis scale (in the shape's local frame) so a non-uniformly
  // stretched body rebuilds at its visible size for CSG/split/export, not just
  // its scale.x.  Callers apply it before the rotation, matching the mesh's
  // T·R·S order.
  const sc = item.scale || {};
  const s = { x: sc.x ?? 1, y: sc.y ?? 1, z: sc.z ?? 1 };

  if (item.type === "extrude" && item.profile?.polygon2D?.length >= 3) {
    const poly = item.profile.polygon2D;
    // Area centroid (not the vertex mean) so a re-tessellated curve doesn't shift
    // the pivot — must match the centring in occOps.js makeExtrude.  The offset
    // is UNSCALED: the renderer adds it via mesh.position, which mesh.scale does
    // not touch (only the geometry scales, about this centroid).
    const c = polyAreaCentroid(poly);
    const offset = applyEulerXYZ(c.x, c.y, 0, r.x || 0, r.y || 0, r.z || 0);
    const base = item.position || { x: 0, y: 0, z: 0 };
    return {
      position: {
        x: base.x + offset.x,
        y: base.y + offset.y,
        z: base.z + offset.z,
      },
      rotation: r,
      scale: s,
    };
  }

  return {
    position: item.position || { x: 0, y: 2, z: 0 },
    rotation: r,
    scale: s,
  };
}

// Compute the chamfered-shape's centroid offset in the source's local
// frame.  New chamfers store this on regenerator.centerOffset at create/
// regen time; for legacy items without it, derive it from item.position
// and the source's brushPos so older saved scenes still work.
export function chamferCenterOffset(regenerator, item) {
  if (regenerator.centerOffset) {
    const { cx, cy, cz } = regenerator.centerOffset;
    return { x: cx, y: cy, z: cz };
  }
  if (!regenerator.source || !item?.position) return null;
  const sourceBrush = buildBrushTransform(regenerator.source).position;
  const dx = item.position.x - sourceBrush.x;
  const dy = item.position.y - sourceBrush.y;
  const dz = item.position.z - sourceBrush.z;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9 && Math.abs(dz) < 1e-9) {
    return { x: 0, y: 0, z: 0 };
  }
  const rot = regenerator.source.rotation || { x: 0, y: 0, z: 0 };
  return applyInverseEulerXYZ(dx, dy, dz, rot.x || 0, rot.y || 0, rot.z || 0);
}

// The ops that work on their body as drawn (`regenerator.drawnScale`): its
// scale built into the shape they bevel, offset or drill, so a 1 mm chamfer
// is 1 mm on screen rather than stretched with the body afterwards.  Their
// result is drawn at scale 1.
export const DRAWN_SCALE_KINDS = new Set([
  "chamfer",
  "pushpull",
  "shell",
  "draft",
  "deleteFaces",
  "hole",
]);
export const UNIT_SCALE = Object.freeze({ x: 1, y: 1, z: 1 });

// A body's scale, or null when it is 1 on every axis.
export function stretchOf(item) {
  const s = item?.scale;
  if (!s) return null;
  const x = s.x ?? 1;
  const y = s.y ?? 1;
  const z = s.z ?? 1;
  return Math.abs(x - 1) < 1e-9 &&
    Math.abs(y - 1) < 1e-9 &&
    Math.abs(z - 1) < 1e-9
    ? null
    : { x, y, z };
}

// A selection picked on a body's mesh (its unscaled local frame) carried onto
// the body as drawn, stretched by `s`: points stretch with it, normals by the
// inverse so a face's normal stays square to the stretched face.  `back`
// carries one the other way.
export function stretchSelection(sel, s, back = false) {
  if (!sel || !s) return sel;
  const k = back ? [1 / s.x, 1 / s.y, 1 / s.z] : [s.x, s.y, s.z];
  const pt = (x, y, z) => [x * k[0], y * k[1], z * k[2]];
  const dir = (x, y, z) => {
    const v = [x / k[0], y / k[1], z / k[2]];
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return v.map((c) => c / len);
  };
  const face = (f) => {
    const out = { ...f };
    if (f.nx != null) [out.nx, out.ny, out.nz] = dir(f.nx, f.ny, f.nz);
    if (f.cx != null) [out.cx, out.cy, out.cz] = pt(f.cx, f.cy, f.cz);
    return out;
  };
  const edge = (e) => {
    const out = { ...e };
    [out.ax, out.ay, out.az] = pt(e.ax, e.ay, e.az);
    [out.bx, out.by, out.bz] = pt(e.bx, e.by, e.bz);
    if (Array.isArray(e.n1)) out.n1 = dir(...e.n1);
    if (Array.isArray(e.n2)) out.n2 = dir(...e.n2);
    // The way the edge runs stretches as the edge does, unlike a normal.
    if (Array.isArray(e.dir)) {
      const t = pt(...e.dir);
      const len = Math.hypot(t[0], t[1], t[2]) || 1;
      out.dir = t.map((c) => c / len);
    }
    return out;
  };
  return {
    ...sel,
    ...(sel.edges ? { edges: sel.edges.map(edge) } : null),
    ...(sel.faces ? { faces: sel.faces.map(face) } : null),
  };
}

// A face pick on its own (a draft's neutral face), carried the same way.
export function stretchFace(f, s, back = false) {
  return f && s ? stretchSelection({ faces: [f] }, s, back).faces[0] : f;
}

// A hole carried onto the body as drawn: its entry point stretches, and it is
// still drilled square to the face it was picked on.
export function stretchHole(hole, s) {
  if (!hole || !s) return hole;
  const f = stretchFace(
    {
      cx: hole.point.x,
      cy: hole.point.y,
      cz: hole.point.z,
      nx: hole.dir.x,
      ny: hole.dir.y,
      nz: hole.dir.z,
    },
    s,
  );
  return {
    ...hole,
    point: { x: f.cx, y: f.cy, z: f.cz },
    dir: { x: f.nx, y: f.ny, z: f.nz },
  };
}

// The regions among some of a sketch's shapes alone, numbered as in the whole
// sketch.  A sketch dense enough that the region finder stops enumerating
// cycles (closedLoops.js#MAX_ENUMERATED_CYCLES) offers only its smallest
// regions, so several of them together -- one Fusion loft section -- are no
// region of it; among just the shapes that bound them they are.  Null when an
// index no longer names a shape.
export function regionsAmong(shapes, indices, curveSegments, precision) {
  if (indices.some((i) => !shapes[i])) return null;
  const back = (ids) =>
    [...new Set(ids.map((k) => indices[k]))].sort((a, b) => a - b);
  return regionsWithShapes(
    indices.map((i) => shapes[i]),
    curveSegments,
    precision,
  ).map((r) => ({
    ...r,
    shapeIndices: r.shapeIndices.map((k) => indices[k]),
    loopShapes: {
      outer: back(r.loopShapes.outer),
      holes: r.loopShapes.holes
        .map(back)
        .sort((a, b) => String(a).localeCompare(String(b))),
    },
  }));
}

// Re-derive an extrude's profile polygon from its CURRENT sketch geometry (at
// the given curve precision) so OCC shapes used for CSG / chamfer / cut reflect
// live sketch edits — not the polygon captured when the extrude was created.
// `precision` null means preview tessellation (curve segments only).
export function extrudeWithLivePolygon(item, allItems, precision) {
  const profile = item.profile;
  if (!profile || profile.sketchId == null) return item;
  const sketch = allItems.find((i) => i.id === profile.sketchId);
  if (!sketch || !Array.isArray(sketch.shapes) || sketch.shapes.length === 0)
    return item;
  // A profile found among some of the sketch's shapes (regionsAmong) is looked
  // for there again, while its outline is still there to find; in the whole
  // sketch only its pieces are regions, and the anchor would pick one.
  const among =
    profile.withinShapes &&
    regionsAmong(sketch.shapes, profile.withinShapes, 32, precision);
  const key = loopShapesKey(profile.loopShapes);
  const regions = among?.some((g) => loopShapesKey(g.loopShapes) === key)
    ? among
    : regionsWithShapes(sketch.shapes, 32, precision);
  // Narrowed to the profile's OWN sketch shape where it names one: a cog or a
  // text glyph keeps its shape index, and an op's FROZEN source carries an
  // outline and an anchor that are both stale together once that shape has
  // moved, so geometry alone cannot tell it from a shape drawn where it used
  // to be.
  const allEntries = regionsForProfile(regions, profile);
  if (allEntries.length === 0) return item;
  // A stale click anchor (one no longer inside its own polygon) must not be
  // containment-tested: a shape drawn later over that point steals the profile
  // — a second cog in the sketch moved the first cog's extrude onto it.
  const { pc, inside } = profileAnchor(profile);
  const storedArea = polyArea(profile.polygon2D);
  let match = allEntries[0];
  if (pc) {
    const containing = inside
      ? allEntries.filter((g) => polyContainsPoint(g.polygon, pc))
      : [];
    let pool = containing.length > 0 ? containing : allEntries;
    // A ring's inner loop shows up BOTH as the outer entry's hole AND as a
    // spurious standalone disc entry with the SAME centroid — so the distance
    // test below can't tell them apart and the area tiebreak (against the stale
    // stored area) can pick the disc after a resize, collapsing the ring to a
    // solid inner cylinder.  When the stored profile was a ring (had holes),
    // keep only entries that also have holes, dropping the disc.
    const storedHasHoles = (profile.holes || []).some((h) => h.length >= 3);
    if (storedHasHoles) {
      const withHoles = pool.filter((g) =>
        (g.holes || []).some((h) => h.length >= 3),
      );
      if (withHoles.length > 0) pool = withHoles;
    }
    // Rank by spatial distance from the anchor first, area only as a
    // tiebreaker.  Area-alone fallback once mismatched a glyph whose centroid
    // (in its counter) stopped landing inside its own re-simplified loop to a
    // same-area letter elsewhere in the word — collapsing the real one.
    // Concentric shapes come out of the solver a hair apart, so within 1 um
    // they are as near as each other: rounding once chose the ring.
    const kSameDistance = 1e-4;
    const dist = (g) => {
      const c = polyCentroid(g.polygon);
      return Math.hypot(c.x - pc.x, c.y - pc.y);
    };
    match = pool.reduce((best, g) => {
      const dg = dist(g),
        db = dist(best);
      if (Math.abs(dg - db) > kSameDistance) return dg < db ? g : best;
      const ag = Math.abs(polyArea(g.polygon) - storedArea);
      const ab = Math.abs(polyArea(best.polygon) - storedArea);
      return ag < ab ? g : best;
    });
  }
  if (!match || match.polygon.length < 3) return item;
  return Object.assign({}, item, {
    profile: Object.assign({}, profile, {
      polygon2D: match.polygon,
      holes: match.holes.filter((h) => h.length >= 3),
      // Re-derived WITH the polygon: runs index its vertices.  A profile
      // from before exact curves (undefined) or pinned to its facets (null)
      // keeps that, so its body stays the faceted one its saved features were
      // picked on.
      curves2D: profile.curves2D ? match.curves : profile.curves2D,
    }),
  });
}

// How far a set of host solids extends along a cut's profile normal, measured
// from the sketch origin — i.e. the signed distance to the host's FAR (top)
// face along the extrude direction.  An extrude cut anchored to that face
// re-derives its startOffset from this each regen, so the cut tracks the face
// as the body resizes instead of floating off it.  Returns null when no host
// carries geometry.  Host rotation is assumed axis-aligned (extrudeUnion /
// extrudeCut bodies are built axis-aligned), so only its position is applied.
export function hostFaceExtentAlongNormal(hosts, normal, origin) {
  let top = -Infinity;
  for (const h of hosts || []) {
    const p = h?.geometryData?.positions;
    if (!p?.length) continue;
    const pos = h.position || { x: 0, y: 0, z: 0 };
    for (let i = 0; i < p.length; i += 3) {
      const d =
        (p[i] + pos.x - origin.x) * normal.x +
        (p[i + 1] + pos.y - origin.y) * normal.y +
        (p[i + 2] + pos.z - origin.z) * normal.z;
      if (d > top) top = d;
    }
  }
  return top === -Infinity ? null : top;
}

// How far an offset cut starts from its hosts' face along the cut normal:
// regenerateExtrudeUnion re-anchors it to the live face plus this each
// rebuild.  0 for a cut from the sketch plane, which is never re-anchored.
export function cutStartInsetFor(hosts, extrudeDefs) {
  const def = extrudeDefs.find((d) => (d.startOffset || 0) !== 0);
  const ref = def?.profile;
  if (!ref?.normalWorld || !ref.position) return 0;
  const top = hostFaceExtentAlongNormal(hosts, ref.normalWorld, ref.position);
  return top == null ? 0 : def.startOffset - top;
}

// Re-derive every extrude profile in an item AND, recursively, in a chamfer/
// bevel source's nested source — so the live sketch geometry feeds the OCC
// shape (the Electron bridge can't import this ESM helper and otherwise builds
// from the stored polygon).  extrudeWithLivePolygon alone only touches the top
// item; a chained op (bevel on a chamfer) keeps a stale nested extrude, which
// the bridge then builds at the old size — shifting the object.
export function withLivePolygons(item, allItems, precision) {
  if (!item) return item;
  if (item.type === "extrude") {
    return extrudeWithLivePolygon(item, allItems, precision);
  }
  const r = item.regenerator;
  if (item.type === "csg" && r) {
    let next = r;
    // Chamfer/bevel etc. carry a single nested `source`.
    if (r.source) {
      const src = withLivePolygons(r.source, allItems, precision);
      if (src !== r.source) next = { ...next, source: src };
    }
    // A fused extrude (extrudeUnion / extrudeCut) carries its prism recipes in
    // `extrudeDefs`.  When such a body is used as a HOST/input (e.g. an extrude
    // cut's target), the Electron bridge rebuilds it from these defs' baked
    // polygon2D — so they must be re-derived at the CURRENT precision too, or
    // the host reverts to the resolution the polygons were frozen at while the
    // same body shown standalone (whose defs ARE re-derived per-def) is finer.
    if (Array.isArray(r.extrudeDefs)) {
      const defs = r.extrudeDefs.map((d) =>
        withLivePolygons(d, allItems, precision),
      );
      if (defs.some((d, i) => d !== r.extrudeDefs[i]))
        next = { ...next, extrudeDefs: defs };
    }
    if (next !== r) return { ...item, regenerator: next };
  }
  return item;
}

// A chamfered SIDE face of an extrude is the wall grown from one polygon edge.
// When the sketch is edited, that edge — and so the face's outward normal and
// centroid — move.  The face selection stored at chamfer time still carries the
// OLD normal/centroid, so OCC can't find the face on the rebuilt shape: the
// chamfer fails and the object keeps its stale pre-edit geometry.  Re-map each
// side-face selection onto the matching edge of the LIVE polygon (paired by
// index, the old edge nearest the stored centroid), so the chamfer tracks the
// sketch.  Top/bottom faces (Z normals) don't move and are left untouched; if
// the polygon's vertex count changed there's no index correspondence, so the
// selection is left as-is (the caller's graceful fallback then applies).
export function remapExtrudeFaceSelections(subGeo, oldSource, newSource) {
  const faces = subGeo?.faces || [];
  if (faces.length === 0) return subGeo;
  if (oldSource?.type !== "extrude" || newSource?.type !== "extrude")
    return subGeo;
  const oldRaw = oldSource.profile?.polygon2D;
  const newRaw = newSource.profile?.polygon2D;
  if (!Array.isArray(oldRaw) || !Array.isArray(newRaw)) return subGeo;
  if (oldRaw.length !== newRaw.length || oldRaw.length < 3) return subGeo;
  // Match the winding makeExtrude uses (CCW) so the computed normals and the
  // edge indices agree with the OCC shape.
  const oldPoly = withWinding(oldRaw, true);
  const newPoly = withWinding(newRaw, true);
  const oldC = polyCentroid(oldPoly);
  const newC = polyCentroid(newPoly);
  const n = oldPoly.length;
  const mid = (poly, i) => {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  // Outward normal of edge i, oriented away from the polygon centroid.
  const outward = (poly, c, i) => {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    let nx = b.y - a.y,
      ny = -(b.x - a.x);
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    const m = mid(poly, i);
    if ((m.x - c.x) * nx + (m.y - c.y) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    return { nx, ny };
  };
  let changed = false;
  const mapped = faces.map((f) => {
    if (Math.abs(f.nz ?? 0) >= 0.9) return f; // top / bottom: unaffected
    // Which old edge did this face come from?  Prefer the stored centroid (in
    // the same local frame), else the stored normal direction.
    let bestI = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      let d;
      if (f.cx != null) {
        const m = mid(oldPoly, i);
        d = Math.hypot(m.x - oldC.x - f.cx, m.y - oldC.y - f.cy);
      } else {
        const on = outward(oldPoly, oldC, i);
        d = Math.hypot(on.nx - f.nx, on.ny - f.ny);
      }
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    if (bestI < 0) return f;
    const on = outward(newPoly, newC, bestI);
    const m = mid(newPoly, bestI);
    changed = true;
    return {
      ...f,
      nx: on.nx,
      ny: on.ny,
      nz: 0,
      ...(f.cx != null ? { cx: m.x - newC.x, cy: m.y - newC.y } : null),
    };
  });
  return changed ? { ...subGeo, faces: mapped } : subGeo;
}

// The chamfer/bevel source is a snapshot with its extrude depth baked in.
// withLivePolygons re-derives the profile but not the depth, so push the live
// depth down to the (possibly nested) extrude source — otherwise a depth edit
// rebuilds the op at the old height.
export function withLiveDepth(src, depth) {
  if (!src || depth === undefined) return src;
  if (src.type === "extrude")
    return src.depth === depth ? src : { ...src, depth };
  if (src.regenerator?.source) {
    const inner = withLiveDepth(src.regenerator.source, depth);
    return inner === src.regenerator.source
      ? src
      : { ...src, regenerator: { ...src.regenerator, source: inner } };
  }
  return src;
}

const addDelta = (pos, delta) => ({
  x: (pos?.x || 0) + delta.x,
  y: (pos?.y || 0) + delta.y,
  z: (pos?.z || 0) + delta.z,
});

// Retargeting an extrude that anchors a union (buildItemShapeLocal's boolean
// branch re-localises by `regenerator.originalCenter || item.position`, and
// performCsg anchors a fresh union on its FIRST input's brush position) moves
// that anchor by `delta` — the change in the retargeted extrude's
// buildBrushTransform position.  Without updating the frozen anchor, the
// anchor input's own geometry shifts inside the union's local frame, dragging
// any chamfer/fillet `subGeo` selections (and the rendered result) off the
// shape.  Shift `originalCenter` by the same delta so the anchor input's local
// geometry — and selections on it — stay put; with that, the union/chamfer's
// LOCAL geometry is unchanged and the whole result simply translates by
// `delta` in world space, so `position` shifts by `delta` too.  Recurses into
// a chamfer/bevel's nested `source` (chained ops keep their own copy of the
// union snapshot) and propagates the position shift outward through wrappers.
export function shiftUnionAnchorForRetarget(item, extrudeId, delta) {
  if (!item?.regenerator) return item;
  const r = item.regenerator;
  let shifted = r.kind === "boolean" && r.inputIds?.[0] === extrudeId;

  let newSource = r.source;
  if (r.source) {
    newSource = shiftUnionAnchorForRetarget(r.source, extrudeId, delta);
    if (newSource !== r.source) shifted = true;
  }
  if (!shifted) return item;

  return {
    ...item,
    position: addDelta(item.position, delta),
    regenerator: {
      ...r,
      ...(r.kind === "boolean" && r.inputIds?.[0] === extrudeId
        ? {
            originalCenter: addDelta(r.originalCenter || item.position, delta),
          }
        : null),
      ...(newSource !== r.source ? { source: newSource } : null),
      regeneratedAt: "dirty",
    },
  };
}

// A 3D pattern's arguments from its recipe.  A mirror, or a circular pattern
// without a baked axis, is defined by a Plane object, so its frame is read
// from the live items: origin, and normal or axis.  Null when that Plane is
// gone.
export function patternParams(r, items) {
  if (r.patternType === "copy") return {};
  if (r.patternType === "rectangular") {
    const { countX, countY, countZ, dx, dy, dz } = r;
    return { countX, countY, countZ, dx, dy, dz };
  }
  const { count, angleRad, axialOffset } = r;
  if (r.patternType === "circular" && r.axisOrigin && r.axisDir)
    return {
      origin: r.axisOrigin,
      axis: r.axisDir,
      count,
      angleRad,
      axialOffset,
    };
  const plane = (items || []).find((i) => i.id === r.planeId);
  if (!plane) return null;
  const rot = plane.rotation || { x: 0, y: 0, z: 0 };
  const origin = plane.position || { x: 0, y: 0, z: 0 };
  const normal = applyEulerXYZ(0, 0, 1, rot.x || 0, rot.y || 0, rot.z || 0);
  if (r.patternType === "mirror") return { origin, normal };
  return { origin, axis: normal, count, angleRad };
}
