// Which way up, and which side out, a text's letters stand in the box Fusion
// gives for them.  The box and the angle of its first line fit a text four
// ways: as it reads, turned half round, and each of those as a mirror image.
// Fusion says no more in most dumps, but gives the ends of the curves the
// letters are drawn with (probe version 15), and only one of the four puts
// ours under them.
//
// A text on the far side of its sketch is a mirror image in it, and runs that
// way when extruded: a bottle stopper's lettering, a yoghurt lid's and a sign's
// were all three cut into the body a positive distance against their sketch's
// normal.  Fusion's horizontal or vertical flip turns such a text back, so one
// that is flipped and reads plainly is on the far side too.

// How much better a pose has to fit than the box's own: a letter this font
// hasn't got fits none of the four.  And how near the box's own has to be, as
// a part of the letters' height, to be left alone: "III" fits all four.
const BETTER = 0.5;
const FITS = 1e-3;

export function letterPose(t, loops) {
  const pts = loops.flat();
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const ink = {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    y0: Math.min(...ys),
    y1: Math.max(...ys),
  };
  const [cos, sin] = [Math.cos(t.angle), Math.sin(t.angle)];
  const middle = {
    x: t.position[0] + (cos * t.w - sin * t.h) / 2,
    y: t.position[1] + (sin * t.w + cos * t.h) / 2,
  };
  const pose = (turn, mirror) => {
    const [c, s] = [cos * turn, sin * turn];
    const m = mirror ? -1 : 1;
    // A point of the level text, to where the pose puts it in the sketch.
    const at = (p) => {
      const a = p.x - (ink.x0 + ink.x1) / 2;
      const b = m * (p.y - (ink.y0 + ink.y1) / 2);
      return { x: middle.x + c * a - s * b, y: middle.y + s * a + c * b };
    };
    return { ink, at, mirror };
  };
  const plain = pose(1, false);
  if (!t.outline?.length) return plain;
  const misfit = (p) =>
    meanGap(
      t.outline,
      loops.map((l) => l.map(p.at)),
    );
  let best = plain;
  let least = misfit(plain);
  if (least < FITS * t.h) return plain;
  for (const other of [pose(-1, false), pose(1, true), pose(-1, true)]) {
    const gap = misfit(other);
    if (gap < least * BETTER) [best, least] = [other, gap];
  }
  return best;
}

// The mean distance from the ends of Fusion's curves to our loops.
function meanGap(outline, loops) {
  let sum = 0;
  for (const [, x, y] of outline) {
    let nearest = Infinity;
    for (const loop of loops)
      for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
        const [a, b] = [loop[j], loop[i]];
        const [dx, dy] = [b.x - a.x, b.y - a.y];
        const k = Math.max(
          0,
          Math.min(
            1,
            ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1),
          ),
        );
        nearest = Math.min(
          nearest,
          Math.hypot(x - a.x - k * dx, y - a.y - k * dy),
        );
      }
    sum += nearest;
  }
  return sum / outline.length;
}
