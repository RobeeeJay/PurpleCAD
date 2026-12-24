// Which name each body of one extrude gets.  Fusion lists the names without
// saying which profile made each, so the wrong pairing builds the right shapes
// under each other's names, and every later step works on the wrong body.

import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { nameNewBodies } from "../newBodyNames.js";

const at = (x) => new THREE.Vector3(x, 0, 0);
const volumes = (v) =>
  Object.entries(v).map(([name, volume]) => ({ name, volume }));

describe("naming the bodies one extrude makes", () => {
  // Afterwards the plate is cut down to the tab's old size, beside it.
  const later = {
    volumes: { Tab: 9, Plate: 1 },
    centres: { Tab: [10, 0, 0], Plate: [0, 0, 0] },
  };
  const made = [
    { volume: 1, centre: at(0) },
    { volume: 5, centre: at(10) },
  ];

  it("goes by their volumes just after the step, not by what they became", () => {
    const measured = volumes({ Plate: 5.01, Tab: 1 });
    expect(
      nameNewBodies(["Plate", "Tab"], made, { ...later, measured }),
    ).toEqual(["Tab", "Plate"]);
  });

  it("tells bodies of one size apart by where they end up", () => {
    const three = [
      { volume: 2, centre: at(10) },
      { volume: 5, centre: at(0) },
      { volume: 2, centre: at(-10) },
    ];
    const measured = volumes({ Left: 2, Right: 2, Big: 5 });
    const centres = { Left: [-9, 0, 0], Right: [9, 0, 0], Big: [10, 0, 0] };
    expect(
      nameNewBodies(["Left", "Right", "Big"], three, {
        volumes: {},
        centres,
        measured,
      }),
    ).toEqual(["Right", "Big", "Left"]);
  });

  it("goes by the finished bodies where the dump has no such volumes, or they don't fit", () => {
    const byEnd = ["Plate", "Tab"];
    expect(nameNewBodies(["Plate", "Tab"], made, later)).toEqual(byEnd);
    const measured = volumes({ Plate: 50, Tab: 1 });
    expect(
      nameNewBodies(["Plate", "Tab"], made, { ...later, measured }),
    ).toEqual(byEnd);
  });
});
