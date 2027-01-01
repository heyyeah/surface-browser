// Where depth maps are computed. Pure, so Node tests can import it.
//   "server"        — POST the image to /api/depth
//   "client-webgpu" — transformers.js in this browser on the GPU
//   "client-wasm"   — transformers.js in this browser on the CPU
//   null            — nowhere: depth stays off
// Headsets and phones ask the server (the model is heavy for them); other
// browsers with WebGPU do it themselves, so the server pays only for those.
// `localAvailable`: the server offers the runtime (health depth.assets); without
// it no browser computes maps.

const HANDHELD_OR_HEADSET = /OculusBrowser|Quest|Pico|VisionOS|Apple Vision|Mobi|iPhone|iPad|Android|Tablet/i;

export function parsePlacementOverride(search) {
  const raw = new URLSearchParams(search).get("depthon");
  return raw === "client" || raw === "server" ? raw : null;
}

export function chooseDepthPlacement({ override = null, userAgent = "", hasWebGpu = false, serverAvailable = false, localAvailable = true }) {
  const local = localAvailable ? (hasWebGpu ? "client-webgpu" : "client-wasm") : null;
  if (override === "server") {
    return serverAvailable ? "server" : null;
  }
  if (override === "client") {
    return local;
  }
  if (HANDHELD_OR_HEADSET.test(userAgent)) {
    return serverAvailable ? "server" : null;
  }
  if (hasWebGpu && localAvailable) {
    return "client-webgpu";
  }
  return serverAvailable ? "server" : local;
}

// How this browser would run the model: { device, dtype }. fp16 is half the size
// of fp32 but needs shader-f16; q8 is the fastest on a CPU.
export async function detectLocalModel(gpu) {
  const adapter = await Promise.resolve(gpu?.requestAdapter?.()).catch(() => null);
  return adapter
    ? { device: "webgpu", dtype: adapter.features?.has("shader-f16") ? "fp16" : "fp32" }
    : { device: "wasm", dtype: "q8" };
}
