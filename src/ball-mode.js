// Ball mode (?ball=1): the sphere of images mapped onto a real gym ball, seen from
// outside in passthrough. WebXR gives no camera pixels, so the ball is found by
// touch: hold the right index fingertip still on it at five spread-out points and
// a sphere is fitted through them. Then touching the ball spins the images under
// the finger, and pushing into it (a gym ball gives) selects the tile there.
//
// Self-contained: main.js hands each frame here instead of running the tunnel and
// sphere, so nothing else in the app changes without the flag. Outside XR the
// ball sits in front of the desktop camera and the mouse stands in for the
// fingertip (drag on it to spin, Shift-press to select).
//
// Phase (`phase`), written only by setPhase():
//   "calibrating" — collecting fingertip samples (XR only)
//   "ready"       — fitted (or the desktop ball); touch spins and presses select
// Reset to "calibrating" on session start and end, and by the redo gesture (both
// palms open and facing away for 1 s).
//
// Gesture (`gesture`), written only by setGesture(), reset to "idle" with the phase:
//   "idle"      — no finger steering; a spin may coast
//   "spin"      — one finger (spinHand) drags the images round the ball
//   "twoFinger" — both index tips on the ball: zoom and roll the image under them,
//                 which stays on the surface (no spin, no coast, no press)
//   "hold"      — two fingers ended with one still down; it does nothing until it
//                 lifts, so finishing a zoom never flicks a spin

import * as THREE from "three";
import { camera, renderer, scene, sphereGroup, worldGroup } from "./scene.js";
import { state } from "./state.js";
import { canvas } from "./dom.js";
import { loadProxiedTexture } from "./proxied-texture.js";
import { logXrEvent } from "./xr-diag.js";
import { setPassthrough, updatePassthrough } from "./passthrough.js";
import { BALL_SKINS, BALL_SKIN_NAMES, buildBallSkin } from "./ball-skins.js";
import {
  clampTileZoom,
  createCalibrationSampler,
  createTouchTracker,
  decaySpin,
  fitSphere,
  fitSphereFixedRadius,
  judgeFit,
  CALIBRATION_SAMPLES,
  strayPointIndex,
  layoutTiles,
  quatFromRotationVector,
  quatFromUnitVectors,
  quatToRotationVector,
  spherePatchPoint,
  twoFingerTransform
} from "./ball-math.js";

// Tiles float this far off the fitted surface so they never z-fight with where
// the finger is drawn touching it.
const TILE_LIFT_M = 0.002;
// The selected tile sits this much higher again, so where a zoomed one overlaps
// its neighbours it draws on top; it stays on the ball, under the finger.
const SELECTED_LIFT_M = 0.001;
// Grid cells per tile edge, more for a zoomed tile so its flat triangles keep
// hugging the sphere (at 32 over 100° they sag under half a millimetre).
const TILE_GRID = 8;
const TILE_GRID_MAX = 32;
const WHEEL_ZOOM_PER_PX = 0.0015;
const DESKTOP_BALL_CENTER = new THREE.Vector3(0, -0.12, -0.85);
const DESKTOP_BALL_RADIUS = 0.275;
// ?ballcm=<diameter>: the ball's size is known, so calibration fits only its
// centre (steadier from 5 points). Off by default: an inflatable ball's size
// drifts, so the radius is fitted too.
const BALL_DIAMETER_M = (() => {
  const raw = new URLSearchParams(globalThis.location?.search || "").get("ballcm");
  const cm = raw === null ? 0 : Number(raw);
  return Number.isFinite(cm) && cm >= 20 && cm <= 100 ? cm / 100 : 0;
})();
const REDO_HOLD_MS = 1000;
// Without ?ballcm, a fit bigger than this is refitted at the typical size.
const MAX_BALL_DIAMETER_M = 0.55;
const CAPPED_BALL_DIAMETER_M = 0.53;
// Tracking slack on top of the largest ball's span, and how long the
// dropped-point notice shows.
const STRAY_SLACK_M = 0.02;
const STRAY_NOTICE_MS = 2500;
let strayNoticeUntilMs = 0;
// Used when the runtime gives no joint radius (Quest's index tip is ~8 mm).
const DEFAULT_TIP_RADIUS_M = 0.008;
const PALM_AWAY_DOT = 0.6;
const OPEN_HAND_TIP_TO_WRIST_M = 0.13;
// Two hands pushing on the ball also face their palms away from the head, so
// the redo pose only counts with every fingertip clear of the surface.
const REDO_CLEAR_OF_BALL_M = 0.08;
const FINGERTIPS = ["thumb-tip", "index-finger-tip", "middle-finger-tip", "ring-finger-tip", "pinky-finger-tip"];
// While a fingertip is this close, its distance is logged at most every LOG_MS.
const LOG_NEAR_M = 0.03;
const LOG_MS = 250;

const HAND_JOINTS = [
  "wrist",
  "thumb-metacarpal", "thumb-phalanx-proximal", "thumb-phalanx-distal", "thumb-tip",
  "index-finger-metacarpal", "index-finger-phalanx-proximal", "index-finger-phalanx-intermediate", "index-finger-phalanx-distal", "index-finger-tip",
  "middle-finger-metacarpal", "middle-finger-phalanx-proximal", "middle-finger-phalanx-intermediate", "middle-finger-phalanx-distal", "middle-finger-tip",
  "ring-finger-metacarpal", "ring-finger-phalanx-proximal", "ring-finger-phalanx-intermediate", "ring-finger-phalanx-distal", "ring-finger-tip",
  "pinky-finger-metacarpal", "pinky-finger-phalanx-proximal", "pinky-finger-phalanx-intermediate", "pinky-finger-phalanx-distal", "pinky-finger-tip"
];
// Consecutive joints along each finger, for the occluder capsules.
const HAND_BONES = [];
for (const finger of ["thumb", "index-finger", "middle-finger", "ring-finger", "pinky-finger"]) {
  const chain = HAND_JOINTS.filter((name) => name.startsWith(finger));
  HAND_BONES.push(["wrist", chain[0]]);
  for (let i = 0; i + 1 < chain.length; i += 1) {
    HAND_BONES.push([chain[i], chain[i + 1]]);
  }
}

let phase = "calibrating";
function setPhase(value) {
  if (phase !== value) {
    logXrEvent({ event: "ball.phase", phase: value });
  }
  phase = value;
}

const ballGroup = new THREE.Group();
ballGroup.visible = false;
scene.add(ballGroup);
// The tiles spin; ballGroup only carries the fitted centre.
const tilesGroup = new THREE.Group();
ballGroup.add(tilesGroup);

const fitWire = new THREE.Mesh(
  new THREE.SphereGeometry(1, 32, 16),
  new THREE.MeshBasicMaterial({ color: 0x8fd0ff, wireframe: true, transparent: true, opacity: 0.12, fog: false, depthWrite: false })
);
fitWire.visible = false;
ballGroup.add(fitWire);

// --- Ball skin ------------------------------------------------------------------

// Sits just under the tiles and spins with them; "mesh" is the fit wire alone.
const SKIN_INSET_M = 0.002;
const SKIN_STORAGE_KEY = "surfaceBrowser.ballSkin";
let ballSkin = (() => {
  try {
    const saved = window.localStorage.getItem(SKIN_STORAGE_KEY);
    return BALL_SKINS.includes(saved) ? saved : "mesh";
  } catch {
    return "mesh";
  }
})();
let skinMesh = null;

function applyBallSkin() {
  if (skinMesh) {
    tilesGroup.remove(skinMesh);
  }
  skinMesh = buildBallSkin(ballSkin, renderer);
  if (skinMesh) {
    skinMesh.scale.setScalar(Math.max(ballRadius - SKIN_INSET_M, 0.01));
    tilesGroup.add(skinMesh);
  }
  fitWire.material.opacity = skinMesh ? 0 : 0.12;
}

function nextBallSkin() {
  ballSkin = BALL_SKINS[(BALL_SKINS.indexOf(ballSkin) + 1) % BALL_SKINS.length];
  try {
    window.localStorage.setItem(SKIN_STORAGE_KEY, ballSkin);
  } catch {
    // remembered for this page load only
  }
  applyBallSkin();
  logXrEvent({ event: "ball.skin", skin: ballSkin });
}

let ballRadius = DESKTOP_BALL_RADIUS;
let fit = null;
// The tracked fingertip is the joint's centre, a finger-pad radius out from
// what it touches: the fit runs through those centres, the ball is this much
// smaller, and contact is measured from the pad.
let tipRadiusM = 0;
const sampleTipRadii = [];
const sampler = createCalibrationSampler();
const sampleMarkers = new THREE.Group();
scene.add(sampleMarkers);
const sampleMarkerGeometry = new THREE.SphereGeometry(0.006, 12, 8);
const sampleMarkerMaterial = new THREE.MeshBasicMaterial({ color: 0x66ff99, fog: false });

// Fingertip cursor per hand while calibrating: grows with the still spell.
const tipCursors = {};
for (const hand of ["left", "right"]) {
  const cursor = new THREE.Mesh(
    new THREE.RingGeometry(0.008, 0.011, 24),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, fog: false, depthTest: false, transparent: true })
  );
  cursor.renderOrder = 10;
  cursor.visible = false;
  scene.add(cursor);
  tipCursors[hand] = cursor;
}
// Either index finger calibrates, but only while pointing (index straight,
// middle finger curled in), so a hand resting still elsewhere adds no points.
const POINT_INDEX_STRAIGHT = 0.85;
const POINT_MIDDLE_TUCK_M = 0.03;

// --- Status label -------------------------------------------------------------

// Up to four lines; the font shrinks until the longest line fits the width.
const LABEL_LINES = 4;
const LABEL_LINE_PX = 42;
const labelCanvas = document.createElement("canvas");
labelCanvas.width = 512;
labelCanvas.height = LABEL_LINES * LABEL_LINE_PX + 24;
const labelTexture = new THREE.CanvasTexture(labelCanvas);
labelTexture.colorSpace = THREE.SRGBColorSpace;
const label = new THREE.Mesh(
  new THREE.PlaneGeometry(0.24, (0.24 * labelCanvas.height) / labelCanvas.width),
  new THREE.MeshBasicMaterial({ map: labelTexture, transparent: true, fog: false, depthTest: false })
);
label.renderOrder = 11;
scene.add(label);


let labelText = "";
function setLabel(text) {
  if (text === labelText) {
    return;
  }
  labelText = text;
  const ctx = labelCanvas.getContext("2d");
  const lines = text.split("\n").slice(0, LABEL_LINES);
  let fontPx = 34;
  ctx.font = `${fontPx}px system-ui, sans-serif`;
  const widest = Math.max(...lines.map((line) => ctx.measureText(line).width));
  if (widest > labelCanvas.width - 40) {
    fontPx = Math.floor((fontPx * (labelCanvas.width - 40)) / widest);
    ctx.font = `${fontPx}px system-ui, sans-serif`;
  }
  const mid = labelCanvas.height / 2;
  const boxHalf = (lines.length * LABEL_LINE_PX) / 2 + 12;
  ctx.clearRect(0, 0, labelCanvas.width, labelCanvas.height);
  ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
  ctx.fillRect(0, mid - boxHalf, labelCanvas.width, boxHalf * 2);
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  lines.forEach((line, i) => {
    ctx.fillText(line, 20, mid + (i - (lines.length - 1) / 2) * LABEL_LINE_PX);
  });
  labelTexture.needsUpdate = true;
}

// --- Hand occluders -----------------------------------------------------------

// Depth-only shapes drawn before the tiles, so the images never cover the
// fingers in passthrough.
const occluderMaterial = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true });
const unitSphere = new THREE.SphereGeometry(1, 10, 8);
const unitCylinder = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
const handOccluders = ["left", "right"].map(() => {
  const group = new THREE.Group();
  group.visible = false;
  const joints = HAND_JOINTS.map(() => {
    const mesh = new THREE.Mesh(unitSphere, occluderMaterial);
    mesh.renderOrder = -1;
    group.add(mesh);
    return mesh;
  });
  const bones = HAND_BONES.map(() => {
    const mesh = new THREE.Mesh(unitCylinder, occluderMaterial);
    mesh.renderOrder = -1;
    group.add(mesh);
    return mesh;
  });
  scene.add(group);
  return { group, joints, bones };
});

// --- Tiles --------------------------------------------------------------------

// Each tile: { mesh, dir (its place, in the spun frame), baseQuat (upright there),
// size (cell edge), w, h (image size in metres at zoom 1), zoom, roll, item }.
let tiles = [];
let tilesSource = null;
// Written only by setSelectedTile().
let selectedTile = -1;

// A patch of the sphere around +Z, `arcW` x `arcH` radians across, facing
// outwards. The tile mesh is rotated so +Z points at its place on the ball. u
// runs to the viewer's right when seen from outside, so the image is not mirrored.
function buildTileGeometry(radius, arcW, arcH, grid) {
  const positions = [];
  const uvs = [];
  const indices = [];
  for (let j = 0; j <= grid; j += 1) {
    for (let i = 0; i <= grid; i += 1) {
      const u = i / grid;
      const v = j / grid;
      const p = spherePatchPoint((u - 0.5) * arcW, (v - 0.5) * arcH, radius);
      positions.push(p.x, p.y, p.z);
      uvs.push(u, v);
    }
  }
  const row = grid + 1;
  for (let j = 0; j < grid; j += 1) {
    for (let i = 0; i < grid; i += 1) {
      const a = j * row + i;
      indices.push(a, a + 1, a + row, a + 1, a + row + 1, a + row);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return geometry;
}

// Upright as seen from outside: +X to the viewer's right, +Y towards world up.
function tileQuaternion(dir) {
  const z = new THREE.Vector3(dir.x, dir.y, dir.z).normalize();
  const up = Math.abs(z.y) > 0.98 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
  const x = new THREE.Vector3().crossVectors(up, z).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

function placeholderItems() {
  return Array.from({ length: 12 }, (_, i) => ({ placeholder: i }));
}

function placeholderTexture(i) {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext("2d");
  ctx.fillStyle = `hsl(${(i * 47) % 360} 60% 55%)`;
  ctx.fillRect(0, 0, 128, 128);
  ctx.fillStyle = "#fff";
  ctx.font = "bold 64px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  // A letter shows at once whether a tile is mirrored.
  ctx.fillText(`R${i + 1}`, 64, 68);
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function tileRestColor(tile) {
  return tile.mesh.material.map ? 0xe6e6e6 : 0x9aa0a6;
}

// Geometry, roll and draw order from the tile's zoom, roll and selection.
const _roll = new THREE.Quaternion();
const _zAxis = new THREE.Vector3(0, 0, 1);
function applyTileShape(tile) {
  const selected = tiles[selectedTile] === tile;
  const radius = ballRadius + TILE_LIFT_M + (selected ? SELECTED_LIFT_M : 0);
  const grid = Math.min(Math.ceil(TILE_GRID * tile.zoom), TILE_GRID_MAX);
  tile.mesh.geometry.dispose();
  tile.mesh.geometry = buildTileGeometry(radius, (tile.w * tile.zoom) / radius, (tile.h * tile.zoom) / radius, grid);
  tile.shapeZoom = tile.zoom;
  tile.mesh.quaternion.copy(tile.baseQuat).multiply(_roll.setFromAxisAngle(_zAxis, tile.roll));
  tile.mesh.renderOrder = selected ? 1 : 0;
}

// Zoom and roll of one tile; the geometry is rebuilt only when the zoom moved.
function setTileTransform(tile, zoom, roll) {
  tile.zoom = clampTileZoom(zoom, Math.max(tile.w, tile.h) / ballRadius);
  tile.roll = roll;
  if (Math.abs(tile.zoom - tile.shapeZoom) > 0.002) {
    applyTileShape(tile);
  } else {
    tile.mesh.quaternion.copy(tile.baseQuat).multiply(_roll.setFromAxisAngle(_zAxis, tile.roll));
  }
}

// The previous selection goes back to its own size and angle.
function setSelectedTile(index) {
  const previous = tiles[selectedTile];
  selectedTile = tiles[index] ? index : -1;
  if (previous && previous !== tiles[selectedTile]) {
    previous.zoom = 1;
    previous.roll = 0;
    previous.mesh.material.color.set(tileRestColor(previous));
    applyTileShape(previous);
  }
  const tile = tiles[selectedTile];
  if (tile && tile !== previous) {
    tile.mesh.material.color.set(0xffffff);
    applyTileShape(tile);
  }
}

function clearTiles() {
  setSelectedTile(-1);
  for (const tile of tiles) {
    tile.mesh.geometry.dispose();
    tile.mesh.material.map?.dispose();
    tile.mesh.material.dispose();
    tilesGroup.remove(tile.mesh);
  }
  tiles = [];
  if (two) {
    two.tile = -1;
  }
}

let rebuilds = 0;
function rebuildTiles() {
  rebuilds += 1;
  clearTiles();
  const source = state.extractedItems?.length ? state.extractedItems : placeholderItems();
  const { dirs, size } = layoutTiles(source.length, ballRadius);
  source.forEach((item, index) => {
    const dir = dirs[index];
    const material = new THREE.MeshBasicMaterial({ color: 0x9aa0a6, fog: false });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    tilesGroup.add(mesh);
    const tile = {
      mesh,
      dir: new THREE.Vector3(dir.x, dir.y, dir.z),
      baseQuat: tileQuaternion(dir),
      size,
      w: size,
      h: size,
      zoom: 1,
      roll: 0,
      shapeZoom: 1,
      item
    };
    tiles.push(tile);
    applyTileShape(tile);
    if (item.placeholder !== undefined) {
      material.map = placeholderTexture(item.placeholder);
      material.color.set(0xffffff);
      return;
    }
    if (!item.imageUrl) {
      return;
    }
    const url = item.imageUrl.startsWith("data:image/") || item.imageUrl.startsWith("/")
      ? item.imageUrl
      : `/api/proxy/image?url=${encodeURIComponent(item.imageUrl)}`;
    loadProxiedTexture(url, (texture) => {
      if (!tiles.includes(tile)) {
        texture.dispose();
        return;
      }
      texture.colorSpace = THREE.SRGBColorSpace;
      const iw = texture.image?.naturalWidth || texture.image?.width || 1;
      const ih = texture.image?.naturalHeight || texture.image?.height || 1;
      const aspect = iw / ih;
      // Contain the image in the square cell.
      tile.w = size * Math.min(1, aspect);
      tile.h = size * Math.min(1, 1 / aspect);
      material.map = texture;
      material.color.set(index === selectedTile ? 0xffffff : 0xe6e6e6);
      material.needsUpdate = true;
      tile.zoom = clampTileZoom(tile.zoom, Math.max(tile.w, tile.h) / ballRadius);
      applyTileShape(tile);
    }, () => {});
  });
  tilesSource = state.extractedItems;
}

// The tile under a world direction from the ball centre, or -1 between tiles.
// A zoomed selected tile wins anywhere it covers, over the neighbours beneath it.
function tileAt(worldDir) {
  // Tiles live in the spun group: bring the contact direction into its frame.
  const local = worldDir.clone().applyQuaternion(tilesGroup.quaternion.clone().invert());
  const selected = tiles[selectedTile];
  if (selected) {
    const halfDiagonal = (Math.hypot(selected.w, selected.h) * selected.zoom) / 2 / ballRadius;
    if (selected.dir.angleTo(local) <= halfDiagonal) {
      return selectedTile;
    }
  }
  let best = -1;
  let bestDot = -Infinity;
  tiles.forEach((tile, i) => {
    const d = tile.dir.dot(local);
    if (d > bestDot) {
      bestDot = d;
      best = i;
    }
  });
  // Within about a tile of the nearest centre, else a press between tiles.
  const reach = Math.cos((tiles[best]?.size || 0) / ballRadius);
  return best < 0 || bestDot < reach ? -1 : best;
}

// --- Touch and spin -----------------------------------------------------------

const trackers = { left: createTouchTracker(), right: createTouchTracker() };
const lastContactDir = { left: null, right: null };
const HANDS = ["left", "right"];
let spinOmega = { x: 0, y: 0, z: 0 };
const lastLogMs = { left: 0, right: 0 };

const GESTURES = new Set(["idle", "spin", "twoFinger", "hold"]);
let gesture = "idle";
// The hand whose contact drives the spin (gesture "spin" only); the other may
// touch but not steer.
let spinHand = null;
// Gesture "twoFinger" only: the target tile and where the fingers started.
let two = null;
function setGesture(value, hand = null) {
  if (!GESTURES.has(value)) {
    throw new Error(`ball gesture ${value}`);
  }
  gesture = value;
  spinHand = value === "spin" ? hand : null;
  if (value !== "twoFinger") {
    two = null;
  }
}

function applySpin(q) {
  tilesGroup.quaternion.premultiply(new THREE.Quaternion(q[0], q[1], q[2], q[3]));
}

// One hand's fingertip against the ball: { contact, event, dir, signed }.
function readContact(hand, tip, nowMs) {
  let signed = NaN;
  let dir = null;
  if (tip) {
    const rel = tip.clone().sub(ballGroup.position);
    signed = rel.length() - ballRadius - tipRadiusM;
    dir = rel.normalize();
  }
  const { phase: contact, event } = trackers[hand].step({ tip, signedDistM: signed, nowMs });
  if (tip && Math.abs(signed) < LOG_NEAR_M && nowMs - lastLogMs[hand] > LOG_MS) {
    lastLogMs[hand] = nowMs;
    logXrEvent({ event: "ball.near", hand, signedMm: Math.round(signed * 1000), contact, travelMm: Math.round(trackers[hand].travel * 1000) });
  }
  if (event === "touchstart") {
    logXrEvent({ event: "ball.touch", hand, signedMm: Math.round(signed * 1000) });
  } else if (event === "release") {
    logXrEvent({ event: "ball.release", hand, travelMm: Math.round(trackers[hand].travel * 1000) });
  }
  return { contact, event, dir, signed };
}

function startTwoFinger(a, b) {
  spinOmega = { x: 0, y: 0, z: 0 }; // a spin in progress stops dead, no coast
  // A finger on each of two images turns the whole ball instead.
  const onA = tileAt(a);
  const onB = tileAt(b);
  if (onA >= 0 && onB >= 0 && onA !== onB) {
    setGesture("twoFinger");
    two = { tile: -1, turnBall: true, prevA: a.clone(), prevB: b.clone() };
    logXrEvent({ event: "ball.twofinger.start", turnBall: true, tiles: [onA, onB] });
    return;
  }
  const mid = a.clone().add(b);
  const target = mid.lengthSq() > 1e-9 ? tileAt(mid.normalize()) : -1;
  if (target >= 0) {
    setSelectedTile(target);
  }
  const tile = tiles[target];
  setGesture("twoFinger");
  two = {
    tile: target,
    startA: a.clone(),
    startB: b.clone(),
    prevA: a.clone(),
    prevB: b.clone(),
    startZoom: tile?.zoom ?? 1
  };
  logXrEvent({ event: "ball.twofinger.start", tile: target, scale: round(tile?.zoom ?? 1), rollDeg: Math.round(((tile?.roll ?? 0) * 180) / Math.PI) });
}

const _midPrev = new THREE.Vector3();
const _midCur = new THREE.Vector3();
const _turnQ = new THREE.Quaternion();
const _twistQ = new THREE.Quaternion();

function stepTwoFinger(a, b) {
  if (two.turnBall) {
    // The pair's midpoint carries the ball along; their twist turns it about it.
    _midPrev.copy(two.prevA).add(two.prevB);
    _midCur.copy(a).add(b);
    if (_midPrev.lengthSq() > 1e-9 && _midCur.lengthSq() > 1e-9) {
      _midPrev.normalize();
      _midCur.normalize();
      const { roll } = twoFingerTransform(two.prevA, two.prevB, a, b);
      _turnQ.setFromUnitVectors(_midPrev, _midCur);
      _twistQ.setFromAxisAngle(_midCur, roll);
      tilesGroup.quaternion.premultiply(_turnQ).premultiply(_twistQ);
    }
    two.prevA.copy(a);
    two.prevB.copy(b);
    return;
  }
  const tile = tiles[two.tile];
  if (tile) {
    const { scale } = twoFingerTransform(two.startA, two.startB, a, b);
    // Roll accumulates frame to frame, so a long twist can pass half a turn.
    const { roll } = twoFingerTransform(two.prevA, two.prevB, a, b);
    setTileTransform(tile, two.startZoom * scale, tile.roll + roll);
  }
  two.prevA.copy(a);
  two.prevB.copy(b);
}

function endTwoFinger(next) {
  const tile = tiles[two?.tile];
  logXrEvent({ event: "ball.twofinger.end", tile: two?.tile ?? -1, scale: round(tile?.zoom ?? 1), rollDeg: Math.round(((tile?.roll ?? 0) * 180) / Math.PI) });
  setGesture(next);
}

// Both hands' fingertips (null when not tracked) for one frame.
function stepTouches(tips, nowMs, dt) {
  const c = { left: readContact("left", tips.left, nowMs), right: readContact("right", tips.right, nowMs) };
  const down = (hand) => c[hand].contact !== "free" && Boolean(c[hand].dir);
  const bothDown = down("left") && down("right");
  const anyDown = down("left") || down("right");
  if (bothDown && gesture !== "twoFinger") {
    startTwoFinger(c.left.dir, c.right.dir);
  } else if (gesture === "twoFinger" && !bothDown) {
    endTwoFinger(anyDown ? "hold" : "idle");
  } else if (gesture === "hold" && !anyDown) {
    setGesture("idle");
  } else if (gesture === "spin" && !down(spinHand)) {
    setGesture("idle"); // the spin coasts from here
  } else if (gesture === "idle") {
    const starter = HANDS.find((hand) => c[hand].event === "touchstart");
    if (starter) {
      spinOmega = { x: 0, y: 0, z: 0 };
      setGesture("spin", starter);
    }
  }
  for (const hand of HANDS) {
    if (c[hand].event !== "press") {
      continue;
    }
    // Fingers mid-zoom can dig in; that is not a choice.
    const ignored = gesture === "twoFinger" || gesture === "hold";
    const index = ignored ? -1 : tileAt(c[hand].dir);
    if (index >= 0) {
      setSelectedTile(index);
    }
    logXrEvent({ event: "ball.press", hand, signedMm: Math.round(c[hand].signed * 1000), tile: index, ignored, imageUrl: tiles[index]?.item?.imageUrl || null });
  }
  if (gesture === "twoFinger") {
    stepTwoFinger(c.left.dir, c.right.dir);
  } else if (gesture === "spin" && c[spinHand].contact === "touching" && lastContactDir[spinHand]) {
    const q = quatFromUnitVectors(lastContactDir[spinHand], c[spinHand].dir);
    applySpin(q);
    const v = quatToRotationVector(q);
    const k = dt > 0 ? 1 / dt : 0;
    // Smoothed so one jittery frame does not fling the ball on release.
    spinOmega = {
      x: spinOmega.x * 0.6 + v.x * k * 0.4,
      y: spinOmega.y * 0.6 + v.y * k * 0.4,
      z: spinOmega.z * 0.6 + v.z * k * 0.4
    };
  }
  for (const hand of HANDS) {
    lastContactDir[hand] = c[hand].contact === "free" ? null : c[hand].dir;
  }
}

function stepInertia(dt) {
  if (gesture !== "idle" || dt <= 0) {
    return;
  }
  spinOmega = decaySpin(spinOmega, dt);
  if (spinOmega.x || spinOmega.y || spinOmega.z) {
    applySpin(quatFromRotationVector({ x: spinOmega.x * dt, y: spinOmega.y * dt, z: spinOmega.z * dt }));
  }
}

// --- XR hands -----------------------------------------------------------------

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

function readHands(frame, refSpace) {
  const hands = { left: null, right: null };
  const session = renderer.xr.getSession();
  if (!frame || !refSpace || !session) {
    return hands;
  }
  for (const source of session.inputSources) {
    if (!source.hand || (source.handedness !== "left" && source.handedness !== "right")) {
      continue;
    }
    const joints = {};
    for (const name of HAND_JOINTS) {
      const space = source.hand.get(name);
      const pose = space ? frame.getJointPose(space, refSpace) : null;
      if (pose) {
        const p = pose.transform.position;
        joints[name] = { position: new THREE.Vector3(p.x, p.y, p.z), radius: pose.radius || 0.008 };
      }
    }
    if (joints["index-finger-tip"]) {
      hands[source.handedness] = joints;
    }
  }
  return hands;
}

function updateOccluders(hands) {
  ["left", "right"].forEach((side, s) => {
    const occ = handOccluders[s];
    const joints = hands[side];
    occ.group.visible = Boolean(joints);
    if (!joints) {
      return;
    }
    HAND_JOINTS.forEach((name, i) => {
      const joint = joints[name];
      occ.joints[i].visible = Boolean(joint);
      if (joint) {
        occ.joints[i].position.copy(joint.position);
        occ.joints[i].scale.setScalar(joint.radius);
      }
    });
    HAND_BONES.forEach(([from, to], i) => {
      const a = joints[from];
      const b = joints[to];
      const mesh = occ.bones[i];
      mesh.visible = Boolean(a && b);
      if (!a || !b) {
        return;
      }
      _a.subVectors(b.position, a.position);
      const len = _a.length();
      mesh.position.copy(a.position).addScaledVector(_a, 0.5);
      mesh.quaternion.setFromUnitVectors(_up, _a.normalize());
      const r = Math.min(a.radius, b.radius);
      mesh.scale.set(r, len, r);
    });
  });
}

// Both palms open and facing away from the head: the redo gesture. Same palm
// construction as input.js readHandPalmNormal (joint geometry, not joint axes).
function palmAwayOpen(joints, handedness, head) {
  const wrist = joints?.wrist?.position;
  const index = joints?.["index-finger-metacarpal"]?.position;
  const pinky = joints?.["pinky-finger-metacarpal"]?.position;
  const tip = joints?.["middle-finger-tip"]?.position;
  if (!wrist || !index || !pinky || !tip) {
    return false;
  }
  const distal = index.clone().add(pinky).multiplyScalar(0.5).sub(wrist).normalize();
  const radial = index.clone().sub(pinky).normalize();
  const normal = new THREE.Vector3().crossVectors(distal, radial);
  if (handedness !== "left") {
    normal.negate();
  }
  normal.normalize();
  const away = wrist.clone().sub(head).normalize();
  return normal.dot(away) > PALM_AWAY_DOT && tip.distanceTo(wrist) > OPEN_HAND_TIP_TO_WRIST_M;
}

let redoSinceMs = null;

// Controllers (ball mode replaces the frame that reads them in input.js):
// A recalibrates, B changes the ball, hold X to leave VR. The left stick turns
// the images around the vertical and the viewer's left-right axis, the right
// stick around the axis towards the viewer.
const EXIT_HOLD_MS = 1000;
const STICK_DEADZONE = 0.15;
const STICK_RAD_PER_S = Math.PI / 2;
const pad = { a: false, b: false, x: false, exitSinceMs: null };
const _toViewer = new THREE.Vector3();
const _rightAxis = new THREE.Vector3();
const _stickQ = new THREE.Quaternion();

function stick(gamepad, axis) {
  const v = gamepad?.axes?.[axis] ?? 0;
  return Math.abs(v) < STICK_DEADZONE ? 0 : v;
}

// Returns the exit hold's progress (0..1) while X is held, else null.
function stepControllers(nowMs, dt) {
  const session = renderer.xr.getSession();
  const sources = [...(session?.inputSources || [])];
  const left = sources.find((s) => s.handedness === "left" && s.gamepad)?.gamepad;
  const right = sources.find((s) => s.handedness === "right" && s.gamepad)?.gamepad;
  const a = Boolean(right?.buttons[4]?.pressed);
  const b = Boolean(right?.buttons[5]?.pressed);
  const x = Boolean(left?.buttons[4]?.pressed);
  if (a && !pad.a) {
    startCalibration("button-a");
  }
  if (b && !pad.b && phase === "ready") {
    nextBallSkin();
  }
  pad.a = a;
  pad.b = b;
  pad.x = x;

  const yaw = stick(left, 2);
  const pitch = stick(left, 3);
  const roll = stick(right, 2);
  if (phase === "ready" && (yaw || pitch || roll)) {
    spinOmega = { x: 0, y: 0, z: 0 };
    _toViewer.copy(_head).sub(ballGroup.position);
    _toViewer.y = 0;
    if (_toViewer.lengthSq() < 1e-6) {
      _toViewer.set(0, 0, 1);
    }
    _toViewer.normalize();
    _rightAxis.crossVectors(_up, _toViewer);
    const step = STICK_RAD_PER_S * dt;
    // Stick right: the front moves right. Up (axis -1): the front moves up.
    // Right stick right: clockwise as the viewer sees it.
    tilesGroup.quaternion.premultiply(_stickQ.setFromAxisAngle(_up, yaw * step));
    tilesGroup.quaternion.premultiply(_stickQ.setFromAxisAngle(_rightAxis, pitch * step));
    tilesGroup.quaternion.premultiply(_stickQ.setFromAxisAngle(_toViewer, -roll * step));
  }

  if (!x) {
    pad.exitSinceMs = null;
    return null;
  }
  pad.exitSinceMs ??= nowMs;
  const progress = Math.min((nowMs - pad.exitSinceMs) / EXIT_HOLD_MS, 1);
  if (progress >= 1) {
    pad.exitSinceMs = Infinity; // once per hold
    void session.end().catch(() => {});
  }
  return progress;
}

function handClearOfBall(joints) {
  return FINGERTIPS.every((name) => {
    const tip = joints?.[name]?.position;
    return !tip || tip.distanceTo(ballGroup.position) - ballRadius > REDO_CLEAR_OF_BALL_M;
  });
}

// keepAwayFrom: points where a finger rests now, which must not be taken as
// the first ball point.
function startCalibration(reason, keepAwayFrom = []) {
  sampler.reset(keepAwayFrom);
  sampleMarkers.clear();
  sampleTipRadii.length = 0;
  fit = null;
  fitWire.visible = false;
  ballGroup.visible = false;
  for (const tracker of Object.values(trackers)) {
    tracker.reset();
  }
  lastContactDir.left = null;
  lastContactDir.right = null;
  setGesture("idle");
  spinOmega = { x: 0, y: 0, z: 0 };
  setPhase("calibrating");
  logXrEvent({ event: "ball.calibrate", reason });
}

function tick() {
  try {
    const ctx = tickAudio || (tickAudio = new AudioContext());
    if (ctx.state === "suspended") {
      // Resuming is async: play once it has, or this tick is lost.
      ctx.resume().then(tick, () => {});
      return;
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
  } catch {
    // Sound is a nicety; the marker is the real feedback.
  }
}
let tickAudio = null;

// A context made outside a user gesture (as the first tick is, mid-session)
// may start suspended and stay silent; make it on the Enter VR click.
function unlockTickAudio() {
  try {
    tickAudio ??= new AudioContext();
    tickAudio.resume?.();
  } catch {
    // no audio
  }
}

// Once fitted, a small ring where the headset tracks each index tip, while it is
// near the ball: passthrough can show the finger a few cm from
// where it is tracked, and this shows which one the ball is answering.
const SHOW_TIP_NEAR_BALL_M = 0.06;
function showTrackedTips(hands) {
  for (const hand of ["left", "right"]) {
    const tip = hands[hand]?.["index-finger-tip"]?.position;
    const cursor = tipCursors[hand];
    const nearBall = tip && Math.abs(tip.distanceTo(ballGroup.position) - ballRadius - tipRadiusM) < SHOW_TIP_NEAR_BALL_M;
    cursor.visible = Boolean(nearBall);
    if (cursor.visible) {
      cursor.position.copy(tip);
      cursor.lookAt(renderer.xr.getCamera().getWorldPosition(_b));
      cursor.scale.setScalar(0.5);
      cursor.material.color.set(trackers[hand].phase === "free" ? 0xffffff : 0x66ff99);
    }
  }
}

// Index straightness (tip-to-knuckle span over the bone lengths; 1 = straight)
// and whether the middle fingertip is tucked nearer the wrist than the index's.
function pointingPose(joints) {
  const p = (name) => joints?.[name]?.position;
  const chain = ["index-finger-phalanx-proximal", "index-finger-phalanx-intermediate", "index-finger-phalanx-distal", "index-finger-tip"].map(p);
  const wrist = p("wrist");
  const middle = p("middle-finger-tip");
  if (chain.some((v) => !v) || !wrist || !middle) {
    return { pointing: false, straight: 0 };
  }
  let bones = 0;
  for (let i = 0; i + 1 < chain.length; i += 1) {
    bones += chain[i].distanceTo(chain[i + 1]);
  }
  const straight = bones > 0 ? chain[0].distanceTo(chain[3]) / bones : 0;
  const tucked = middle.distanceTo(wrist) < chain[3].distanceTo(wrist) - POINT_MIDDLE_TUCK_M;
  return { pointing: straight >= POINT_INDEX_STRAIGHT && tucked, straight };
}

function stepCalibration(hands, nowMs) {
  let tooClose = false;
  for (const hand of ["left", "right"]) {
    const joints = hands[hand];
    const tipJoint = joints?.["index-finger-tip"];
    const pose = pointingPose(joints);
    const tip = tipJoint && pose.pointing ? tipJoint.position : null;
    const cursor = tipCursors[hand];
    cursor.visible = Boolean(tip);
    const result = sampler.step(tip ? { x: tip.x, y: tip.y, z: tip.z } : null, nowMs, hand);
    tooClose ||= result.tooClose;
    if (tip) {
      cursor.position.copy(tip);
      cursor.lookAt(renderer.xr.getCamera().getWorldPosition(_b));
      cursor.scale.setScalar(0.6 + result.progress * 1.4);
      cursor.material.color.set(result.tooClose ? 0xff8866 : 0xffffff);
    }
    if (result.sampled) {
      tick();
      sampleTipRadii.push(tipJoint.radius || DEFAULT_TIP_RADIUS_M);
      const marker = new THREE.Mesh(sampleMarkerGeometry, sampleMarkerMaterial);
      marker.position.set(result.sampled.x, result.sampled.y, result.sampled.z);
      sampleMarkers.add(marker);
      // Span allowed between two tracked tips on the largest accepted ball.
      const stray = strayPointIndex(sampler.samples, MAX_BALL_DIAMETER_M + 2 * (tipJoint.radius || DEFAULT_TIP_RADIUS_M) + STRAY_SLACK_M);
      if (stray >= 0) {
        const p = sampler.samples[stray];
        logXrEvent({ event: "ball.sample.dropped", index: stray, x: round(p.x), y: round(p.y), z: round(p.z) });
        sampler.drop(stray);
        sampleTipRadii.splice(stray, 1);
        sampleMarkers.remove(sampleMarkers.children[stray]);
        strayNoticeUntilMs = nowMs + STRAY_NOTICE_MS;
      }
      const dip = joints["index-finger-phalanx-distal"]?.position;
      logXrEvent({
        event: "ball.sample",
        n: sampler.samples.length,
        hand,
        x: round(result.sampled.x),
        y: round(result.sampled.y),
        z: round(result.sampled.z),
        tipRadiusMm: Math.round((tipJoint.radius || 0) * 10000) / 10,
        tipToDipMm: dip ? Math.round(dip.distanceTo(tipJoint.position) * 1000) : null,
        straight: Math.round(pose.straight * 100) / 100,
        audio: tickAudio?.state ?? "none"
      });
      break;
    }
  }
  const n = sampler.samples.length;
  setLabel(nowMs < strayNoticeUntilMs
    ? `A point was off the ball and is dropped:\ntouch the ball again (${n} of ${CALIBRATION_SAMPLES})`
    : tooClose
    ? `Point ${n + 1} of ${CALIBRATION_SAMPLES}: move at least 8 cm\nfrom the last point`
    : `Calibrate: point with either index finger and\nhold it still on the ball (${n} of ${CALIBRATION_SAMPLES}).\nSpread them: top, front, both sides, low`);
  if (!sampler.done()) {
    return;
  }
  const padM = sampleTipRadii.length
    ? sampleTipRadii.reduce((a, b) => a + b, 0) / sampleTipRadii.length
    : DEFAULT_TIP_RADIUS_M;
  const free = fitSphere(sampler.samples);
  // Five points nearly always fit some sphere, so a stray point shows up as a
  // ball too big, not as noise: past the cap, fit the centre of a typical ball
  // and let its residual judge the points.
  const capped = !BALL_DIAMETER_M && Boolean(free) && free.radius - padM > MAX_BALL_DIAMETER_M / 2;
  const givenDiameter = BALL_DIAMETER_M || (capped ? CAPPED_BALL_DIAMETER_M : 0);
  const candidate = givenDiameter
    ? fitSphereFixedRadius(sampler.samples, givenDiameter / 2 + padM, _head)
    : free;
  const verdict = judgeFit(candidate, { radiusGiven: Boolean(givenDiameter) });
  logXrEvent({
    event: "ball.fit",
    verdict,
    capped,
    fixedDiameterCm: BALL_DIAMETER_M ? Math.round(BALL_DIAMETER_M * 100) : null,
    freeRadiusMm: free ? Math.round(free.radius * 1000) : null,
    radiusMm: candidate ? Math.round(candidate.radius * 1000) : null,
    tipRadiusMm: Math.round(padM * 10000) / 10,
    rmsMm: candidate ? Math.round(candidate.rms * 10000) / 10 : null,
    center: candidate ? [round(candidate.center.x), round(candidate.center.y), round(candidate.center.z)] : null
  });
  if (verdict !== "ok") {
    sampler.reset(sampler.samples.slice(-1));
    sampleMarkers.clear();
    setLabel(verdict === "radius"
      ? `Fit radius ${candidate ? Math.round(candidate.radius * 100) : "?"} cm is off; again,\nspread the points wider`
      : "Fit too noisy; again, hold each point stiller");
    return;
  }
  acceptFit(candidate, padM);
}

function acceptFit(candidate, padM = 0) {
  fit = candidate;
  tipRadiusM = padM;
  ballRadius = candidate.radius - padM;
  sampleMarkers.clear();
  ballGroup.position.set(candidate.center.x, candidate.center.y, candidate.center.z);
  fitWire.scale.setScalar(ballRadius);
  fitWire.visible = true;
  applyBallSkin();
  ballGroup.visible = true;
  tipCursors.left.visible = false;
  tipCursors.right.visible = false;
  rebuildTiles();
  setPhase("ready");
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}

// --- Label placement ----------------------------------------------------------

const _head = new THREE.Vector3();
const _fwd = new THREE.Vector3();

const _toHead = new THREE.Vector3();
// The label's centre: this far out past the ball's front edge, and this far
// below its lowest point.
const LABEL_IN_FRONT_M = 0.04;
const LABEL_BELOW_M = 0.08;

function placeLabel(viewer) {
  viewer.getWorldPosition(_head);
  viewer.getWorldDirection(_fwd);
  _fwd.y = 0;
  if (_fwd.lengthSq() < 1e-6) {
    _fwd.set(0, 0, -1);
  }
  _fwd.normalize();
  let target;
  if (phase === "ready" && ballGroup.visible) {
    // Below the ball, just beyond its front edge: under it the stand is in the
    // way (depthTest: false hid that), in front of it the text covers it.
    _toHead.copy(_head).sub(ballGroup.position);
    _toHead.y = 0;
    if (_toHead.lengthSq() < 1e-6) {
      _toHead.copy(_fwd).negate();
    }
    _toHead.normalize();
    target = ballGroup.position.clone().addScaledVector(_toHead, ballRadius + LABEL_IN_FRONT_M);
    target.y -= ballRadius + LABEL_BELOW_M;
  } else {
    target = _head.clone().addScaledVector(_fwd, 0.6);
    target.y -= 0.22;
  }
  // Eased, so it trails the head instead of being glued to it.
  label.position.lerp(target, label.userData.placed ? 0.08 : 1);
  label.userData.placed = true;
  label.lookAt(_head);
}

// --- Desktop simulation -------------------------------------------------------

const pointer = { x: 0, y: 0, down: false, shift: false, alt: false, over: false };
const raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _sphere = new THREE.Sphere();
// Alt-drag: a second fingertip held still this far to the left of where the
// drag began, so the mouse turns and stretches the pair like a two-finger twist.
const DESKTOP_SECOND_TIP_M = 0.06;
let desktopAnchor = null;

function onPointer(event) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  pointer.shift = event.shiftKey;
  pointer.alt = event.altKey;
  pointer.over = true;
  if (event.type === "pointerdown" && event.button === 0) {
    pointer.down = true;
  } else if (event.type === "pointerup" || event.type === "pointercancel") {
    pointer.down = false;
  }
}

function mouseOnBall() {
  _ndc.set(pointer.x, pointer.y);
  raycaster.setFromCamera(_ndc, camera);
  _sphere.set(ballGroup.position, ballRadius);
  return raycaster.ray.intersectSphere(_sphere, new THREE.Vector3());
}

// The wheel zooms the selected tile while the mouse is over it.
function onWheel(event) {
  const tile = tiles[selectedTile];
  const hit = tile && renderer.xr.isPresenting === false ? mouseOnBall() : null;
  if (!hit || tileAt(hit.sub(ballGroup.position).normalize()) !== selectedTile) {
    return;
  }
  event.preventDefault();
  setTileTransform(tile, tile.zoom * Math.exp(-event.deltaY * WHEEL_ZOOM_PER_PX), tile.roll);
}

// The point on the ball under the mouse stands in for the right fingertip: on
// the surface while the button is down, 2 cm in while Shift is held too (a
// press). With Alt, a still left fingertip joins it (two fingers).
function desktopTips() {
  if (!pointer.down || !pointer.over) {
    desktopAnchor = null;
    return { left: null, right: null };
  }
  const hit = mouseOnBall();
  if (!hit) {
    desktopAnchor = null;
    return { left: null, right: null };
  }
  const depth = pointer.shift && !pointer.alt ? -0.02 : 0;
  const right = hit.clone().sub(ballGroup.position).setLength(ballRadius + depth).add(ballGroup.position);
  if (!pointer.alt) {
    desktopAnchor = null;
    return { left: null, right };
  }
  desktopAnchor ??= hit.clone().sub(ballGroup.position).add(new THREE.Vector3(-DESKTOP_SECOND_TIP_M, 0, 0))
    .setLength(ballRadius).add(ballGroup.position);
  return { left: desktopAnchor.clone(), right };
}

// --- Frame --------------------------------------------------------------------

let active = false;
let lastNowMs = 0;

function enterBallMode() {
  if (active) {
    return;
  }
  active = true;
  for (const type of ["pointerdown", "keydown"]) {
    window.addEventListener(type, unlockTickAudio, { capture: true });
  }
  worldGroup.visible = false;
  sphereGroup.visible = false;
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    canvas.addEventListener(type, onPointer);
  }
  canvas.addEventListener("pointerleave", () => {
    pointer.over = false;
  });
  canvas.addEventListener("wheel", onWheel, { passive: false });
  for (const type of ["keydown", "keyup"]) {
    window.addEventListener(type, (event) => {
      pointer.shift = event.shiftKey;
      pointer.alt = event.altKey;
    });
  }
  window.addEventListener("keydown", (event) => {
    const typing = event.target instanceof HTMLElement && event.target.closest("input, textarea, [contenteditable]");
    if (event.key === "b" && !typing && !event.metaKey && !event.ctrlKey) {
      nextBallSkin();
    }
  });
  useDesktopBall();
}

function useDesktopBall() {
  acceptFit({ center: { x: DESKTOP_BALL_CENTER.x, y: DESKTOP_BALL_CENTER.y, z: DESKTOP_BALL_CENTER.z }, radius: DESKTOP_BALL_RADIUS, rms: 0 });
  fitWire.visible = false;
  setLabel("Ball (desktop): drag to spin,\nShift-press to select an image,\nwheel to zoom it, Alt-drag to turn it\nB: change the ball");
}

function onBallSessionStart() {
  const session = renderer.xr.getSession();
  for (const type of ["selectstart", "squeezestart"]) {
    session?.addEventListener(type, unlockTickAudio);
  }
  setPassthrough(true);
  label.userData.placed = false;
  startCalibration("session-start");
}

function onBallSessionEnd() {
  startCalibration("session-end");
  for (const occ of handOccluders) {
    occ.group.visible = false;
  }
  useDesktopBall();
}

function renderBallFrame(dt) {
  enterBallMode();
  const nowMs = performance.now();
  const frameDt = lastNowMs ? (nowMs - lastNowMs) / 1000 : dt;
  lastNowMs = nowMs;
  if (state.extractedItems !== tilesSource && state.extractedItems?.length && phase === "ready") {
    rebuildTiles();
  }
  const presenting = renderer.xr.isPresenting;
  if (presenting) {
    updatePassthrough();
    const hands = readHands(renderer.xr.getFrame(), renderer.xr.getReferenceSpace());
    updateOccluders(hands);
    const viewer = renderer.xr.getCamera();
    placeLabel(viewer);
    viewer.getWorldPosition(_head);
    const redo = phase === "ready"
      && palmAwayOpen(hands.left, "left", _head) && palmAwayOpen(hands.right, "right", _head)
      && handClearOfBall(hands.left) && handClearOfBall(hands.right);
    if (redo) {
      redoSinceMs ??= nowMs;
      if (nowMs - redoSinceMs >= REDO_HOLD_MS && phase === "ready") {
        redoSinceMs = null;
        startCalibration("palms");
      }
    } else {
      redoSinceMs = null;
    }
    const exitProgress = stepControllers(nowMs, frameDt);
    if (exitProgress !== null) {
      setLabel(`Leaving VR… ${Math.round(exitProgress * 100)}%`);
    } else if (phase === "calibrating") {
      stepCalibration(hands, nowMs);
    } else {
      setLabel(`Ball r ${Math.round(ballRadius * 1000)} mm, fit ±${(fit?.rms * 1000 || 0).toFixed(1)} mm\nTwo fingers on one image: zoom and turn it\nOn two images: turn the ball\nA: recalibrate   B: ball type   X (hold): exit`);
      const tips = {
        left: hands.left?.["index-finger-tip"]?.position || null,
        right: hands.right?.["index-finger-tip"]?.position || null
      };
      stepTouches(tips, nowMs, frameDt);
      showTrackedTips(hands);
    }
  } else {
    camera.position.set(0, 0, 0);
    camera.quaternion.identity();
    placeLabel(camera);
    stepTouches(desktopTips(), nowMs, frameDt);
  }
  stepInertia(frameDt);
}

// The selected tile's vertices against the fitted surface (mm): every one
// should sit TILE_LIFT_M + SELECTED_LIFT_M out, however far it is zoomed.
function selectedSurfaceOffsetMm() {
  const tile = tiles[selectedTile];
  if (!tile) {
    return null;
  }
  tile.mesh.updateWorldMatrix(true, false);
  const positions = tile.mesh.geometry.getAttribute("position");
  const p = new THREE.Vector3();
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < positions.count; i += 1) {
    p.fromBufferAttribute(positions, i).applyMatrix4(tile.mesh.matrixWorld);
    const off = (p.distanceTo(ballGroup.position) - ballRadius) * 1000;
    min = Math.min(min, off);
    max = Math.max(max, off);
  }
  // Triangle centres: the flat faces dip below the vertices.
  const index = tile.mesh.geometry.getIndex();
  const q = new THREE.Vector3();
  let centreMin = Infinity;
  for (let i = 0; i < index.count; i += 3) {
    q.set(0, 0, 0);
    for (let k = 0; k < 3; k += 1) {
      q.add(p.fromBufferAttribute(positions, index.getX(i + k)));
    }
    q.multiplyScalar(1 / 3).applyMatrix4(tile.mesh.matrixWorld);
    centreMin = Math.min(centreMin, (q.distanceTo(ballGroup.position) - ballRadius) * 1000);
  }
  return { min, max, centreMin };
}

// For the headless check: where things are, without reaching into the scene.
function ballDebugState() {
  const tile = tiles[selectedTile];
  return {
    phase,
    gesture,
    radius: ballRadius,
    center: ballGroup.position.toArray(),
    tiles: tiles.length,
    loaded: tiles.filter((t) => t.mesh.material.map).length,
    rebuilds,
    selectedTile,
    selected: tile
      ? { zoom: tile.zoom, rollDeg: (tile.roll * 180) / Math.PI, arcDeg: ((Math.max(tile.w, tile.h) * tile.zoom) / ballRadius) * 180 / Math.PI, offsetMm: selectedSurfaceOffsetMm() }
      : null,
    spin: tilesGroup.quaternion.toArray(),
    contact: trackers.right.phase
  };
}

export { renderBallFrame, onBallSessionStart, onBallSessionEnd, ballDebugState };
