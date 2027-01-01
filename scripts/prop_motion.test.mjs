// Property test for the coast's frame-rate independence. Seeds and replay:
// scripts/lib/prop.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { stepCoastSpeed } from "../src/xr-hand-gestures.js";
import { forAll, int } from "./lib/prop.mjs";

// Random slice lengths that add up to `total` (1..120 slices, 1 ms to whole-second frames).
function partition(rand, total) {
  const cuts = Array.from({ length: int(rand, 0, 119) }, () => rand() * total).sort((a, b) => a - b);
  const slices = [];
  let prev = 0;
  for (const cut of [...cuts, total]) {
    slices.push(cut - prev);
    prev = cut;
  }
  return slices;
}

test("stepCoastSpeed: the same total time leaves the same speed however it is sliced", () => {
  forAll("coast frame-rate independence", (rand) => {
    const total = rand() * 5;
    return { v0: (rand() - 0.5) * 20, tauS: 0.05 + rand() * 4, slices: partition(rand, total), total };
  }, ({ v0, tauS, slices, total }) => {
    let v = v0;
    for (const dtS of slices) {
      v = stepCoastSpeed(v, { dtS, tauS });
    }
    const expected = v0 * Math.exp(-total / tauS);
    // Pure exponentials multiply exactly; the slack is only float rounding.
    assert.ok(Math.abs(v - expected) <= 1e-9 * Math.max(Math.abs(v0), 1), `got ${v}, expected ${expected}`);
  }, { shrink: ({ slices, ...rest }) => (slices.length > 1 ? [{ ...rest, slices: [slices.slice(0, -1).reduce((a, b) => a + b, 0), slices.at(-1)] }] : []) });
});
