// Re-opening the sweep tools on a committed revolve, pipe or loft: each
// seeds a sweep session from the step's recipe for the Timeline's Edit or
// Retarget.  Split out of sweep.js, which re-exports them.

import { useStore } from "../../store";
import { MM_PER_UNIT } from "../sceneObjects.js";

// Open the rich Revolve editor (RevolveEditDialog): a sweep session seeded from
// the committed revolve's recipe, with `editing` set so the dialog drives it
// (params + re-pick profile/axis) while the original solid is hidden.  Confirm
// replaces the original in place (via the retarget commit path).
export function beginRevolveEdit(itemId, entryId) {
  const store = useStore.getState();
  const item = store.items.find((i) => i.id === itemId);
  const r = item?.regenerator;
  if (!r || r.kind !== "revolve") return;
  const p = r.source?.profile;
  store.setSweepSelectMode({
    kind: "revolve",
    editing: true,
    profile: profileSnapshot(p),
    axis: r.axis,
    secondProfile: null,
    params: {
      rotations: (r.angleRad ?? 2 * Math.PI) / (2 * Math.PI),
      offsetPerRotation: (r.offsetPerRotation ?? 0) * MM_PER_UNIT,
      prism: (r.prismSides ?? 0) >= 3,
      sides: r.prismSides >= 3 ? r.prismSides : 6,
    },
  });
  store.setSweepRetargetTarget({ itemId, entryId });
}

// Re-open the Pipe tool to retarget a committed pipe (re-pick the profile/path),
// seeded from its regenerator.  Mirrors beginRevolveEdit (minus the dialog).
export function beginPipeRetarget(itemId, entryId) {
  const store = useStore.getState();
  const item = store.items.find((i) => i.id === itemId);
  const r = item?.regenerator;
  if (!r || r.kind !== "pipe") return;
  const p = r.profileSource?.profile;
  store.setSweepSelectMode({
    kind: "pipe",
    profile: profileSnapshot(p),
    path: r.pathRef,
    axis: null,
    secondProfile: null,
    params: {
      twistTurns: r.twistTurns ?? 0,
      autoRotate: !!r.autoRotate,
      inPlace: !!r.inPlace,
    },
  });
  store.setSweepRetargetTarget({ itemId, entryId });
}

// A profile pick-snapshot reconstructed from a stored extrude source's profile.
const profileSnapshot = (p) =>
  p
    ? {
        sketchId: p.sketchId,
        profileCentroid: p.profileCentroid,
        polygon2D: p.polygon2D,
        holes: p.holes || [],
        curves2D: p.curves2D,
        position: p.position,
        rotation: p.rotation,
        normalWorld: p.normalWorld,
      }
    : null;

// Re-open the Loft tool to retarget a committed loft (re-pick both profiles),
// seeded from its regenerator.  Mirrors beginPipeRetarget.
export function beginLoftRetarget(itemId, entryId) {
  const store = useStore.getState();
  const item = store.items.find((i) => i.id === itemId);
  const r = item?.regenerator;
  if (!r || r.kind !== "loft") return;
  store.setSweepSelectMode({
    kind: "loft",
    profile: profileSnapshot(r.profileSource?.profile),
    secondProfile: profileSnapshot(r.secondProfileSource?.profile),
    path: null,
    axis: null,
    params: {},
  });
  store.setSweepRetargetTarget({ itemId, entryId });
}
