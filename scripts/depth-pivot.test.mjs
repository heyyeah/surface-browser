// Depth spike pivot: tap vs hold, input-to-angle mapping, and the exit guards.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PIVOT_MAX_RAD,
  GRIP_HOLD_SECONDS,
  DESKTOP_PX_FOR_MAX,
  PivotMode,
  createDepthPivot,
  createGripState,
  dragToTilt,
  stepGrip,
  stickToTilt
} from "../src/depth-pivot.js";

function runGrip(presses, dtS) {
  let grip = createGripState();
  const events = [];
  for (const pressed of presses) {
    const step = stepGrip(grip, pressed, dtS);
    grip = step.grip;
    for (const name of ["tap", "holdStart", "holdEnd"]) {
      if (step[name]) {
        events.push(name);
      }
    }
  }
  return { grip, events };
}

test("a short squeeze is a tap, on release", () => {
  const { events, grip } = runGrip([true, true, false], 0.05);
  assert.deepEqual(events, ["tap"]);
  assert.equal(grip.phase, "up");
});

test("a squeeze past the hold time starts and ends a hold, never a tap", () => {
  const frames = Math.ceil(GRIP_HOLD_SECONDS / 0.05) + 2;
  const { events } = runGrip([...Array(frames).fill(true), false], 0.05);
  assert.deepEqual(events, ["holdStart", "holdEnd"]);
});

test("stick maps to tilt with a deadzone and a clamp", () => {
  assert.deepEqual(stickToTilt(0.05, -0.05), { yaw: 0, pitch: 0 });
  const right = stickToTilt(1, 0);
  assert.ok(Math.abs(right.yaw - PIVOT_MAX_RAD) < 1e-9);
  assert.equal(right.pitch, 0);
  // Stick up (negative y) tilts the top away: +pitch.
  assert.ok(stickToTilt(0, -1).pitch > 0);
  const diagonal = stickToTilt(1, -1);
  assert.ok(diagonal.yaw <= PIVOT_MAX_RAD && diagonal.pitch <= PIVOT_MAX_RAD);
});

test("desktop drag maps to tilt and clamps", () => {
  const half = dragToTilt(DESKTOP_PX_FOR_MAX / 2, 0);
  assert.ok(Math.abs(half.yaw - PIVOT_MAX_RAD / 2) < 1e-9);
  assert.ok(dragToTilt(0, -100).pitch > 0);
  assert.equal(dragToTilt(10000, 10000).yaw, PIVOT_MAX_RAD);
  assert.equal(dragToTilt(10000, 10000).pitch, -PIVOT_MAX_RAD);
});

const inSphere = { inSphere: true, selectedIndex: 2, xrPresenting: false };

test("pivot follows its target and eases back to flat when it ends", () => {
  const pivot = createDepthPivot();
  assert.equal(pivot.start(PivotMode.DESKTOP, 2), true);
  pivot.setTarget({ yaw: 0.3, pitch: -0.2 });
  for (let i = 0; i < 30; i += 1) {
    pivot.step(1 / 60, inSphere);
  }
  assert.ok(Math.abs(pivot.yaw - 0.3) < 0.01);
  pivot.end(PivotMode.DESKTOP);
  assert.equal(pivot.mode, PivotMode.IDLE);
  for (let i = 0; i < 60; i += 1) {
    pivot.step(1 / 60, inSphere);
  }
  assert.equal(pivot.yaw, 0);
  assert.equal(pivot.pitch, 0);
});

test("setTarget is ignored when idle and clamps when active", () => {
  const pivot = createDepthPivot();
  pivot.setTarget({ yaw: 0.3, pitch: 0 });
  pivot.step(1, inSphere);
  assert.equal(pivot.yaw, 0);
  pivot.start(PivotMode.DESKTOP, 2);
  pivot.setTarget({ yaw: 5, pitch: -5 });
  pivot.step(10, inSphere);
  assert.ok(Math.abs(pivot.yaw - PIVOT_MAX_RAD) < 1e-6);
});

test("every exit guard returns the pivot to idle", () => {
  const cases = [
    [PivotMode.DESKTOP, { ...inSphere, inSphere: false }],
    [PivotMode.DESKTOP, { ...inSphere, selectedIndex: 3 }],
    [PivotMode.DESKTOP, { ...inSphere, xrPresenting: true }],
    [PivotMode.CONTROLLER, { ...inSphere, xrPresenting: false }]
  ];
  for (const [mode, context] of cases) {
    const pivot = createDepthPivot();
    pivot.start(mode, 2);
    pivot.step(1 / 60, context);
    assert.equal(pivot.mode, PivotMode.IDLE, `${mode} ${JSON.stringify(context)}`);
  }
  const controller = createDepthPivot();
  controller.start(PivotMode.CONTROLLER, 2);
  controller.step(1 / 60, { ...inSphere, xrPresenting: true });
  assert.equal(controller.mode, PivotMode.CONTROLLER);
});

test("end() with another mode does not cancel a live tilt; no selection, no start", () => {
  const pivot = createDepthPivot();
  pivot.start(PivotMode.CONTROLLER, 1);
  pivot.end(PivotMode.DESKTOP);
  assert.equal(pivot.mode, PivotMode.CONTROLLER);
  pivot.end();
  assert.equal(pivot.mode, PivotMode.IDLE);
  assert.equal(pivot.start(PivotMode.DESKTOP, -1), false);
});
