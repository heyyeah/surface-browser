// Files for depth maps computed outside the deployment: the onnxruntime-web
// runtime the browser loads, and the Depth Anything V2 Small weights for the
// browser and the built-in server backend. They live in DEPTH_ASSETS_DIR, filled
// once by scripts/fetch-depth-assets.mjs, so no dist/ carries 27 MB of wasm.
//
// Layout (versioned paths, so responses can be cached as immutable):
//   depth-assets.json                         manifest written last by the script
//   ort/<onnxruntime-web version>/<ORT_FILES>
//   models/<revision>/<DEPTH_MODEL_ID>/<DEPTH_MODEL_FILES>
//
// Served under /api/depth-assets/ (Caddy already proxies /api/* to Node). Only
// the files listed below are served, whatever else the folder holds.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEPTH_DTYPES, DEPTH_MODEL_ID, DEPTH_MODEL_PIN, hasDepthModel } from "./depth-model.js";

export { DEPTH_MODEL_ID };
// fp32 for the server, fp16 for WebGPU, quantized (q8) for the browser's CPU path.
export const DEPTH_MODEL_FILES = Object.freeze([
  "config.json",
  "preprocessor_config.json",
  "onnx/model.onnx",
  "onnx/model_fp16.onnx",
  "onnx/model_quantized.onnx"
]);
export const ORT_FILES = Object.freeze([
  "ort-wasm-simd-threaded.asyncify.mjs",
  "ort-wasm-simd-threaded.asyncify.wasm"
]);
export const MANIFEST_NAME = "depth-assets.json";
export const ASSETS_URL_PREFIX = "/api/depth-assets";

const CONTENT_TYPES = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".onnx": "application/octet-stream"
};
const VERSION_SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;

const DEFAULT_ORT_PACKAGE_DIR = fileURLToPath(new URL("../node_modules/onnxruntime-web/", import.meta.url));

// The installed onnxruntime-web: its version and dist folder, or null (the box
// removes @huggingface/transformers, and onnxruntime-web with it, when depth is off).
export function installedOrt(packageDir = DEFAULT_ORT_PACKAGE_DIR) {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const dist = path.join(packageDir, "dist");
    return VERSION_SEGMENT.test(String(version)) && ORT_FILES.every((file) => fs.existsSync(path.join(dist, file)))
      ? { version: String(version), dist }
      : null;
  } catch {
    return null;
  }
}

function fileSize(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : -1;
  } catch {
    return -1;
  }
}

// The manifest, if the folder holds a complete model revision; null otherwise.
export function readDepthAssets(dir) {
  if (!dir) {
    return null;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), "utf8"));
  } catch {
    return null;
  }
  const revision = String(manifest?.revision || "");
  if (!VERSION_SEGMENT.test(revision) || manifest.model !== DEPTH_MODEL_ID) {
    return null;
  }
  const modelDir = path.join(dir, "models", revision, DEPTH_MODEL_ID);
  const complete = DEPTH_MODEL_FILES.every((file) => {
    const expected = manifest.files?.[file]?.size;
    const actual = fileSize(path.join(modelDir, file));
    return actual >= 0 && (expected === undefined || actual === expected);
  });
  return complete
    ? { dir, revision, modelsRoot: path.join(dir, "models", revision), ortVersion: String(manifest.ortVersion || "") }
    : null;
}

// GET/HEAD only, allowlisted relative paths only.
function serveFiles(app, prefix, root, allowed, cacheControl = "public, max-age=31536000, immutable") {
  app.use(prefix, (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    let relative;
    try {
      relative = decodeURIComponent(req.path).replace(/^\/+/, "");
    } catch {
      res.status(400).json({ error: "Bad request" });
      return;
    }
    if (!allowed.includes(relative)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const file = path.join(root, relative);
    if (fileSize(file) < 0) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Content-Type", CONTENT_TYPES[path.extname(file)] || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(relative, { root, dotfiles: "deny", cacheControl: false, lastModified: true }, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: "Not found" });
      }
    });
  });
}

// Mounts what is available and says where it is:
//   ort    — URL prefix of the runtime the browser loads, or null
//   models — URL prefix for env.localModelPath in the browser, or null (weights
//            then come from Hugging Face: dev only)
//   localModelDir — filesystem path for the server backend's env.localModelPath
// The runtime must match the onnxruntime-web the client bundle was built with,
// so only the installed version is served. A dev server without the folder
// serves it straight from node_modules.
export function mountDepthAssets(app, { assetsDir = "", devFallback = false, ortPackageDir } = {}) {
  const assets = readDepthAssets(assetsDir);
  const ort = installedOrt(ortPackageDir);
  const info = { ort: null, models: null, localModelDir: null };

  if (ort) {
    const fromFolder = assets && path.join(assets.dir, "ort", ort.version);
    const folderHasOrt = fromFolder && ORT_FILES.every((file) => fileSize(path.join(fromFolder, file)) >= 0);
    const root = folderHasOrt ? fromFolder : devFallback ? ort.dist : null;
    if (root) {
      const prefix = `${ASSETS_URL_PREFIX}/ort/${ort.version}`;
      serveFiles(app, prefix, root, ORT_FILES);
      info.ort = `${prefix}/`;
    } else if (assets) {
      console.warn(
        `[Surface Browser] ${assetsDir} has no onnxruntime-web ${ort.version}; run scripts/fetch-depth-assets.mjs again. In-browser depth is off.`
      );
    }
  }
  if (assets) {
    const prefix = `${ASSETS_URL_PREFIX}/models/${assets.revision}`;
    serveFiles(app, prefix, assets.modelsRoot, DEPTH_MODEL_FILES.map((file) => `${DEPTH_MODEL_ID}/${file}`));
    info.models = `${prefix}/`;
    info.localModelDir = assets.modelsRoot;
  } else if (assetsDir) {
    console.warn(`[Surface Browser] DEPTH_ASSETS_DIR=${assetsDir} holds no complete model; run scripts/fetch-depth-assets.mjs.`);
  }
  return info;
}

// The desktop app: the runtime ships inside it, the weights arrive in modelRoot
// when the visitor downloads them (desktop/depth-model.mjs), so what is offered
// is checked per call. Returns health's depth.assets: null until one precision
// is complete, or the page would fetch the weights from Hugging Face unasked.
// Nothing is cached: the port, and so the origin, changes at every launch, and
// each would leave another copy behind.
export function mountAppDepthAssets(app, { modelRoot, ortPackageDir, pin = DEPTH_MODEL_PIN }) {
  const ort = installedOrt(ortPackageDir);
  if (!ort) {
    console.warn("[Surface Browser] No depth runtime in this build; depth relief is off.");
    return () => null;
  }
  const ortPrefix = `${ASSETS_URL_PREFIX}/ort/${ort.version}`;
  const modelPrefix = `${ASSETS_URL_PREFIX}/models/${pin.revision}`;
  serveFiles(app, ortPrefix, ort.dist, ORT_FILES, "no-store");
  serveFiles(app, modelPrefix, path.join(modelRoot, "models", pin.revision), DEPTH_MODEL_FILES.map((file) => `${DEPTH_MODEL_ID}/${file}`), "no-store");
  return () => {
    const dtypes = DEPTH_DTYPES.filter((dtype) => hasDepthModel(modelRoot, dtype, pin));
    return dtypes.length ? { ort: `${ortPrefix}/`, models: `${modelPrefix}/`, dtypes, cache: false } : null;
  };
}
