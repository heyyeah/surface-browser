// The optional depth model of the desktop app: server/depth-model.js (download),
// mountAppDepthAssets (what the page is offered) and desktop/depth-model.mjs (IPC).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { setupDepthModel } from "../desktop/depth-model.mjs";
import { DEPTH_MODEL_FILES, ORT_FILES, mountAppDepthAssets } from "../server/depth-assets.js";
import * as depthModel from "../server/depth-model.js";
import { detectLocalModel } from "../src/depth-placement.js";

const { DEPTH_MODEL_ID, DEPTH_MODEL_PIN, depthModelDir, depthModelFilesFor, downloadDepthModel, hasDepthModel } = depthModel;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "sb-depth-model-"));
const contents = Object.fromEntries(DEPTH_MODEL_FILES.map((name) => [name, Buffer.from(`weights of ${name}`)]));
const pin = {
  revision: "c".repeat(40),
  files: Object.fromEntries(DEPTH_MODEL_FILES.map((name) => [name, {
    size: contents[name].length,
    sha256: createHash("sha256").update(contents[name]).digest("hex")
  }]))
};
const serve = (overrides = {}) => async (url) => {
  const name = DEPTH_MODEL_FILES.find((file) => url.endsWith(`/resolve/${pin.revision}/${file}`));
  return name ? new Response(overrides[name] ?? contents[name]) : new Response("", { status: 404 });
};
// Sends one chunk, then nothing until the request is aborted.
const hang = async (_url, { signal }) => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(Buffer.from("w"));
    signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
  }
}));
const filesBelow = (dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => fs.statSync(path.join(dir, name)).isFile());

test("the pin covers every model file with a size and a sha256", () => {
  assert.match(DEPTH_MODEL_PIN.revision, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(DEPTH_MODEL_PIN.files).sort(), [...DEPTH_MODEL_FILES].sort());
  for (const { size, sha256 } of Object.values(DEPTH_MODEL_PIN.files)) {
    assert.ok(Number.isInteger(size) && size > 0);
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(depthModelFilesFor("../../etc"), null);
  assert.equal(depthModelFilesFor("constructor"), null);
});

test("download fetches one precision, reports progress, and skips what is there", async () => {
  const root = tempDir();
  const names = depthModelFilesFor("fp16");
  const progress = [];
  await downloadDepthModel({ root, names, pin, fetchImpl: serve(), onProgress: (p) => progress.push(p) });
  assert.equal(hasDepthModel(root, "fp16", pin), true);
  assert.equal(hasDepthModel(root, "fp32", pin), false);
  assert.equal(progress.at(-1).received, progress.at(-1).total);
  const again = await downloadDepthModel({ root, names, pin, fetchImpl: () => assert.fail("no request expected") });
  assert.deepEqual(again, []);
});

test("a wrong hash, an oversized body, a cancel and a stall all leave no model file", async () => {
  const names = ["onnx/model_fp16.onnx"];
  const size = contents[names[0]].length;
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 20);
  for (const [options, error] of [
    [{ fetchImpl: serve({ [names[0]]: Buffer.alloc(size, 0x21) }) }, /sha256/],
    [{ fetchImpl: serve({ [names[0]]: Buffer.alloc(size + 1) }) }, /larger/],
    [{ fetchImpl: hang, signal: cancel.signal }, { name: "AbortError" }],
    [{ fetchImpl: hang, stallMs: 20 }, /no data/]
  ]) {
    const root = tempDir();
    await assert.rejects(downloadDepthModel({ root, names, pin, ...options }), error);
    assert.deepEqual(filesBelow(root), []);
  }
});

test("the app offers nothing until the weights are there, then only local files, uncached", async () => {
  const ortPackageDir = tempDir();
  fs.mkdirSync(path.join(ortPackageDir, "dist"));
  fs.writeFileSync(path.join(ortPackageDir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  ORT_FILES.forEach((file) => fs.writeFileSync(path.join(ortPackageDir, "dist", file), "runtime"));
  // A dot folder above the root must not hide the files (sendFile's dotfiles rule).
  const modelRoot = path.join(tempDir(), ".config", "app");
  const app = express();
  const offer = mountAppDepthAssets(app, { modelRoot, ortPackageDir, pin });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(offer(), null, "a runtime without weights would send the page to Hugging Face");
    await downloadDepthModel({ root: modelRoot, names: depthModelFilesFor("fp16"), pin, fetchImpl: serve() });
    const assets = offer();
    assert.deepEqual(assets.dtypes, ["fp16"]);
    assert.equal(assets.cache, false);
    for (const url of [`${assets.ort}${ORT_FILES[1]}`, `${assets.models}${DEPTH_MODEL_ID}/onnx/model_fp16.onnx`]) {
      const response = await fetch(origin + url);
      assert.equal(response.status, 200, url);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    assert.equal((await fetch(`${origin}${assets.models}${DEPTH_MODEL_ID}/onnx/model.onnx`)).status, 404);
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  assert.equal(mountAppDepthAssets(express(), { modelRoot, ortPackageDir: tempDir(), pin })(), null, "no runtime, no offer");
});

function fakeIpc(fetchImpl) {
  const handlers = {};
  const sent = [];
  const root = tempDir();
  setupDepthModel({
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on: (name, fn) => { handlers[name] = fn; } },
    model: {
      ...depthModel,
      DEPTH_MODEL_PIN: pin,
      hasDepthModel: (dir, dtype) => hasDepthModel(dir, dtype, pin),
      downloadDepthModel: (options) => downloadDepthModel({ ...options, pin })
    },
    root,
    fetchImpl,
    isTrusted: (event) => event === "app",
    send: (channel, data) => sent.push([channel, data])
  });
  return { root, sent, call: (name, ...args) => handlers[`depth-model-${name}`]("app", ...args), handlers };
}

test("app download: two callers share it, and the state returns to ready or missing", async () => {
  const ok = fakeIpc(serve());
  assert.equal(ok.call("status", "fp16").state, "missing");
  const both = [ok.call("download", "fp16"), ok.call("download", "fp16")];
  assert.equal(ok.call("status", "fp16").state, "downloading");
  assert.deepEqual(await Promise.all(both), [{ ok: true }, { ok: true }]);
  assert.equal(ok.call("status", "fp16").state, "ready");
  assert.equal(ok.sent.at(-1)[1].received, ok.sent.at(-1)[1].total);

  const hanging = fakeIpc(hang);
  const cancelled = hanging.call("download", "fp16");
  hanging.call("cancel");
  assert.deepEqual(await cancelled, { ok: false, reason: "cancelled" });
  assert.equal(hanging.call("status", "fp16").state, "missing");

  const offline = fakeIpc(async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); });
  assert.deepEqual(await offline.call("download", "fp16"), { ok: false, reason: "offline" });
});

test("app download: other pages and unknown precisions start nothing", async () => {
  const ipc = fakeIpc(() => assert.fail("no request expected"));
  for (const name of ["status", "download"]) {
    assert.equal(await ipc.handlers[`depth-model-${name}`]("other page", "fp16"), null);
  }
  assert.equal(ipc.call("status", "../x"), null);
  assert.equal((await ipc.call("download", "../x")).ok, false);
  assert.deepEqual(filesBelow(ipc.root), []);
});

test("the precision follows the graphics card", async () => {
  const gpu = (...features) => ({ requestAdapter: async () => ({ features: new Set(features) }) });
  assert.deepEqual(await detectLocalModel(gpu("shader-f16")), { device: "webgpu", dtype: "fp16" });
  assert.deepEqual(await detectLocalModel(gpu()), { device: "webgpu", dtype: "fp32" });
  assert.deepEqual(await detectLocalModel({ requestAdapter: async () => null }), { device: "wasm", dtype: "q8" });
  assert.deepEqual(await detectLocalModel(undefined), { device: "wasm", dtype: "q8" });
});
