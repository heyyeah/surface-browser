// Per-image depth maps, drawn as relief on the selected sphere image only. Maps
// come from /api/depth or from this browser (src/depth-local.js), whichever
// chooseDepthPlacement() picks; ?depthon=client|server overrides it. Strength is
// the server's DEPTH_STRENGTH unless the URL has ?depth=<n> (?depth=0 = off). It
// is the relief as a fraction of the panel's distance: 0.15 brings the nearest
// parts 15% closer.
//
// Maps are requested as tunnel images load (one at a time, the sidecar is
// serial) and kept by image URL, so most are ready when the sphere forms.

import * as THREE from "three";
import { textureLoader } from "./scene.js";
import { proxiedImageUrl } from "./proxied-texture.js";
import { MAX_STRENGTH, parseStrength } from "./depth-strength.js";
import { chooseDepthPlacement, detectLocalModel, parsePlacementOverride } from "./depth-placement.js";

const STRENGTH_STEP = 0.05;
const CACHE_MAX = 64;
const QUEUE_MAX = 48;
const MAX_ATTEMPTS = 3;
const BUSY_RETRY_MS = 1200;
// Relief fades to zero over this much of each edge, so the image's rim stays on
// its border frame instead of lifting off it.
const EDGE_FADE_UV = 0.04;

const urlStrength = parseStrength(globalThis.location?.search || "");
let strength = urlStrength ?? 0;
const requested = urlStrength !== 0;

// "off" (?depth=0) | "probing" | "on" | "unavailable" (no sidecar, or strength 0)
// Written only by setAvailability(); depthRequested() reads it.
let availability = requested ? "probing" : "off";
function setAvailability(value) {
  availability = value;
}

// null | "server" | "client-webgpu" | "client-wasm" (depth-placement.js).
// Written only by setPlacement(): by probe(), and by a failed local model
// falling back to the server.
let placement = null;
let serverAvailable = false;
// health depth.assets, for the in-browser model; set by probe() before any map.
let localAssets = null;
function setPlacement(value) {
  placement = value;
}

// The in-browser model, loaded on the first local map. Resolves to an
// estimator, or null when it could not load.
let localEstimator = null;
function getLocalEstimator() {
  localEstimator ??= import("./depth-local.js")
    .then(({ createLocalDepthEstimator }) => createLocalDepthEstimator(placement === "client-webgpu" ? "webgpu" : "wasm", localAssets))
    .catch((err) => {
      console.warn("[Surface Browser] In-browser depth model failed to load:", err);
      return null;
    });
  return localEstimator;
}

// Rows arrive top first; a DataTexture's first row is v = 0 (the bottom).
function grayTexture({ data, width, height }) {
  const flipped = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    flipped.set(data.subarray(y * width, (y + 1) * width), (height - 1 - y) * width);
  }
  const texture = new THREE.DataTexture(flipped, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.unpackAlignment = 1;
  texture.colorSpace = THREE.NoColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

async function computeLocally(bytes) {
  const estimate = await getLocalEstimator();
  if (!estimate) {
    return null;
  }
  return { status: 200, texture: grayTexture(await estimate(bytes)) };
}

// imageUrl -> { status, texture, attempts }
// status: "queued" | "loading" | "ready" | "failed"
const entries = new Map();
function setEntry(imageUrl, status, texture = null) {
  const entry = entries.get(imageUrl) || { status, texture: null, attempts: 0 };
  entry.status = status;
  if (texture) {
    entry.texture = texture;
  }
  entries.delete(imageUrl);
  entries.set(imageUrl, entry);
  while (entries.size > CACHE_MAX) {
    const [oldUrl, old] = entries.entries().next().value;
    entries.delete(oldUrl);
    // A panel still showing it re-uploads from the image on next use.
    old.texture?.dispose();
  }
  return entry;
}

const queue = [];
let busy = false;

// `priority` puts the image at the front: the sphere asks for its panels this way.
// `blob` is the image's bytes when the caller already has them (the tunnel).
const blobs = new Map();
function requestDepth(imageUrl, { priority = false, blob = null } = {}) {
  if (!requested || availability === "unavailable" || !imageUrl) {
    return;
  }
  // A browser that makes its own maps waits for the sphere (its panels ask with
  // priority): tunnel images would download the model and run it mid-flight,
  // and about half of them never reach the sphere.
  if (!priority && isLocalPlacement()) {
    return;
  }
  const at = queue.indexOf(imageUrl);
  // Loading, done, failed, or waiting out a 503 before it is queued again.
  if (entries.has(imageUrl) && (at < 0 || !priority)) {
    return;
  }
  if (at >= 0) {
    queue.splice(at, 1);
  }
  if (priority) {
    queue.unshift(imageUrl);
  } else {
    queue.push(imageUrl);
  }
  if (blob) {
    blobs.set(imageUrl, blob);
  }
  setEntry(imageUrl, "queued");
  if (queue.length > QUEUE_MAX) {
    const dropped = queue.pop();
    entries.delete(dropped);
    blobs.delete(dropped);
  }
  pump();
}

async function imageBytes(imageUrl) {
  const held = blobs.get(imageUrl);
  if (held) {
    return held;
  }
  // No bytes from the tunnel (a sphere panel cycled in later): the proxy
  // response is cacheable for a day, so this is normally the browser's copy.
  const image = await fetch(proxiedImageUrl(imageUrl));
  return image.ok ? image.blob() : { status: image.status };
}

async function fetchDepthBlob(imageUrl) {
  const bytes = await imageBytes(imageUrl);
  if (!(bytes instanceof Blob)) {
    return bytes;
  }
  if (placement !== "server") {
    const local = await computeLocally(bytes);
    if (local) {
      return local;
    }
    if (!serverAvailable) {
      setAvailability("unavailable");
      return { status: 0 };
    }
    setPlacement("server");
  }
  const response = await fetch("/api/depth", {
    method: "POST",
    headers: { "content-type": bytes.type || "application/octet-stream" },
    body: bytes
  });
  if (!response.ok) {
    return { status: response.status };
  }
  return { status: 200, blob: await response.blob() };
}

function loadTexture(blob) {
  const objectUrl = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    textureLoader.load(objectUrl, (texture) => {
      URL.revokeObjectURL(objectUrl);
      texture.colorSpace = THREE.NoColorSpace;
      texture.generateMipmaps = false;
      texture.minFilter = THREE.LinearFilter;
      resolve(texture);
    }, undefined, (err) => {
      URL.revokeObjectURL(objectUrl);
      reject(err);
    });
  });
}

async function pump() {
  if (busy || availability !== "on" || queue.length === 0) {
    return;
  }
  const imageUrl = queue.shift();
  const entry = setEntry(imageUrl, "loading");
  busy = true;
  try {
    entry.attempts += 1;
    const result = await fetchDepthBlob(imageUrl);
    if (result.texture) {
      setEntry(imageUrl, "ready", result.texture);
    } else if (result.blob) {
      setEntry(imageUrl, "ready", await loadTexture(result.blob));
    } else if (result.status === 503 && entry.attempts < MAX_ATTEMPTS) {
      setEntry(imageUrl, "queued");
      setTimeout(() => {
        queue.push(imageUrl);
        pump();
      }, BUSY_RETRY_MS);
    } else {
      setEntry(imageUrl, "failed");
    }
  } catch {
    setEntry(imageUrl, "failed");
  } finally {
    if (entries.get(imageUrl)?.status !== "queued") {
      blobs.delete(imageUrl);
    }
    busy = false;
  }
  pump();
}

async function probe() {
  try {
    const health = await (await fetch("/api/health")).json();
    const serverStrength = Number(health?.depth?.strength);
    strength = urlStrength ?? (Number.isFinite(serverStrength) ? serverStrength : 0);
    serverAvailable = Boolean(health?.depth?.enabled);
    const assets = health?.depth?.assets?.ort ? health.depth.assets : null;
    // The desktop app has only the precision it downloaded.
    const local = assets?.dtypes ? await detectLocalModel(navigator.gpu) : null;
    localAssets = !local || assets.dtypes.includes(local.dtype) ? assets : null;
    setPlacement(chooseDepthPlacement({
      override: parsePlacementOverride(globalThis.location?.search || ""),
      userAgent: navigator.userAgent || "",
      hasWebGpu: local ? local.device === "webgpu" : Boolean(navigator.gpu),
      serverAvailable,
      localAvailable: Boolean(localAssets)
    }));
    setAvailability(placement && strength > 0 ? "on" : "unavailable");
    if (availability === "on") {
      console.info(`[Surface Browser] Depth maps: ${placement}`);
    }
    if (isLocalPlacement()) {
      // Tunnel images queued while the probe was out; no sphere exists yet.
      queue.length = 0;
      entries.clear();
      blobs.clear();
    }
  } catch {
    setAvailability("unavailable");
  }
  if (availability === "on") {
    pump();
  } else {
    queue.length = 0;
    entries.clear();
    blobs.clear();
    if (urlStrength) {
      console.warn("[Surface Browser] ?depth: no depth service here, and this browser does not compute maps itself");
    }
  }
}
if (requested) {
  probe();
}

// Asks the server again, after the desktop app has downloaded the model.
async function refreshDepth() {
  if (!requested || availability === "probing") {
    return;
  }
  localEstimator = null;
  setAvailability("probing");
  await probe();
}

// Panels built while the probe is still out get no relief; it answers long
// before a sphere forms.
function depthRequested() {
  return availability === "on";
}

function getDepthTexture(imageUrl) {
  const entry = entries.get(imageUrl);
  return entry?.status === "ready" ? entry.texture : null;
}

function getDepthStrength() {
  return strength;
}

function adjustDepthStrength(direction) {
  strength = Math.min(Math.max(strength + direction * STRENGTH_STEP, 0), MAX_STRENGTH);
  strength = Math.round(strength * 100) / 100;
  return strength;
}

const BLANK_DEPTH = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
BLANK_DEPTH.needsUpdate = true;

// Adds the displacement to a panel material. The uniforms object is the panel's
// own; the program is shared (one cache key), the values are per material.
function addDepthToMaterial(material) {
  const uniforms = {
    uDepthMap: { value: BLANK_DEPTH },
    uDepthAmount: { value: 0 }
  };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDepthMap = uniforms.uDepthMap;
    shader.uniforms.uDepthAmount = uniforms.uDepthAmount;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", `#include <common>
uniform sampler2D uDepthMap;
uniform float uDepthAmount;`)
      .replace("#include <begin_vertex>", `#include <begin_vertex>
{
  vec2 edge = smoothstep(vec2(0.0), vec2(${EDGE_FADE_UV.toFixed(3)}), uv) * smoothstep(vec2(0.0), vec2(${EDGE_FADE_UV.toFixed(3)}), 1.0 - uv);
  transformed += normal * texture2D(uDepthMap, uv).r * uDepthAmount * edge.x * edge.y;
}`);
  };
  material.customProgramCacheKey = () => "sb-depth";
  return uniforms;
}

function setDepthUniforms(uniforms, texture, amount) {
  uniforms.uDepthMap.value = texture || BLANK_DEPTH;
  uniforms.uDepthAmount.value = texture ? amount : 0;
}

function getDepthPlacement() {
  return placement;
}

function isLocalPlacement() {
  return placement === "client-webgpu" || placement === "client-wasm";
}

// Leaving the sphere: a browser that makes its own maps drops the panels still
// waiting, so they don't run during the next tunnel flight. The one in progress
// finishes; server placement keeps its queue (it works during the tunnel).
function dropQueuedLocalDepth() {
  if (!isLocalPlacement()) {
    return;
  }
  for (const imageUrl of queue) {
    if (entries.get(imageUrl)?.status === "queued") {
      entries.delete(imageUrl);
    }
  }
  queue.length = 0;
}

export {
  dropQueuedLocalDepth,
  depthRequested,
  refreshDepth,
  getDepthPlacement,
  requestDepth,
  getDepthTexture,
  getDepthStrength,
  adjustDepthStrength,
  addDepthToMaterial,
  setDepthUniforms
};
