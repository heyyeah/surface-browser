// The Depth Anything V2 Small weights: one pinned revision with every file's
// size and sha256, and the download that checks them. Used by the desktop app
// (desktop/depth-model.mjs) and scripts/fetch-depth-assets.mjs.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEPTH_MODEL_ID = "onnx-community/depth-anything-v2-small";
export const HUGGING_FACE = "https://huggingface.co";

export const DEPTH_MODEL_PIN = Object.freeze({
  revision: "4472b7362082ad9968fee890ca0f1e5aca36b93d",
  files: Object.freeze({
    "config.json": { size: 38, sha256: "3aee5b9bc4f711ee885c2526d871f0c8c6c8c4b26b8e04253d0167f6a83264f5" },
    "preprocessor_config.json": { size: 461, sha256: "03576db3c13dd0471fdf5f5e1428befcb95de063fe699879150b293dc9e0a2c6" },
    "onnx/model.onnx": { size: 99060839, sha256: "afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c" },
    "onnx/model_fp16.onnx": { size: 49642442, sha256: "2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04" },
    "onnx/model_quantized.onnx": { size: 27258801, sha256: "fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d" }
  })
});

const DTYPE_FILES = Object.freeze({
  fp32: "onnx/model.onnx",
  fp16: "onnx/model_fp16.onnx",
  q8: "onnx/model_quantized.onnx"
});
export const DEPTH_DTYPES = Object.freeze(Object.keys(DTYPE_FILES));

// What a browser needs to run the model in one precision; null for an unknown one.
export function depthModelFilesFor(dtype) {
  return Object.hasOwn(DTYPE_FILES, dtype)
    ? ["config.json", "preprocessor_config.json", DTYPE_FILES[dtype]]
    : null;
}

export function depthModelDir(root, revision) {
  return path.join(root, "models", revision, DEPTH_MODEL_ID);
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

// Sizes only: each file was hashed before it got its final name.
export function hasDepthModel(root, dtype, pin = DEPTH_MODEL_PIN) {
  const names = depthModelFilesFor(dtype);
  return Boolean(names)
    && names.every((name) => sizeOf(path.join(depthModelDir(root, pin.revision), name)) === pin.files[name].size);
}

// Writes `target` only once size and sha256 (when known) match; a failed or
// aborted download leaves nothing. Gives up after stallMs without data.
export async function downloadFile({ fetchImpl = fetch, url, target, expected, signal, onBytes = () => {}, stallMs = 30_000 }) {
  const stalled = new AbortController();
  const abort = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal;
  let timer = null;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error(`${url}: no data for ${stallMs / 1000} s`)), stallMs);
  };
  const tmp = `${target}.part`;
  let out = null;
  try {
    alive();
    abort.throwIfAborted();
    const response = await fetchImpl(url, { signal: abort });
    if (!response.ok || !response.body) {
      throw new Error(`${url}: HTTP ${response.status}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    out = await fs.promises.open(tmp, "w");
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body) {
      abort.throwIfAborted();
      alive();
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > expected.size) {
        throw new Error(`${url}: larger than the expected ${expected.size} bytes`);
      }
      hash.update(bytes);
      await out.writeFile(bytes);
      onBytes(bytes.length);
    }
    abort.throwIfAborted();
    if (size !== expected.size) {
      throw new Error(`${url}: ${size} bytes, expected ${expected.size}`);
    }
    if (expected.sha256 && hash.digest("hex") !== expected.sha256) {
      throw new Error(`${url}: sha256 does not match`);
    }
    await out.close();
    out = null;
    fs.renameSync(tmp, target);
  } catch (err) {
    await out?.close().catch(() => {});
    fs.rmSync(tmp, { force: true });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Downloads whichever of `names` are missing below root. onProgress gets bytes
// done and the total, files already there included.
export async function downloadDepthModel({ root, names, pin = DEPTH_MODEL_PIN, fetchImpl, signal, onProgress = () => {}, onFile = () => {}, stallMs }) {
  const total = names.reduce((sum, name) => sum + pin.files[name].size, 0);
  const downloaded = [];
  let received = 0;
  for (const name of names) {
    const expected = pin.files[name];
    const target = path.join(depthModelDir(root, pin.revision), name);
    if (sizeOf(target) === expected.size) {
      received += expected.size;
      onProgress({ received, total });
      continue;
    }
    onFile(name, expected.size);
    await downloadFile({
      fetchImpl,
      url: `${HUGGING_FACE}/${DEPTH_MODEL_ID}/resolve/${pin.revision}/${name}`,
      target,
      expected,
      signal,
      stallMs,
      onBytes(count) {
        received += count;
        onProgress({ received, total });
      }
    });
    downloaded.push(name);
  }
  return downloaded;
}
