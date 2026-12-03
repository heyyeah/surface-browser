// Property tests for frame-rate independence (coast, spin decay) and the ball
// calibration sampler. Seeds and replay: scripts/lib/prop.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CALIBRATION_MAX_DRIFT_M,
  SPIN_STOP_RADPS,
  createCalibrationSampler,
  decaySpin
} from "../src/ball-math.js";
import { stepCoastSpeed } from "../src/xr-hand-gestures.js";
import { forAll, int, chance } from "./lib/prop.mjs";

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

test("decaySpin: slicing the time changes neither the direction nor when it stops", () => {
  forAll("spin decay frame-rate independence", (rand) => {
    const total = rand() * 4;
    const mag = 10 ** (rand() * 3 - 2); // 0.01 .. 10 rad/s
    const dir = [rand() - 0.5, rand() - 0.5, rand() - 0.5];
    const len = Math.hypot(...dir) || 1;
    return { omega: { x: (dir[0] / len) * mag, y: (dir[1] / len) * mag, z: (dir[2] / len) * mag }, tauS: 0.1 + rand() * 2, slices: partition(rand, total), total };
  }, ({ omega, tauS, slices, total }) => {
    let sliced = omega;
    for (const dtS of slices) {
      sliced = decaySpin(sliced, dtS, tauS);
    }
    const whole = decaySpin(omega, total, tauS);
    const mag = (o) => Math.hypot(o.x, o.y, o.z);
    const ideal = mag(omega) * Math.exp(-total / tauS);
    // Near the stop threshold the two routes may legitimately land either side of it.
    if (Math.abs(ideal - SPIN_STOP_RADPS) / SPIN_STOP_RADPS < 1e-6) {
      return;
    }
    for (const axis of ["x", "y", "z"]) {
      assert.ok(Math.abs(sliced[axis] - whole[axis]) <= 1e-9, `${axis}: sliced ${sliced[axis]} vs whole ${whole[axis]}`);
    }
  }, { shrink: () => [] });
});

// --- Calibration sampler ------------------------------------------------------

const STILL_MS = 400;
const SPACING_M = 0.08;
const COUNT = 5;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

// A stream of frames: fingers that sit still (with sub-drift jitter), wander, or
// vanish, plus occasional retries (reset with keep-away points) and drops.
function genStream(rand) {
  const events = [];
  let ms = 0;
  const spots = Array.from({ length: 4 }, () => ({ x: (rand() - 0.5) * 0.4, y: 1 + (rand() - 0.5) * 0.4, z: (rand() - 0.5) * 0.4 }));
  for (let n = int(rand, 20, 200); n > 0; n -= 1) {
    ms += int(rand, 5, 120);
    const key = chance(rand, 0.5) ? "l" : "r";
    const roll = rand();
    if (roll < 0.55) {
      const s = spots[int(rand, 0, spots.length - 1)];
      const j = () => (rand() - 0.5) * 2 * (CALIBRATION_MAX_DRIFT_M * 0.15);
      events.push({ t: "tip", ms, key, tip: { x: s.x + j(), y: s.y + j(), z: s.z + j() } });
    } else if (roll < 0.8) {
      events.push({ t: "tip", ms, key, tip: { x: (rand() - 0.5) * 0.5, y: 1 + (rand() - 0.5) * 0.5, z: (rand() - 0.5) * 0.5 } });
    } else if (roll < 0.9) {
      events.push({ t: "tip", ms, key, tip: null });
    } else if (roll < 0.96) {
      events.push({ t: "reset", keepAway: chance(rand, 0.7) ? [spots[int(rand, 0, spots.length - 1)]] : [] });
    } else {
      events.push({ t: "drop", at: rand() });
    }
  }
  return events;
}

test("calibration sampler: a sample needs a full still spell, spacing, and never exceeds the count", () => {
  let taken = 0;
  forAll("calibration sampler stream", genStream, (events) => {
    const sampler = createCalibrationSampler({ stillMs: STILL_MS, minSpacingM: SPACING_M, count: COUNT });
    let keepAway = [];
    const history = new Map(); // key -> frames since that finger's spell could have begun
    const hasSample = (s) => sampler.samples.some((x) => x === s);
    for (const ev of events) {
      if (ev.t === "reset") {
        sampler.reset(ev.keepAway);
        keepAway = ev.keepAway;
        history.clear();
        continue;
      }
      if (ev.t === "drop") {
        if (sampler.samples.length) sampler.drop(Math.floor(ev.at * sampler.samples.length));
        continue;
      }
      const wasDone = sampler.done();
      const out = sampler.step(ev.tip, ev.ms, ev.key);
      if (!ev.tip || wasDone) {
        history.delete(ev.key);
        assert.equal(out.sampled, null);
        continue;
      }
      const frames = history.get(ev.key) || [];
      frames.push({ ms: ev.ms, tip: ev.tip });
      history.set(ev.key, frames);
      if (out.sampled) {
        taken += 1;
        // The sample is a frame of this finger's spell: still (within drift) for stillMs up to now.
        const start = frames.findIndex((f) => f.tip.x === out.sampled.x && f.tip.y === out.sampled.y && f.tip.z === out.sampled.z);
        assert.ok(start >= 0, "sample is not one of the finger's frames");
        assert.ok(ev.ms - frames[start].ms >= STILL_MS, `sampled after only ${ev.ms - frames[start].ms} ms`);
        for (const f of frames.slice(start)) {
          assert.ok(dist(f.tip, out.sampled) <= CALIBRATION_MAX_DRIFT_M, "finger moved during the spell");
        }
        for (const other of [...sampler.samples.filter((s) => s !== out.sampled), ...keepAway]) {
          assert.ok(dist(other, out.sampled) >= SPACING_M, "sample too close to an earlier one");
        }
        history.clear(); // a sample restarts every finger's spell
        keepAway = [];
      }
      assert.ok(hasSample(out.sampled) || out.sampled === null);
      assert.ok(sampler.samples.length <= COUNT);
      for (let i = 0; i < sampler.samples.length; i += 1) {
        for (let j = i + 1; j < sampler.samples.length; j += 1) {
          assert.ok(dist(sampler.samples[i], sampler.samples[j]) >= SPACING_M, "two samples closer than the spacing");
        }
      }
    }
  }, { runs: 200 });
  assert.ok(process.env.PROP_SEED || taken > 20, `generator too weak: only ${taken} samples in total`);
});

test("calibration sampler: a tour of spaced points, with a second hand wandering, yields exactly the count", () => {
  forAll("calibration sampler tour", (rand) => {
    const spots = [];
    while (spots.length < COUNT) {
      const p = { x: (rand() - 0.5) * 0.6, y: 1 + (rand() - 0.5) * 0.6, z: (rand() - 0.5) * 0.6 };
      if (spots.every((s) => dist(s, p) > SPACING_M * 1.2)) spots.push(p);
    }
    return { spots, seed: int(rand, 1, 1e9) };
  }, ({ spots, seed }) => {
    let s = seed;
    const rand = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const sampler = createCalibrationSampler({ stillMs: STILL_MS, minSpacingM: SPACING_M, count: COUNT });
    let ms = 0;
    const wander = () => ({ x: (rand() - 0.5) * 0.8, y: 1 + (rand() - 0.5) * 0.8, z: (rand() - 0.5) * 0.8 });
    for (const spot of spots) {
      for (let i = 0; i < 5; i += 1) {
        ms += int(rand, 10, 40);
        sampler.step(wander(), ms, "a");
        sampler.step(wander(), ms, "b");
      }
      // The spell is timed from its first frame, so hold for stillMs after that one.
      const spellStart = (ms += 40);
      const holdUntil = spellStart + STILL_MS + int(rand, 0, 300);
      for (let first = true; first || ms < holdUntil; first = false) {
        ms = first ? spellStart : ms + int(rand, 10, 40);
        // Jitter stays well inside the drift limit even against the first frame.
        const j = () => (rand() - 0.5) * 2 * CALIBRATION_MAX_DRIFT_M * 0.15;
        sampler.step({ x: spot.x + j(), y: spot.y + j(), z: spot.z + j() }, ms, "a");
        sampler.step(wander(), ms, "b");
      }
      // The second hand's wandering must not have blocked or stolen the sample.
    }
    assert.equal(sampler.samples.length, COUNT);
    assert.equal(sampler.done(), true);
    sampler.samples.forEach((got, i) => assert.ok(dist(got, spots[i]) < 0.01, `sample ${i} is off its spot`));
    // And it stops there: more still frames do not add a sixth.
    for (let i = 0; i < 100; i += 1) {
      ms += 30;
      assert.equal(sampler.step(spots[0], ms, "a").sampled, null);
    }
    assert.equal(sampler.samples.length, COUNT);
  }, { shrink: () => [], runs: 100 });
});
