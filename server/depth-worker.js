// Worker thread for server/depth-builtin.js: image bytes in, an 8-bit grayscale
// PNG out (white = near), normalised to the 2nd–98th percentile and scaled to
// maxEdge on the long side, like scripts/depth-spike/depth_server.py.

import { parentPort, workerData } from "node:worker_threads";
import sharp from "sharp";
import { normalizeDepth } from "../shared/depth-normalize.js";

const { model, dtype, maxEdge, localOnly, localModelPath, mock, mockDelayMs } = workerData;

async function loadEstimator() {
  if (mock) {
    // Tests: a left-to-right ramp at the input's size, no model download.
    return async (bytes) => {
      await new Promise((resolve) => setTimeout(resolve, mockDelayMs || 0));
      const { width, height } = await sharp(bytes).metadata();
      const data = new Float32Array(width * height);
      for (let i = 0; i < data.length; i += 1) {
        data[i] = i % width;
      }
      return { data, width, height };
    };
  }
  const { pipeline, env, RawImage } = await import("@huggingface/transformers");
  env.useFSCache = true;
  if (localModelPath) {
    // DEPTH_ASSETS_DIR: the pinned weights there, never a download.
    env.localModelPath = localModelPath;
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
  } else if (localOnly) {
    env.allowRemoteModels = false;
  }
  console.info(`[Surface Browser] Loading built-in depth model ${model} (${dtype}); first use may download it.`);
  const estimate = await pipeline("depth-estimation", model, { dtype });
  return async (bytes) => {
    const image = await RawImage.fromBlob(new Blob([bytes]));
    const { predicted_depth: depth } = await estimate(image);
    const [height, width] = depth.dims.slice(-2);
    return { data: depth.data, width, height };
  };
}

const ready = loadEstimator().then(
  (estimator) => {
    parentPort.postMessage({ type: "ready" });
    return estimator;
  },
  (err) => {
    parentPort.postMessage({ type: "load-failed", error: String(err?.message || err) });
    return null;
  }
);

parentPort.on("message", async ({ id, image }) => {
  const estimator = await ready;
  if (!estimator) {
    return; // the parent already failed every job on "load-failed"
  }
  try {
    const { data, width, height } = await estimator(Buffer.from(image));
    const gray = normalizeDepth(data);
    const scale = maxEdge / Math.max(width, height);
    const png = await sharp(Buffer.from(gray.buffer, gray.byteOffset, gray.byteLength), {
      raw: { width, height, channels: 1 }
    })
      .resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), { kernel: "cubic" })
      .toColourspace("b-w")
      .png()
      .toBuffer();
    const out = new Uint8Array(png);
    parentPort.postMessage({ id, png: out }, [out.buffer]);
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.message || err) });
  }
});
