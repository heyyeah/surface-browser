// Built-in depth backend: Depth Anything V2 Small through transformers.js, run in
// a worker thread so inference (~0.2–0.3 s of CPU per image) never blocks the
// event loop. The model loads on the first request; the worker stays up after.
//
// Worker state (`state`), written only by setState():
//   "idle"    — no worker yet (nothing requested)
//   "loading" — worker started, model loading
//   "ready"   — model loaded
//   "failed"  — the model could not load; available() reports false from then on
// A crashed worker returns to "idle", so the next request starts a fresh one.

import { Worker } from "node:worker_threads";

export const BUILTIN_DEPTH_MODEL = "onnx-community/depth-anything-v2-small";

export function createBuiltinBackend({
  model = BUILTIN_DEPTH_MODEL,
  dtype = "fp32",
  maxEdge = 512,
  localOnly = false,
  localModelPath = null,
  mock = false,
  timeoutMs = 120_000
} = {}) {
  let worker = null;
  let state = "idle";
  let nextId = 1;
  const jobs = new Map(); // id -> { resolve, reject, timer }

  function setState(value) {
    state = value;
  }

  function failAll(err) {
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      job.reject(err);
    }
    jobs.clear();
  }

  function ensureWorker() {
    if (worker) {
      return worker;
    }
    setState("loading");
    worker = new Worker(new URL("./depth-worker.js", import.meta.url), {
      workerData: { model, dtype, maxEdge, localOnly, localModelPath, mock }
    });
    worker.unref();
    worker.on("message", (message) => {
      if (message.type === "ready") {
        setState("ready");
        return;
      }
      if (message.type === "load-failed") {
        setState("failed");
        console.warn(`[Surface Browser] Built-in depth model unavailable: ${message.error}`);
        failAll(new Error(message.error));
        return;
      }
      const job = jobs.get(message.id);
      if (!job) {
        return;
      }
      jobs.delete(message.id);
      clearTimeout(job.timer);
      if (message.png) {
        job.resolve(Buffer.from(message.png));
      } else {
        job.reject(new Error(message.error || "depth failed"));
      }
    });
    worker.on("error", (err) => {
      failAll(err);
    });
    worker.on("exit", () => {
      worker = null;
      failAll(new Error("depth worker exited"));
      if (state !== "failed") {
        setState("idle");
      }
    });
    return worker;
  }

  return {
    name: "builtin",
    get state() {
      return state;
    },
    compute(image) {
      if (state === "failed") {
        return Promise.reject(new Error("built-in depth model unavailable"));
      }
      const target = ensureWorker();
      const id = nextId++;
      return new Promise((resolve, reject) => {
        // The first job also waits for the model download and load.
        const timer = setTimeout(() => {
          jobs.delete(id);
          reject(new Error("depth timed out"));
        }, timeoutMs);
        jobs.set(id, { resolve, reject, timer });
        const bytes = new Uint8Array(image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength));
        target.postMessage({ id, image: bytes }, [bytes.buffer]);
      });
    },
    async available() {
      return state !== "failed";
    },
    close() {
      return worker ? worker.terminate() : Promise.resolve();
    }
  };
}
