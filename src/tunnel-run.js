// Where a new tunnel run starts along the path.
//
// A new run continues from where the exit flight left the camera; resetting to
// a fixed ring would teleport it the moment a request is issued. Ring 5 is only
// the fallback: the path is finite, so when too little remains for the panels,
// lead-in and exit, the camera goes back to the start.
//
// Pure: no DOM, no three.js, no state.

import {
  IMAGE_SPAWN_MAX_INTERVAL_MS,
  IMAGE_SPAWN_MAX_LOADS_IN_FLIGHT,
  IMAGE_SPAWN_SPACING_RINGS,
  SPHERE_ENTRY_LEAD_RINGS,
  SPHERE_EXIT_DISTANCE_RINGS
} from "./constants.js";

export const TUNNEL_RUN_START_RING = 5;

// Lead-in, exit flight, and room for the panels that spawn between them.
export const TUNNEL_RUN_RUNWAY_RINGS =
  SPHERE_ENTRY_LEAD_RINGS + SPHERE_EXIT_DISTANCE_RINGS + 200;

export function tunnelRunStartRing({
  currentRing = TUNNEL_RUN_START_RING,
  maxCameraRing = 0,
  runwayRings = TUNNEL_RUN_RUNWAY_RINGS
} = {}) {
  const ring = Number(currentRing);
  const max = Number(maxCameraRing);
  const runway = Number(runwayRings);
  if (!Number.isFinite(ring) || ring <= TUNNEL_RUN_START_RING) {
    return TUNNEL_RUN_START_RING;
  }
  if (!Number.isFinite(max) || !Number.isFinite(runway)) {
    return TUNNEL_RUN_START_RING;
  }
  return ring + runway <= max ? ring : TUNNEL_RUN_START_RING;
}

// The sphere exit accelerates to SPHERE_EXIT_MAX_SPEED but the next run wants
// DEFAULT_CAMERA_SPEED; snapping between them is a visible jump, so ease the
// speed back over about a second.
export const TUNNEL_SPEED_EASE_TAU_S = 0.3;
export const TUNNEL_SPEED_EASE_EPSILON = 0.1;

export function easeTunnelSpeed(current, target, dt, tau = TUNNEL_SPEED_EASE_TAU_S) {
  const from = Number(current);
  const to = Number(target);
  const step = Number(dt);
  const time = Number(tau);
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return { speed: Number.isFinite(to) ? to : 0, done: true };
  }
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(time) || time <= 0) {
    return { speed: to, done: true };
  }
  // Frame-rate independent: the same curve at 60 Hz and at 90 Hz.
  const blended = to + (from - to) * Math.exp(-step / time);
  if (Math.abs(blended - to) <= TUNNEL_SPEED_EASE_EPSILON) {
    return { speed: to, done: true };
  }
  return { speed: blended, done: false };
}

// One frame of the image feed. `progress` counts up to 1 per image, so it holds
// at most one slot: a stall on the network never releases a burst afterward.
export function stepImageFeed({ progress, ringsPerSecond, dtS, loadsInFlight }) {
  const byDistance = (ringsPerSecond * dtS) / IMAGE_SPAWN_SPACING_RINGS;
  const byTime = (dtS * 1000) / IMAGE_SPAWN_MAX_INTERVAL_MS;
  const next = Math.min(1, progress + Math.max(byDistance, byTime));
  if (next >= 1 && loadsInFlight < IMAGE_SPAWN_MAX_LOADS_IN_FLIGHT) {
    return { progress: 0, spawn: true };
  }
  return { progress: next, spawn: false };
}

// Tunnel image loads in flight, per panel generation. A clear starts a new
// generation at zero; a load begun before it must not decrement the new count,
// or the feed cap and the sphere's "still loading" gate read too low.
export function createPanelLoadCount() {
  let generation = 0;
  let pending = 0;
  return {
    get generation() {
      return generation;
    },
    get pending() {
      return pending;
    },
    reset() {
      generation += 1;
      pending = 0;
    },
    // Returns the load's finish(), safe to call more than once.
    begin() {
      const own = generation;
      let open = true;
      pending += 1;
      return () => {
        if (open && own === generation) {
          pending -= 1;
        }
        open = false;
      };
    }
  };
}
