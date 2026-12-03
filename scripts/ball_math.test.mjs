import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TILE_MAX_ARC_RAD,
  TILE_MIN_ZOOM,
  clampTileZoom,
  createCalibrationSampler,
  createTouchTracker,
  decaySpin,
  fitSphere,
  fitSphereFixedRadius,
  judgeFit,
  strayPointIndex,
  layoutTiles,
  quatFromRotationVector,
  quatFromUnitVectors,
  quatToRotationVector,
  spherePatchPoint,
  twoFingerTransform
} from "../src/ball-math.js";

// Deterministic noise so a failure reproduces.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function onSphere(center, r, theta, phi) {
  return {
    x: center.x + r * Math.sin(theta) * Math.cos(phi),
    y: center.y + r * Math.cos(theta),
    z: center.z + r * Math.sin(theta) * Math.sin(phi)
  };
}

test("fitSphere recovers a 27.5 cm ball from 5 noisy fingertip samples on its top", () => {
  const center = { x: 0.1, y: 0.9, z: -0.6 };
  const r = 0.275;
  const rand = rng(7);
  // The reachable cap: within ~70 degrees of the top, spread around.
  const points = [[0.2, 0], [0.9, 0.3], [0.9, 2.3], [1.1, 4.2], [0.7, 5.4]].map(([t, p]) => {
    const q = onSphere(center, r, t, p);
    return { x: q.x + (rand() - 0.5) * 0.004, y: q.y + (rand() - 0.5) * 0.004, z: q.z + (rand() - 0.5) * 0.004 };
  });
  const fit = fitSphere(points);
  assert.ok(fit);
  assert.ok(Math.abs(fit.radius - r) < 0.01, `radius ${fit.radius}`);
  assert.ok(Math.hypot(fit.center.x - center.x, fit.center.y - center.y, fit.center.z - center.z) < 0.015);
  assert.ok(fit.rms < 0.003);
  assert.equal(judgeFit(fit), "ok");
});

test("fitSphere is exact on clean points and refuses degenerate ones", () => {
  const center = { x: 0, y: 1, z: -1 };
  const points = [[0.3, 0], [1, 1], [1.2, 2.5], [0.8, 4], [1.4, 5.5], [0.5, 3]].map(([t, p]) => onSphere(center, 0.3, t, p));
  const fit = fitSphere(points);
  assert.ok(Math.abs(fit.radius - 0.3) < 1e-6);
  assert.ok(fit.rms < 1e-6);
  // Coplanar points have no unique sphere.
  const flat = [{ x: 0, y: 0, z: 0 }, { x: 0.1, y: 0, z: 0 }, { x: 0, y: 0, z: 0.1 }, { x: 0.1, y: 0, z: 0.1 }, { x: 0.05, y: 0, z: 0.2 }];
  assert.equal(judgeFit(fitSphere(flat)), "degenerate");
  assert.equal(fitSphere(points.slice(0, 3)), null);
});

test("judgeFit refuses an implausible radius or a noisy fit", () => {
  assert.equal(judgeFit({ radius: 0.1, rms: 0.001 }), "radius");
  assert.equal(judgeFit({ radius: 0.6, rms: 0.001 }), "radius");
  assert.equal(judgeFit({ radius: 0.27, rms: 0.02 }), "residual");
});

test("the calibration sampler waits for stillness and spacing", () => {
  const sampler = createCalibrationSampler();
  const a = { x: 0, y: 1, z: 0 };
  // Drifting finger: no sample.
  for (let t = 0; t < 1000; t += 16) {
    const r = sampler.step({ x: a.x + t * 1e-5, y: a.y, z: a.z }, t);
    assert.equal(r.sampled, null);
  }
  // Still for 0.6 s (sub-millimetre jitter): one sample.
  let got = null;
  for (let t = 1000; t < 1700 && !got; t += 16) {
    got = sampler.step({ x: a.x + 0.0005 * Math.sin(t), y: a.y, z: a.z }, t).sampled;
  }
  assert.ok(got);
  assert.equal(sampler.samples.length, 1);
  // Held on the same spot: too close, never a second sample.
  let close = false;
  for (let t = 1700; t < 3000; t += 16) {
    const r = sampler.step(a, t);
    assert.equal(r.sampled, null);
    close ||= r.tooClose;
  }
  assert.ok(close);
  // 10 cm away and still: the second sample.
  let second = null;
  for (let t = 3000; t < 3800 && !second; t += 16) {
    second = sampler.step({ x: 0.1, y: 1, z: 0 }, t).sampled;
  }
  assert.ok(second);
  assert.equal(sampler.done(), false);
  sampler.reset();
  assert.equal(sampler.samples.length, 0);
});

test("touch tracker: approach, spin drag without a press, then a still press", () => {
  const tracker = createTouchTracker();
  let t = 0;
  const step = (x, d) => tracker.step({ tip: { x, y: 0, z: 0 }, signedDistM: d, nowMs: (t += 16) });
  assert.equal(step(0, 0.05).event, null);
  assert.equal(step(0, 0.008).event, "touchstart");
  // A drag across the surface that also pushes in: travel too long, no press.
  let pressed = false;
  for (let i = 0; i < 30; i += 1) {
    pressed ||= step(i * 0.003, -0.02).event === "press";
  }
  assert.equal(pressed, false);
  assert.equal(step(0.09, 0.03).event, "release");
  // A fresh, still push: one press, then nothing more until release.
  assert.equal(step(0.2, 0.005).event, "touchstart");
  assert.equal(step(0.2, -0.005).event, null);
  // Deep and still for the hold (120 ms): one press.
  const events = [];
  for (let i = 0; i < 12; i += 1) {
    events.push(step(0.2, -0.016).event);
  }
  assert.deepEqual(events.filter(Boolean), ["press"]);
  assert.equal(step(0.2, -0.02).event, null);
  assert.equal(tracker.phase, "pressed");
  assert.equal(step(0.2, 0.03).event, "release");
  assert.equal(tracker.phase, "free");
});

test("touch tracker: a fast jab past press depth is not a press; losing the hand releases", () => {
  const tracker = createTouchTracker();
  tracker.step({ tip: { x: 0, y: 0, z: 0 }, signedDistM: 0.005, nowMs: 0 });
  // 4 cm in 16 ms is 2.5 m/s.
  assert.equal(tracker.step({ tip: { x: 0, y: -0.04, z: 0 }, signedDistM: -0.03, nowMs: 16 }).event, null);
  assert.equal(tracker.step({ tip: null, signedDistM: NaN, nowMs: 32 }).event, "release");
});

test("trackball: the rotation takes the old contact to the new one; spin decays to a stop", () => {
  const a = { x: 0, y: 1, z: 0 };
  const b = { x: Math.sin(0.1), y: Math.cos(0.1), z: 0 };
  const q = quatFromUnitVectors(a, b);
  const v = quatToRotationVector(q);
  assert.ok(Math.abs(Math.hypot(v.x, v.y, v.z) - 0.1) < 1e-9);
  assert.ok(Math.abs(v.z + 0.1) < 1e-9, "rotation about -z takes +y towards +x");
  const back = quatFromRotationVector(v);
  q.forEach((c, i) => assert.ok(Math.abs(c - back[i]) < 1e-9));
  // Opposite vectors still give a half turn, not NaN.
  const flip = quatFromUnitVectors(a, { x: 0, y: -1, z: 0 });
  assert.ok(flip.every(Number.isFinite));
  let omega = { x: 0, y: 2, z: 0 };
  for (let i = 0; i < 300; i += 1) {
    omega = decaySpin(omega, 1 / 60);
  }
  assert.deepEqual(omega, { x: 0, y: 0, z: 0 });
});

test("tiles cover the upper two thirds at about 10 cm for 60 images", () => {
  const { dirs, size } = layoutTiles(60, 0.275);
  assert.equal(dirs.length, 60);
  assert.ok(size > 0.08 && size < 0.12, `size ${size}`);
  for (const d of dirs) {
    assert.ok(Math.abs(Math.hypot(d.x, d.y, d.z) - 1) < 1e-9);
    assert.ok(d.y >= -1 / 3 - 1e-9);
  }
  assert.ok(layoutTiles(4, 0.275).size <= 0.2);
  assert.deepEqual(layoutTiles(0, 0.275), { dirs: [], size: 0 });
});

// Two fingertips on the ball around a midpoint: `centre` (unit), `along` the
// A→B direction there (unit, tangent), `halfSep` radians each side.
function fingerPair(centre, along, halfSep) {
  const at = (s) => ({
    x: centre.x * Math.cos(s) + along.x * Math.sin(s),
    y: centre.y * Math.cos(s) + along.y * Math.sin(s),
    z: centre.z * Math.cos(s) + along.z * Math.sin(s)
  });
  return [at(-halfSep), at(halfSep)];
}

const DEG = Math.PI / 180;
const Z = { x: 0, y: 0, z: 1 };
const tangentAt = (deg) => ({ x: Math.cos(deg * DEG), y: Math.sin(deg * DEG), z: 0 });

test("twoFingerTransform: spreading the fingers twice as far apart zooms 2x, no roll", () => {
  const [a0, b0] = fingerPair(Z, tangentAt(0), 5 * DEG);
  const [a1, b1] = fingerPair(Z, tangentAt(0), 10 * DEG);
  const { scale, roll } = twoFingerTransform(a0, b0, a1, b1);
  assert.ok(Math.abs(scale - 2) < 1e-9);
  assert.ok(Math.abs(roll) < 1e-9);
  assert.ok(Math.abs(twoFingerTransform(a1, b1, a0, b0).scale - 0.5) < 1e-9);
});

test("twoFingerTransform: turning the pair anticlockwise seen from outside is a positive roll", () => {
  // Seen from outside along -Z, +X right and +Y up: 0° to 30° is anticlockwise.
  const [a0, b0] = fingerPair(Z, tangentAt(0), 6 * DEG);
  const [a1, b1] = fingerPair(Z, tangentAt(30), 6 * DEG);
  const { scale, roll } = twoFingerTransform(a0, b0, a1, b1);
  assert.ok(Math.abs(roll - 30 * DEG) < 1e-9);
  assert.ok(Math.abs(scale - 1) < 1e-9);
  assert.ok(Math.abs(twoFingerTransform(a1, b1, a0, b0).roll + 30 * DEG) < 1e-9);
});

test("twoFingerTransform: a turn across ±180° is the short way, not a full circle back", () => {
  const [a0, b0] = fingerPair(Z, tangentAt(179), 6 * DEG);
  const [a1, b1] = fingerPair(Z, tangentAt(-179), 6 * DEG);
  const { roll } = twoFingerTransform(a0, b0, a1, b1);
  assert.ok(Math.abs(roll - 2 * DEG) < 1e-9, `roll ${roll / DEG}°`);
});

test("twoFingerTransform: both fingers sliding together over the ball is no zoom and no roll", () => {
  const [a0, b0] = fingerPair(Z, tangentAt(40), 6 * DEG);
  // The same pair carried 50° over the top of the ball (rotation about +X).
  const c = Math.cos(50 * DEG);
  const s = Math.sin(50 * DEG);
  const rotX = (v) => ({ x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c });
  const { scale, roll } = twoFingerTransform(a0, b0, rotX(a0), rotX(b0));
  assert.ok(Math.abs(scale - 1) < 1e-9);
  assert.ok(Math.abs(roll) < 1e-9, `roll ${roll / DEG}°`);
});

test("twoFingerTransform: coincident or opposite fingertips give no change, never NaN", () => {
  const [a, b] = fingerPair(Z, tangentAt(0), 6 * DEG);
  assert.deepEqual(twoFingerTransform(Z, Z, a, b), { scale: 1, roll: 0 });
  assert.deepEqual(twoFingerTransform(a, b, Z, Z), { scale: 1, roll: 0 });
  const opposite = twoFingerTransform(Z, { x: 0, y: 0, z: -1 }, a, b);
  assert.ok(Number.isFinite(opposite.scale) && opposite.roll === 0);
});

test("clampTileZoom: never below TILE_MIN_ZOOM, never past 100° across", () => {
  const base = 0.12 / 0.277;
  assert.equal(clampTileZoom(0.1, base), TILE_MIN_ZOOM);
  assert.equal(clampTileZoom(0.6, base), 0.6);
  assert.equal(clampTileZoom(NaN, base), 1);
  assert.ok(Math.abs(clampTileZoom(50, base) * base - TILE_MAX_ARC_RAD) < 1e-12);
  assert.equal(clampTileZoom(1.5, base), 1.5);
  // A tile already wider than the cap cannot grow at all.
  assert.equal(clampTileZoom(2, 2), 1);
});

test("spherePatchPoint: every point is on the sphere, at its true arc distance from the centre", () => {
  const r = 0.277;
  assert.deepEqual(spherePatchPoint(0, 0, r), { x: 0, y: 0, z: r });
  for (const [s, t] of [[0.1, 0], [0, -0.4], [0.6, 0.5], [-0.87, 0.87]]) {
    const p = spherePatchPoint(s, t, r);
    assert.ok(Math.abs(Math.hypot(p.x, p.y, p.z) - r) < 1e-12);
    const arc = Math.acos(p.z / r);
    assert.ok(Math.abs(arc - Math.hypot(s, t)) < 1e-9);
    // Same side as the tangent coordinates: +s is +X, +t is +Y.
    assert.ok(Math.sign(p.x) === Math.sign(s) || s === 0);
    assert.ok(Math.sign(p.y) === Math.sign(t) || t === 0);
  }
});

test("fitSphereFixedRadius finds the centre of a ball of known size from 5 noisy points", () => {
  const random = rng(7);
  const centre = { x: -0.7, y: 0.67, z: -0.62 };
  const r = 0.275;
  const dirs = [[0, 1, 0.2], [0.5, 0.8, 0.3], [-0.5, 0.8, 0.3], [0.2, 0.6, 0.8], [-0.3, 0.9, 0.5]];
  const points = dirs.map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return {
      x: centre.x + (x / len) * r + (random() - 0.5) * 0.004,
      y: centre.y + (y / len) * r + (random() - 0.5) * 0.004,
      z: centre.z + (z / len) * r + (random() - 0.5) * 0.004
    };
  });
  const viewer = { x: -0.7, y: 1.5, z: 0 };
  const fit = fitSphereFixedRadius(points, r, viewer);
  assert.ok(fit);
  assert.equal(fit.radius, r);
  assert.ok(Math.hypot(fit.center.x - centre.x, fit.center.y - centre.y, fit.center.z - centre.z) < 0.006);
  assert.ok(fit.rms < 0.004);

  // 1.5 cm wrong on the radius still keeps the surface under the touched points close.
  const off = fitSphereFixedRadius(points, r - 0.015, viewer);
  for (const p of points) {
    const surfaceErr = Math.abs(Math.hypot(p.x - off.center.x, p.y - off.center.y, p.z - off.center.z) - off.radius);
    assert.ok(surfaceErr < 0.006, `surface ${surfaceErr} m from a touched point`);
  }
});

test("fitSphereFixedRadius takes the centre on the far side of the viewer, even for coplanar points", () => {
  const r = 0.275;
  const centre = { x: 0, y: 0, z: -1 };
  // Four points on one circle of the ball, facing the viewer at the origin: a plane.
  const ring = [0, 1, 2, 3].map((i) => {
    const a = (i * Math.PI) / 2;
    const rho = 0.15;
    return { x: Math.cos(a) * rho, y: Math.sin(a) * rho, z: centre.z + Math.sqrt(r * r - rho * rho) };
  });
  const fit = fitSphereFixedRadius(ring, r, { x: 0, y: 0, z: 0 });
  assert.ok(fit);
  assert.ok(Math.abs(fit.center.z - centre.z) < 1e-6, `centre z ${fit.center.z}`);
  assert.equal(fitSphereFixedRadius(ring.slice(0, 2), r), null);
  assert.equal(fitSphereFixedRadius(ring, 0), null);
});

test("judgeFit does not judge a radius given by ?ballcm=", () => {
  const big = { center: { x: 0, y: 0, z: 0 }, radius: 0.45, rms: 0.002 };
  assert.equal(judgeFit(big), "radius");
  assert.equal(judgeFit(big, { radiusGiven: true }), "ok");
  assert.equal(judgeFit({ ...big, rms: 0.02 }, { radiusGiven: true }), "residual");
});

test("createCalibrationSampler: a retry does not start on the point the finger rests on", () => {
  const sampler = createCalibrationSampler({ stillMs: 500, minSpacingM: 0.08 });
  const resting = { x: 0, y: 1, z: 0 };
  sampler.reset([resting]);
  let got = null;
  for (let t = 0; t <= 2000 && !got; t += 20) {
    got = sampler.step(resting, t).sampled;
  }
  assert.equal(got, null);
  const moved = { x: 0.1, y: 1, z: 0 };
  for (let t = 2000; t <= 3000 && !got; t += 20) {
    got = sampler.step(moved, t).sampled;
  }
  assert.deepEqual(got, moved);
  // Once a point is taken the old spot is free again.
  got = null;
  for (let t = 3000; t <= 4000 && !got; t += 20) {
    got = sampler.step(resting, t).sampled;
  }
  assert.deepEqual(got, resting);
});

test("createCalibrationSampler times each finger's still spell separately", () => {
  const sampler = createCalibrationSampler({ stillMs: 500, minSpacingM: 0.08 });
  const left = { x: -0.2, y: 1, z: 0 };
  let got = null;
  for (let t = 0; t <= 600 && !got; t += 20) {
    // The right hand wanders every frame; it must not reset the left's spell.
    sampler.step({ x: 0.3 + t * 1e-3, y: 1, z: 0 }, t, "right");
    got = sampler.step(left, t, "left").sampled;
  }
  assert.deepEqual(got, left);
  assert.equal(sampler.samples.length, 1);
});


test("strayPointIndex: drops the point that cannot be on the ball (from Tim's log)", () => {
  const span = 0.6;
  const onBall = [{ x: 0.519, y: 1.165, z: -0.655 }, { x: 0.571, y: 0.988, z: -0.67 }];
  const stray = { x: 0.382, y: 0.618, z: -0.117 };
  assert.equal(strayPointIndex(onBall, span), -1);
  assert.equal(strayPointIndex([...onBall, stray], span), 2);
  // Two points alone: the lower one goes.
  assert.equal(strayPointIndex([stray, onBall[0]], span), 0);
  assert.equal(strayPointIndex([onBall[0], stray], span), 1);
});
