// Depth maps in this browser: Depth Anything V2 Small through transformers.js on
// WebGPU, or on the CPU (WASM). Loaded only by dynamic import from depth.js, so
// the default bundle does not carry transformers.js or onnxruntime.
//
// The onnxruntime runtime (27 MB of wasm) is not in the build: the server hands
// it out from DEPTH_ASSETS_DIR, or from node_modules on a dev server
// (server/depth-assets.js), and health names the path. The weights come from the
// same folder; a dev server without it leaves them to Hugging Face. The browser
// keeps both in its Cache API.

import { normalizeDepth, resampleGray } from "../shared/depth-normalize.js";

const MODEL = "onnx-community/depth-anything-v2-small";
const MAX_EDGE = 512;

async function chooseDtype(device) {
  if (device !== "webgpu") {
    return "q8"; // 27 MB; the fastest on a CPU
  }
  const adapter = await navigator.gpu?.requestAdapter?.();
  return adapter?.features?.has("shader-f16") ? "fp16" : "fp32";
}

// `assets` is health's depth.assets: { ort: URL prefix, models: URL prefix | null }.
// Resolves to estimate(blob) -> { data: Uint8Array (rows top first), width, height }.
export async function createLocalDepthEstimator(device, assets) {
  if (!assets?.ort) {
    throw new Error("the server offers no depth runtime");
  }
  const { pipeline, env, RawImage } = await import("@huggingface/transformers");
  env.backends.onnx.wasm.wasmPaths = {
    mjs: `${assets.ort}ort-wasm-simd-threaded.asyncify.mjs`,
    wasm: `${assets.ort}ort-wasm-simd-threaded.asyncify.wasm`
  };
  if (assets.models) {
    env.localModelPath = assets.models;
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
  } else {
    env.allowLocalModels = false;
  }
  const dtype = await chooseDtype(device);
  const estimate = await pipeline("depth-estimation", MODEL, { device, dtype });
  return async (blob) => {
    const image = await RawImage.fromBlob(blob);
    const { predicted_depth: depth } = await estimate(image);
    const [height, width] = depth.dims.slice(-2);
    return resampleGray(normalizeDepth(depth.data), width, height, MAX_EDGE);
  };
}
