// Ball mode (?ball=1): the pure parts, three-free so Node tests can import them.
// Points are {x, y, z} in metres; quaternions are [x, y, z, w].

// --- Sphere fit ---------------------------------------------------------------

// Least-squares sphere through points: an algebraic fit (linear in centre and
// x²+y²+z² terms) as the start, then Gauss-Newton on the geometric residuals
// |p - c| - r, which the algebraic fit only approximates when the points cover
// a small cap (fingertip samples on the top of a ball). Null when the points
// are too few or degenerate (all on one plane or line).
export function fitSphere(points) {
  if (!Array.isArray(points) || points.length < 4) {
    return null;
  }
  const start = algebraicSphere(points);
  if (!start) {
    return null;
  }
  let { cx, cy, cz, r } = start;
  for (let iter = 0; iter < 20; iter += 1) {
    // Normal equations J^T J d = -J^T res for params (cx, cy, cz, r).
    const jtj = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
    const jtr = [0, 0, 0, 0];
    for (const p of points) {
      const dx = p.x - cx;
      const dy = p.y - cy;
      const dz = p.z - cz;
      const dist = Math.hypot(dx, dy, dz);
      if (dist < 1e-9) {
        return null;
      }
      const res = dist - r;
      const j = [-dx / dist, -dy / dist, -dz / dist, -1];
      for (let a = 0; a < 4; a += 1) {
        jtr[a] += j[a] * res;
        for (let b = 0; b < 4; b += 1) {
          jtj[a][b] += j[a] * j[b];
        }
      }
    }
    const step = solve4(jtj, jtr.map((v) => -v));
    if (!step) {
      break;
    }
    cx += step[0];
    cy += step[1];
    cz += step[2];
    r += step[3];
    if (Math.hypot(step[0], step[1], step[2], step[3]) < 1e-9) {
      break;
    }
  }
  if (!(r > 0) || !Number.isFinite(cx + cy + cz + r)) {
    return null;
  }
  let sq = 0;
  for (const p of points) {
    const res = Math.hypot(p.x - cx, p.y - cy, p.z - cz) - r;
    sq += res * res;
  }
  return { center: { x: cx, y: cy, z: cz }, radius: r, rms: Math.sqrt(sq / points.length) };
}

// Sphere of a known radius (?ballcm=): fits the centre only. Five fingertip
// points on one cap pin the surface under them well but the radius badly, and a
// radius that is a little off then mostly bends the far side, not the touched
// side. Fixed radius has two mirror solutions for points on one cap: the centre
// is the one farther from `viewer` (the head at calibration), the side the ball is on.
export function fitSphereFixedRadius(points, radius, viewer = null) {
  if (!Array.isArray(points) || points.length < 3 || !(radius > 0)) {
    return null;
  }
  const n = points.length;
  const mean = points.reduce((acc, p) => ({ x: acc.x + p.x / n, y: acc.y + p.y / n, z: acc.z + p.z / n }), { x: 0, y: 0, z: 0 });
  const starts = [];
  const free = fitSphere(points);
  if (free) {
    starts.push(free.center);
  }
  if (viewer) {
    const d = { x: mean.x - viewer.x, y: mean.y - viewer.y, z: mean.z - viewer.z };
    const len = Math.hypot(d.x, d.y, d.z) || 1;
    starts.push({ x: mean.x + (d.x / len) * radius, y: mean.y + (d.y / len) * radius, z: mean.z + (d.z / len) * radius });
  }
  let best = null;
  for (const start of starts) {
    const fit = fixedRadiusFrom(points, radius, start);
    if (!fit) {
      continue;
    }
    if (viewer && distSq(fit.center, viewer) < distSq(mean, viewer)) {
      continue; // the mirror solution, on the viewer's side of the points
    }
    if (!best || fit.rms < best.rms) {
      best = fit;
    }
  }
  return best;
}

// Gauss-Newton on the centre with r held: residuals |p - c| - r.
function fixedRadiusFrom(points, r, start) {
  let { x: cx, y: cy, z: cz } = start;
  for (let iter = 0; iter < 30; iter += 1) {
    const jtj = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 1]];
    const jtr = [0, 0, 0, 0];
    for (const p of points) {
      const dx = p.x - cx;
      const dy = p.y - cy;
      const dz = p.z - cz;
      const dist = Math.hypot(dx, dy, dz);
      if (dist < 1e-9) {
        return null;
      }
      const res = dist - r;
      const j = [-dx / dist, -dy / dist, -dz / dist];
      for (let a = 0; a < 3; a += 1) {
        jtr[a] += j[a] * res;
        for (let b = 0; b < 3; b += 1) {
          jtj[a][b] += j[a] * j[b];
        }
      }
    }
    const step = solve4(jtj, jtr.map((v) => -v));
    if (!step) {
      return null;
    }
    cx += step[0];
    cy += step[1];
    cz += step[2];
    if (Math.hypot(step[0], step[1], step[2]) < 1e-9) {
      break;
    }
  }
  if (!Number.isFinite(cx + cy + cz)) {
    return null;
  }
  let sq = 0;
  for (const p of points) {
    const res = Math.hypot(p.x - cx, p.y - cy, p.z - cz) - r;
    sq += res * res;
  }
  return { center: { x: cx, y: cy, z: cz }, radius: r, rms: Math.sqrt(sq / points.length) };
}

function distSq(a, b) {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function algebraicSphere(points) {
  // x² + y² + z² = 2cx·x + 2cy·y + 2cz·z + k, with k = r² - |c|².
  const ata = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  const atb = [0, 0, 0, 0];
  for (const p of points) {
    const row = [2 * p.x, 2 * p.y, 2 * p.z, 1];
    const rhs = p.x * p.x + p.y * p.y + p.z * p.z;
    for (let a = 0; a < 4; a += 1) {
      atb[a] += row[a] * rhs;
      for (let b = 0; b < 4; b += 1) {
        ata[a][b] += row[a] * row[b];
      }
    }
  }
  const sol = solve4(ata, atb);
  if (!sol) {
    return null;
  }
  const [cx, cy, cz, k] = sol;
  const r2 = k + cx * cx + cy * cy + cz * cz;
  return r2 > 0 ? { cx, cy, cz, r: Math.sqrt(r2) } : null;
}

// Gaussian elimination with partial pivoting; null when singular.
function solve4(m, v) {
  const a = m.map((row, i) => [...row, v[i]]);
  const n = 4;
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) {
        pivot = row;
      }
    }
    if (Math.abs(a[pivot][col]) < 1e-12) {
      return null;
    }
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let row = 0; row < n; row += 1) {
      if (row === col) {
        continue;
      }
      const f = a[row][col] / a[col][col];
      for (let k = col; k <= n; k += 1) {
        a[row][k] -= f * a[col][k];
      }
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

// Plausible for Tim's 55 cm ball and still forgiving of hand-tracking noise.
export const FIT_RADIUS_MIN_M = 0.2;
export const FIT_RADIUS_MAX_M = 0.4;
export const FIT_RMS_MAX_M = 0.01;

// "ok" | "radius" | "residual" | "degenerate"
// A radius given with ?ballcm= is not judged.
export function judgeFit(fit, { radiusGiven = false } = {}) {
  if (!fit) {
    return "degenerate";
  }
  if (!radiusGiven && (fit.radius < FIT_RADIUS_MIN_M || fit.radius > FIT_RADIUS_MAX_M)) {
    return "radius";
  }
  return fit.rms > FIT_RMS_MAX_M ? "residual" : "ok";
}

// --- Calibration sampling -----------------------------------------------------

export const CALIBRATION_STILL_MS = 600;
export const CALIBRATION_MAX_DRIFT_M = 0.003;
export const CALIBRATION_MIN_SPACING_M = 0.08;
// Seven, not five: four points always fit a sphere exactly, so five clustered
// ones can pass with a low residual and still be centimetres off.
export const CALIBRATION_SAMPLES = 7;

// Takes a sample when the fingertip has stayed within maxDriftM of where the
// still spell began for stillMs, and is at least minSpacingM from every earlier
// sample. step() returns { sampled, progress (0..1 of the still spell), tooClose }.
export function createCalibrationSampler({
  stillMs = CALIBRATION_STILL_MS,
  maxDriftM = CALIBRATION_MAX_DRIFT_M,
  minSpacingM = CALIBRATION_MIN_SPACING_M,
  count = CALIBRATION_SAMPLES
} = {}) {
  const samples = [];
  // Points that count as taken until the next sample: after a rejected fit the
  // finger is still on its last point, which must not start the retry.
  let keepAway = [];
  // One still-spell per finger (key), so either hand can place the next point.
  const anchors = new Map();
  // After a sample the finger must leave (beyond the spacing) before the same
  // spot could count again; tooClose below covers that.
  function step(tip, nowMs, key = "") {
    if (!tip || samples.length >= count) {
      anchors.delete(key);
      return { sampled: null, progress: 0, tooClose: false };
    }
    let anchor = anchors.get(key);
    if (!anchor || dist(tip, anchor.at) > maxDriftM) {
      anchor = { at: { ...tip }, ms: nowMs };
      anchors.set(key, anchor);
    }
    const tooClose = samples.concat(keepAway).some((s) => dist(s, anchor.at) < minSpacingM);
    const held = nowMs - anchor.ms;
    if (!tooClose && held >= stillMs) {
      const sample = { ...anchor.at };
      samples.push(sample);
      anchors.clear();
      keepAway = [];
      return { sampled: sample, progress: 1, tooClose: false };
    }
    return { sampled: null, progress: tooClose ? 0 : Math.min(held / stillMs, 1), tooClose };
  }
  return {
    step,
    samples,
    done: () => samples.length >= count,
    drop(index) {
      samples.splice(index, 1);
    },
    reset(keepAwayFrom = []) {
      samples.length = 0;
      anchors.clear();
      keepAway = keepAwayFrom.map((p) => ({ ...p }));
    }
  };
}

// No two points on a ball are further apart than its diameter, so a point
// that is, from some other, is off the ball (a hand resting elsewhere). Returns
// the index of the point in the most such pairs, the lower one on a tie (stray
// points come from a hand hanging at the side), or -1.
export function strayPointIndex(points, maxSpanM) {
  const count = points.map(() => 0);
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      if (dist(points[i], points[j]) > maxSpanM) {
        count[i] += 1;
        count[j] += 1;
      }
    }
  }
  let worst = -1;
  count.forEach((c, i) => {
    if (c > 0 && (worst < 0 || c > count[worst] || (c === count[worst] && points[i].y < points[worst].y))) {
      worst = i;
    }
  });
  return worst;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// --- Touch and press ----------------------------------------------------------

// Signed distance of the fingertip from the fitted surface: positive outside.
export const TOUCH_ENTER_M = 0.015;
// A little hysteresis so tracking jitter at the threshold does not flicker.
export const TOUCH_EXIT_M = 0.025;
export const PRESS_DEPTH_M = 0.015;
// A press must come from a contact that has hardly travelled over the surface…
export const PRESS_MAX_TRAVEL_M = 0.02;
// …and a fingertip that is roughly still when it reaches press depth, and stays
// there this long: a drag that starts deep is moving before the hold is up.
export const PRESS_MAX_SPEED_MPS = 0.15;
export const PRESS_HOLD_MS = 120;

// One per fingertip. Phase, written only by setPhase():
//   "free"     — not touching
//   "touching" — on the surface; moving it spins the images
//   "pressed"  — pushed in past PRESS_DEPTH_M; stays until the finger leaves,
//                so one push selects once
// step() returns { phase, event }, event one of null | "touchstart" | "press" | "release".
export function createTouchTracker({
  enterM = TOUCH_ENTER_M,
  exitM = TOUCH_EXIT_M,
  pressDepthM = PRESS_DEPTH_M,
  pressMaxTravelM = PRESS_MAX_TRAVEL_M,
  pressMaxSpeed = PRESS_MAX_SPEED_MPS,
  pressHoldMs = PRESS_HOLD_MS
} = {}) {
  let phase = "free";
  let travel = 0;
  let deepSinceMs = null;
  let lastTip = null;
  let lastMs = 0;
  function setPhase(value) {
    phase = value;
  }
  function step({ tip, signedDistM, nowMs }) {
    if (!tip || !Number.isFinite(signedDistM)) {
      const wasTouching = phase !== "free";
      reset();
      return { phase, event: wasTouching ? "release" : null };
    }
    const dtS = lastTip ? Math.max((nowMs - lastMs) / 1000, 1e-3) : 0;
    const moved = lastTip ? dist(tip, lastTip) : 0;
    const speed = dtS > 0 ? moved / dtS : 0;
    lastTip = { ...tip };
    lastMs = nowMs;
    if (phase === "free") {
      if (signedDistM <= enterM) {
        setPhase("touching");
        travel = 0;
        deepSinceMs = null;
        return { phase, event: "touchstart" };
      }
      return { phase, event: null };
    }
    if (signedDistM > exitM) {
      setPhase("free");
      return { phase, event: "release" };
    }
    travel += moved;
    const deepAndStill = phase === "touching"
      && signedDistM <= -pressDepthM
      && travel <= pressMaxTravelM
      && speed <= pressMaxSpeed;
    if (!deepAndStill) {
      deepSinceMs = null;
      return { phase, event: null };
    }
    deepSinceMs ??= nowMs;
    if (nowMs - deepSinceMs >= pressHoldMs) {
      setPhase("pressed");
      return { phase, event: "press" };
    }
    return { phase, event: null };
  }
  function reset() {
    setPhase("free");
    travel = 0;
    lastTip = null;
    deepSinceMs = null;
  }
  return { step, reset, get phase() { return phase; }, get travel() { return travel; } };
}

// --- Trackball ----------------------------------------------------------------

// Rotation taking unit vector a to unit vector b (shortest arc).
export function quatFromUnitVectors(a, b) {
  const d = a.x * b.x + a.y * b.y + a.z * b.z;
  if (d < -0.999999) {
    // Opposite: any axis perpendicular to a.
    let ax = 0;
    let ay = -a.z;
    let az = a.y;
    if (Math.hypot(ax, ay, az) < 1e-6) {
      ax = a.z;
      ay = 0;
      az = -a.x;
    }
    const len = Math.hypot(ax, ay, az);
    return [ax / len, ay / len, az / len, 0];
  }
  const x = a.y * b.z - a.z * b.y;
  const y = a.z * b.x - a.x * b.z;
  const z = a.x * b.y - a.y * b.x;
  const w = 1 + d;
  const len = Math.hypot(x, y, z, w);
  return [x / len, y / len, z / len, w / len];
}

// Axis-angle (axis * angle, radians) of a unit quaternion.
export function quatToRotationVector(q) {
  // q and -q are the same rotation; take the one with w >= 0 (the short way).
  const sign = q[3] < 0 ? -1 : 1;
  const [x, y, z] = [q[0] * sign, q[1] * sign, q[2] * sign];
  const w = Math.min(q[3] * sign, 1);
  const s = Math.sqrt(Math.max(1 - w * w, 0));
  if (s < 1e-9) {
    return { x: 0, y: 0, z: 0 };
  }
  const angle = 2 * Math.acos(w);
  return { x: (x / s) * angle, y: (y / s) * angle, z: (z / s) * angle };
}

export function quatFromRotationVector(v) {
  const angle = Math.hypot(v.x, v.y, v.z);
  if (angle < 1e-12) {
    return [0, 0, 0, 1];
  }
  const s = Math.sin(angle / 2) / angle;
  return [v.x * s, v.y * s, v.z * s, Math.cos(angle / 2)];
}

// Spin after release: angular velocity (rad/s as a rotation vector) decays with
// this time constant and stops below SPIN_STOP_RADPS.
export const SPIN_DECAY_S = 0.6;
export const SPIN_STOP_RADPS = 0.02;

export function decaySpin(omega, dtS, tauS = SPIN_DECAY_S) {
  const k = Math.exp(-dtS / tauS);
  const next = { x: omega.x * k, y: omega.y * k, z: omega.z * k };
  return Math.hypot(next.x, next.y, next.z) < SPIN_STOP_RADPS ? { x: 0, y: 0, z: 0 } : next;
}

// --- Tile layout --------------------------------------------------------------

// The lowest tile centre, as a height on the unit sphere: the bottom third of a
// ball on a stand is hard to reach, so tiles cover y from +1 down to -1/3.
export const TILE_Y_MIN = -1 / 3;
export const TILE_MAX_SIZE_M = 0.2;

// Directions (unit vectors, y up) for n tiles spread evenly over the band, and
// the tile edge length for a ball of `radius`. Fibonacci spiral over the band's
// area, which is uniform in y.
export function layoutTiles(n, radius) {
  if (!(n > 0)) {
    return { dirs: [], size: 0 };
  }
  const golden = Math.PI * (3 - Math.sqrt(5));
  const dirs = [];
  for (let i = 0; i < n; i += 1) {
    const y = 1 - ((i + 0.5) / n) * (1 - TILE_Y_MIN);
    const ring = Math.sqrt(Math.max(1 - y * y, 0));
    const theta = i * golden;
    dirs.push({ x: Math.cos(theta) * ring, y, z: Math.sin(theta) * ring });
  }
  const bandArea = 2 * Math.PI * radius * radius * (1 - TILE_Y_MIN);
  // 0.85 leaves a gap between neighbours; spiral cells are not squares.
  const size = Math.min(Math.sqrt(bandArea / n) * 0.85, TILE_MAX_SIZE_M);
  return { dirs, size };
}

// --- Two-finger zoom and roll -------------------------------------------------

// Fingertip directions closer than this (~5 mm on a 55 cm ball) make the
// separation ratio and the A→B direction noise, so they count as no change.
export const TWO_FINGER_MIN_SEP_RAD = 0.02;
// A zoomed tile never covers more than this much of the ball, edge to edge.
export const TILE_MAX_ARC_RAD = (100 * Math.PI) / 180;

function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a, b) {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
}

function unit(v) {
  const len = Math.hypot(v.x, v.y, v.z);
  return len > 1e-12 ? { x: v.x / len, y: v.y / len, z: v.z / len } : null;
}

function angleBetween(a, b) {
  const c = cross(a, b);
  return Math.atan2(Math.hypot(c.x, c.y, c.z), dot(a, b));
}

function rotateByQuat(v, q) {
  const [qx, qy, qz, qw] = q;
  // v + 2w(q×v) + 2 q×(q×v)
  const t = { x: 2 * (qy * v.z - qz * v.y), y: 2 * (qz * v.x - qx * v.z), z: 2 * (qx * v.y - qy * v.x) };
  return {
    x: v.x + qw * t.x + (qy * t.z - qz * t.y),
    y: v.y + qw * t.y + (qz * t.x - qx * t.z),
    z: v.z + qw * t.z + (qx * t.y - qy * t.x)
  };
}

// The midpoint direction of a and b, and the A→B direction in the tangent plane
// there; null when the fingers coincide or are opposite.
function midFrame(a, b) {
  const m = unit({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
  if (!m || angleBetween(a, b) < TWO_FINGER_MIN_SEP_RAD) {
    return null;
  }
  const d = sub(b, a);
  const along = dot(d, m);
  const t = unit({ x: d.x - m.x * along, y: d.y - m.y * along, z: d.z - m.z * along });
  return t ? { m, t } : null;
}

// Two fingertip directions (unit vectors from the ball centre) at the start and
// now: scale = how far apart they are now over then; roll = how far the A→B
// direction has turned about the outward normal at their midpoint, in (-π, π],
// positive anticlockwise seen from outside. The start direction is carried to
// the current midpoint along the shortest arc first, so both fingers sliding
// together over the ball is no roll. Degenerate inputs give { scale 1, roll 0 }.
// Roll beyond ±π is the caller's: accumulate frame-to-frame rolls.
export function twoFingerTransform(startA, startB, curA, curB) {
  const sep0 = angleBetween(startA, startB);
  const sep1 = angleBetween(curA, curB);
  const scale = sep0 >= TWO_FINGER_MIN_SEP_RAD && sep1 >= TWO_FINGER_MIN_SEP_RAD ? sep1 / sep0 : 1;
  const f0 = midFrame(startA, startB);
  const f1 = midFrame(curA, curB);
  if (!f0 || !f1) {
    return { scale, roll: 0 };
  }
  const carried = rotateByQuat(f0.t, quatFromUnitVectors(f0.m, f1.m));
  const roll = Math.atan2(dot(cross(carried, f1.t), f1.m), dot(carried, f1.t));
  return { scale, roll };
}

// A tile shrinks to this fraction of its own size.
export const TILE_MIN_ZOOM = 0.4;

// Zoom factor kept between TILE_MIN_ZOOM and TILE_MAX_ARC_RAD across.
export function clampTileZoom(zoom, baseArcRad) {
  const max = baseArcRad > 0 ? Math.max(1, TILE_MAX_ARC_RAD / baseArcRad) : 1;
  return Math.min(Math.max(Number.isFinite(zoom) ? zoom : 1, TILE_MIN_ZOOM), max);
}

// A point on the sphere of `radius` around +Z, from tangent-plane coordinates
// (s, t) in radians of arc (the exponential map): every point stays on the
// sphere and distances from the centre are true arc lengths, so a tile zoomed
// to cover a large part of the ball still lies on it.
export function spherePatchPoint(s, t, radius) {
  const angle = Math.hypot(s, t);
  if (angle < 1e-12) {
    return { x: 0, y: 0, z: radius };
  }
  const k = (Math.sin(angle) / angle) * radius;
  return { x: s * k, y: t * k, z: Math.cos(angle) * radius };
}
