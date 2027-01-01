// Depth spike pivot: tilt the selected sphere image about its own centre so its
// relief shows from an angle. The camera never moves. Pure and three-free, so
// Node tests can import it; sphere.js applies the angles, input.js and main.js
// feed it.
//
// Mode (`pivot.mode`), written only by setMode():
//   "idle"       — no tilt wanted; the angles ease back to 0
//   "desktop"    — a Cmd/Ctrl-drag stroke is tilting
//   "controller" — the right grip is held past GRIP_HOLD_SECONDS
// Every exit path ends in "idle": stroke or grip release, blur, leaving the
// sphere, a selection change, XR starting (desktop) or ending (controller).

// On by default (it works on flat images too); ?pivot=0 turns it off.
export function pivotEnabled(search = globalThis.location?.search || "") {
  return new URLSearchParams(search).get("pivot") !== "0";
}

// Cmd on a Mac (Ctrl-click is a right click there), Ctrl elsewhere. Help names it too.
export const PIVOT_USES_META = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || "");

export const PIVOT_MAX_RAD = (25 * Math.PI) / 180;
export const GRIP_HOLD_SECONDS = 0.3;
// Desktop drag distance (px) for the full ±25°.
export const DESKTOP_PX_FOR_MAX = 240;
const STICK_DEADZONE = 0.12;
// Exponential time constants: snappy while steering, ~0.3 s back to flat.
const FOLLOW_TAU_S = 0.05;
const RETURN_TAU_S = 0.1;

export const PivotMode = Object.freeze({ IDLE: "idle", DESKTOP: "desktop", CONTROLLER: "controller" });

function clampAngle(rad) {
  return Math.min(Math.max(rad, -PIVOT_MAX_RAD), PIVOT_MAX_RAD) + 0; // + 0: no -0
}

// Signs: +yaw turns the image's right edge away, +pitch turns its top edge away,
// i.e. the surface follows the drag or the stick.
export function stickToTilt(x, y) {
  const magnitude = Math.hypot(x, y);
  if (magnitude < STICK_DEADZONE) {
    return { yaw: 0, pitch: 0 };
  }
  const scale = Math.min(1, (magnitude - STICK_DEADZONE) / (1 - STICK_DEADZONE)) / magnitude;
  // xr-standard: stick up is negative y.
  return { yaw: clampAngle(x * scale * PIVOT_MAX_RAD), pitch: clampAngle(-y * scale * PIVOT_MAX_RAD) };
}

export function dragToTilt(dxPx, dyPx) {
  const perPx = PIVOT_MAX_RAD / DESKTOP_PX_FOR_MAX;
  // Screen y grows downwards; dragging up is +pitch.
  return { yaw: clampAngle(dxPx * perPx), pitch: clampAngle(-dyPx * perPx) };
}

// Right grip, tap vs hold. `phase`: "up" | "pressed" (down, not yet a hold) |
// "held". A tap fires on release, so it costs the old toggle up to 0.3 s.
export function createGripState() {
  return { phase: "up", seconds: 0 };
}

export function stepGrip(grip, pressed, dtS) {
  const events = { tap: false, holdStart: false, holdEnd: false };
  if (grip.phase === "up") {
    return { grip: pressed ? { phase: "pressed", seconds: 0 } : grip, ...events };
  }
  if (!pressed) {
    return {
      grip: createGripState(),
      ...events,
      tap: grip.phase === "pressed",
      holdEnd: grip.phase === "held"
    };
  }
  if (grip.phase === "held") {
    return { grip, ...events };
  }
  const seconds = grip.seconds + dtS;
  if (seconds >= GRIP_HOLD_SECONDS) {
    return { grip: { phase: "held", seconds }, ...events, holdStart: true };
  }
  return { grip: { phase: "pressed", seconds }, ...events };
}

export function createDepthPivot() {
  const pivot = {
    mode: PivotMode.IDLE,
    selectedIndex: -1,
    targetYaw: 0,
    targetPitch: 0,
    yaw: 0,
    pitch: 0
  };

  function setMode(mode, selectedIndex = -1) {
    pivot.mode = mode;
    pivot.selectedIndex = mode === PivotMode.IDLE ? -1 : selectedIndex;
    pivot.targetYaw = 0;
    pivot.targetPitch = 0;
  }

  return {
    get mode() {
      return pivot.mode;
    },
    get yaw() {
      return pivot.yaw;
    },
    get pitch() {
      return pivot.pitch;
    },
    isActive() {
      return pivot.mode !== PivotMode.IDLE;
    },
    start(mode, selectedIndex) {
      if (mode === PivotMode.IDLE || selectedIndex < 0) {
        return false;
      }
      setMode(mode, selectedIndex);
      return true;
    },
    // Ends only the named mode, so a stale release from the other input cannot
    // cancel a live tilt. No argument ends whatever is running.
    end(mode = null) {
      if (pivot.mode !== PivotMode.IDLE && (mode === null || mode === pivot.mode)) {
        setMode(PivotMode.IDLE);
      }
    },
    setTarget({ yaw, pitch }) {
      if (pivot.mode === PivotMode.IDLE) {
        return;
      }
      pivot.targetYaw = clampAngle(yaw);
      pivot.targetPitch = clampAngle(pitch);
    },
    // Per frame: the exit guards, then ease towards the target (0 when idle).
    step(dtS, { inSphere, selectedIndex, xrPresenting }) {
      if (
        pivot.mode !== PivotMode.IDLE
        && (
          !inSphere
          || selectedIndex !== pivot.selectedIndex
          || (pivot.mode === PivotMode.DESKTOP && xrPresenting)
          || (pivot.mode === PivotMode.CONTROLLER && !xrPresenting)
        )
      ) {
        setMode(PivotMode.IDLE);
      }
      const tau = pivot.mode === PivotMode.IDLE ? RETURN_TAU_S : FOLLOW_TAU_S;
      const k = 1 - Math.exp(-Math.max(dtS, 0) / tau);
      pivot.yaw += (pivot.targetYaw - pivot.yaw) * k;
      pivot.pitch += (pivot.targetPitch - pivot.pitch) * k;
      if (pivot.mode === PivotMode.IDLE && Math.abs(pivot.yaw) < 1e-4 && Math.abs(pivot.pitch) < 1e-4) {
        pivot.yaw = 0;
        pivot.pitch = 0;
      }
      return { yaw: pivot.yaw, pitch: pivot.pitch };
    }
  };
}

// The app's one pivot.
export const depthPivot = createDepthPivot();
