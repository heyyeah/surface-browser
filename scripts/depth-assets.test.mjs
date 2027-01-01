// Depth assets outside the build: the /api/depth-assets route, the folder check,
// scripts/fetch-depth-assets.mjs and the client's placement without a runtime.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { DEPTH_MODEL_FILES, DEPTH_MODEL_ID, MANIFEST_NAME, ORT_FILES, mountDepthAssets, readDepthAssets } from "../server/depth-assets.js";
import { fetchDepthAssets } from "./fetch-depth-assets.mjs";
import { chooseDepthPlacement } from "../src/depth-placement.js";

const REVISION = "a".repeat(40);
const ORT_VERSION = "1.2.3";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A fake installed onnxruntime-web.
function fakeOrtPackage() {
  const dir = tempDir("sb-ort-");
  write(path.join(dir, "package.json"), JSON.stringify({ version: ORT_VERSION }));
  for (const file of ORT_FILES) {
    write(path.join(dir, "dist", file), `runtime ${file}`);
  }
  return dir;
}

// A complete assets folder; `extra` adds a file the route must not serve.
function fakeAssets({ ortVersion = ORT_VERSION } = {}) {
  const dir = tempDir("sb-depth-assets-");
  const files = {};
  for (const file of DEPTH_MODEL_FILES) {
    const content = `model ${file}`;
    write(path.join(dir, "models", REVISION, DEPTH_MODEL_ID, file), content);
    files[file] = { size: Buffer.byteLength(content) };
  }
  write(path.join(dir, "models", REVISION, DEPTH_MODEL_ID, "onnx/model_bnb4.onnx"), "not listed");
  for (const file of ORT_FILES) {
    write(path.join(dir, "ort", ortVersion, file), `folder ${file}`);
  }
  write(path.join(dir, MANIFEST_NAME), JSON.stringify({ model: DEPTH_MODEL_ID, revision: REVISION, files, ortVersion }));
  return dir;
}

async function withApp(options, fn) {
  const app = express();
  const info = mountDepthAssets(app, options);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  // Raw paths: fetch() would normalise "../" before it is sent.
  const get = (rawPath) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: rawPath }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on("error", reject);
  });
  try {
    await fn({ info, get });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the folder's runtime and listed model files are served, immutable", async () => {
  const assetsDir = fakeAssets();
  await withApp({ assetsDir, ortPackageDir: fakeOrtPackage() }, async ({ info, get }) => {
    assert.equal(info.ort, `/api/depth-assets/ort/${ORT_VERSION}/`);
    assert.equal(info.models, `/api/depth-assets/models/${REVISION}/`);
    assert.equal(info.localModelDir, path.join(assetsDir, "models", REVISION));

    const wasm = await get(`${info.ort}ort-wasm-simd-threaded.asyncify.wasm`);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.body, "folder ort-wasm-simd-threaded.asyncify.wasm", "the folder's copy, not node_modules'");
    assert.equal(wasm.headers["content-type"], "application/wasm");
    assert.match(wasm.headers["cache-control"], /immutable/);
    assert.match((await get(`${info.ort}ort-wasm-simd-threaded.asyncify.mjs`)).headers["content-type"], /^text\/javascript/);

    const model = await get(`${info.models}${DEPTH_MODEL_ID}/onnx/model_fp16.onnx`);
    assert.equal(model.status, 200);
    assert.equal(model.headers["content-type"], "application/octet-stream");
  });
});

test("only listed files: traversal, unlisted files and the manifest are 404", async () => {
  const assetsDir = fakeAssets();
  await withApp({ assetsDir, ortPackageDir: fakeOrtPackage() }, async ({ info, get }) => {
    for (const probe of [
      `${info.models}${DEPTH_MODEL_ID}/onnx/model_bnb4.onnx`,
      `${info.models}../../${MANIFEST_NAME}`,
      `${info.models}..%2f..%2f${MANIFEST_NAME}`,
      `${info.ort}..%2F..%2F${MANIFEST_NAME}`,
      `${info.ort}%2e%2e/%2e%2e/${MANIFEST_NAME}`,
      `/api/depth-assets/${MANIFEST_NAME}`,
      `${info.ort}package.json`
    ]) {
      const res = await get(probe);
      assert.equal(res.status, 404, probe);
      assert.doesNotMatch(res.body, /revision/, probe);
    }
  });
});

test("no folder: nothing in production, node_modules' runtime on a dev server", async () => {
  const ortPackageDir = fakeOrtPackage();
  await withApp({ assetsDir: "", devFallback: false, ortPackageDir }, async ({ info, get }) => {
    assert.deepEqual(info, { ort: null, models: null, localModelDir: null });
    assert.equal((await get(`/api/depth-assets/ort/${ORT_VERSION}/ort-wasm-simd-threaded.asyncify.wasm`)).status, 404);
  });
  await withApp({ assetsDir: "", devFallback: true, ortPackageDir }, async ({ info, get }) => {
    assert.equal(info.models, null, "weights come from Hugging Face in dev");
    const wasm = await get(`${info.ort}ort-wasm-simd-threaded.asyncify.wasm`);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.body, "runtime ort-wasm-simd-threaded.asyncify.wasm");
  });
});

test("a folder with another runtime version or a short model file is not used", async () => {
  const stale = fakeAssets({ ortVersion: "0.9.0" });
  await withApp({ assetsDir: stale, devFallback: false, ortPackageDir: fakeOrtPackage() }, ({ info }) => {
    assert.equal(info.ort, null, "the runtime must match the bundle's onnxruntime-web");
    assert.ok(info.models, "the weights are still fine");
  });
  const short = fakeAssets();
  fs.writeFileSync(path.join(short, "models", REVISION, DEPTH_MODEL_ID, "onnx/model.onnx"), "x");
  assert.equal(readDepthAssets(short), null);
  assert.equal(readDepthAssets(""), null);
});

// Hugging Face for the fetch script: the model info and the files, counted.
function fakeHuggingFace({ revision = REVISION, corrupt = null } = {}) {
  const contents = Object.fromEntries(DEPTH_MODEL_FILES.map((file) => [file, Buffer.from(`weights ${file}`)]));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("/api/models/")) {
      return Response.json({
        sha: revision,
        siblings: DEPTH_MODEL_FILES.map((file) => ({
          rfilename: file,
          size: contents[file].length,
          ...(file.endsWith(".onnx") ? { lfs: { sha256: createHash("sha256").update(contents[file]).digest("hex") } } : {})
        }))
      });
    }
    const file = DEPTH_MODEL_FILES.find((name) => url.endsWith(`/${name}`));
    if (!file) {
      return new Response("", { status: 404 });
    }
    const body = file === corrupt ? Buffer.alloc(contents[file].length, 0x21) : contents[file];
    return new Response(body);
  };
  return { fetchImpl, calls };
}

test("fetch script fills a folder once, then makes no request", async () => {
  const dir = tempDir("sb-fetch-");
  const ortPackageDir = fakeOrtPackage();
  const ort = { version: ORT_VERSION, dist: path.join(ortPackageDir, "dist") };
  const hf = fakeHuggingFace();
  const first = await fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: hf.fetchImpl, log: () => {} });
  assert.equal(first.downloaded.length, DEPTH_MODEL_FILES.length);
  assert.equal(first.copied.length, ORT_FILES.length);
  assert.ok(readDepthAssets(dir), "the server accepts the result");

  hf.calls.length = 0;
  const second = await fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: hf.fetchImpl, log: () => {} });
  assert.deepEqual([second.copied, second.downloaded, hf.calls], [[], [], []]);
});

test("fetch script refills only the missing file and keeps its revision", async () => {
  const dir = tempDir("sb-fetch-");
  const ortPackageDir = fakeOrtPackage();
  const ort = { version: ORT_VERSION, dist: path.join(ortPackageDir, "dist") };
  await fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: fakeHuggingFace().fetchImpl, log: () => {} });
  fs.rmSync(path.join(dir, "models", REVISION, DEPTH_MODEL_ID, "onnx/model_fp16.onnx"));
  const moved = fakeHuggingFace({ revision: "b".repeat(40) });
  const result = await fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: moved.fetchImpl, log: () => {} });
  assert.deepEqual(result.downloaded, ["onnx/model_fp16.onnx"]);
  assert.equal(result.revision, REVISION);
  assert.ok(moved.calls.some((url) => url.includes(`/resolve/${REVISION}/onnx/model_fp16.onnx`)));
});

test("fetch script ignores a manifest revision that is not a commit hash", async () => {
  const dir = tempDir("sb-fetch-");
  const ortPackageDir = fakeOrtPackage();
  const ort = { version: ORT_VERSION, dist: path.join(ortPackageDir, "dist") };
  const files = Object.fromEntries(DEPTH_MODEL_FILES.map((file) => [file, { size: 1 }]));
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify({ revision: "../../escaped", files }));
  const result = await fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: fakeHuggingFace().fetchImpl, log: () => {} });
  assert.equal(result.revision, REVISION);
  assert.equal(fs.existsSync(path.join(dir, "..", "escaped")), false);
});

test("fetch script rejects a file whose sha256 does not match and leaves nothing", async () => {
  const dir = tempDir("sb-fetch-");
  const ortPackageDir = fakeOrtPackage();
  const ort = { version: ORT_VERSION, dist: path.join(ortPackageDir, "dist") };
  await assert.rejects(
    fetchDepthAssets({ dir, ort, pinned: null, fetchImpl: fakeHuggingFace({ corrupt: "onnx/model.onnx" }).fetchImpl, log: () => {} }),
    /sha256/
  );
  const target = path.join(dir, "models", REVISION, DEPTH_MODEL_ID, "onnx/model.onnx");
  assert.equal(fs.existsSync(target) || fs.existsSync(`${target}.part`), false);
  assert.equal(readDepthAssets(dir), null);
});

test("without the runtime no browser computes maps", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36";
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: true, serverAvailable: true, localAvailable: false }), "server");
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: true, serverAvailable: false, localAvailable: false }), null);
  assert.equal(chooseDepthPlacement({ override: "client", hasWebGpu: true, localAvailable: false }), null);
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: false, serverAvailable: false, localAvailable: true }), "client-wasm");
});
