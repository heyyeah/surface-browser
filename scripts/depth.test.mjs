// /api/depth (depth spike): off without DEPTH_URL, relays image bytes to the
// sidecar, caches by content, refuses non-images, and answers 503 when queued out.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import sharp from "sharp";
import { startServer } from "./contract_helpers.mjs";
import { createDepthService, resolveDepthProvider } from "../server/depth.js";
import { createBuiltinBackend } from "../server/depth-builtin.js";
import { chooseDepthPlacement, parsePlacementOverride } from "../src/depth-placement.js";
import { normalizeDepth, resampleGray } from "../shared/depth-normalize.js";
import { depthGrid, parsePxPerQuad, parseStrength } from "../src/depth-strength.js";

const IMAGE = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#808080" } }).jpeg().toBuffer();
const OTHER_IMAGE = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#203040" } }).jpeg().toBuffer();
const DEPTH_PNG = await sharp({ create: { width: 8, height: 6, channels: 3, background: "#ffffff" } }).greyscale().png().toBuffer();

function startMockSidecar() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      calls.push({ path: req.url, bytes: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "image/png" });
      res.end(DEPTH_PNG);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      base: `http://127.0.0.1:${server.address().port}`,
      calls,
      stop: () => new Promise((done) => server.close(done))
    }));
  });
}

function postDepth(base, body, contentType = "image/jpeg") {
  return fetch(`${base}/api/depth`, { method: "POST", headers: { "content-type": contentType }, body });
}

test("/api/depth is not mounted with DEPTH_URL empty", async () => {
  const server = await startServer({ DEPTH_URL: "" });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.depth.enabled, false);
    const res = await postDepth(server.base, IMAGE);
    assert.equal(res.status, 404);
  } finally {
    await server.stop();
  }
});

test("/api/depth relays bytes to the sidecar and caches by content", async () => {
  const sidecar = await startMockSidecar();
  const server = await startServer({ DEPTH_URL: sidecar.base });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.depth.enabled, true);
    assert.equal(health.depth.strength, 0.3);

    const first = await postDepth(server.base, IMAGE);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "image/png");
    assert.match(first.headers.get("content-security-policy"), /sandbox/);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), DEPTH_PNG);
    assert.equal(sidecar.calls.length, 1);
    assert.equal(sidecar.calls[0].path, "/depth");
    assert.deepEqual(sidecar.calls[0].bytes, IMAGE, "the image bytes are forwarded unchanged");

    const again = await postDepth(server.base, IMAGE);
    assert.equal(again.status, 200);
    assert.equal(sidecar.calls.length, 1, "same bytes: served from the cache");

    await postDepth(server.base, OTHER_IMAGE);
    assert.equal(sidecar.calls.length, 2, "different bytes: computed");

    const notImage = await postDepth(server.base, Buffer.from("<html>http://example.com/</html>"), "text/html");
    assert.equal(notImage.status, 415);
    assert.equal(sidecar.calls.length, 2, "a non-image never reaches the sidecar");
  } finally {
    await server.stop();
    await sidecar.stop();
  }
});

test("depth service answers 503 once its queue is full", async () => {
  let releaseSidecar;
  const gate = new Promise((resolve) => { releaseSidecar = resolve; });
  const service = createDepthService({
    depthUrl: "http://sidecar.invalid",
    maxInFlight: 1,
    maxQueued: 1,
    fetchImpl: async () => {
      await gate;
      return new Response(DEPTH_PNG, { status: 200 });
    }
  });
  const app = express();
  service.mount(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const images = await Promise.all([1, 2, 3].map((n) => sharp({ create: { width: 16, height: 16, channels: 3, background: { r: n, g: 0, b: 0 } } }).png().toBuffer()));
    const running = postDepth(base, images[0], "image/png");
    const queued = postDepth(base, images[1], "image/png");
    // Let both reach the service before the third arrives.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const refused = await postDepth(base, images[2], "image/png");
    assert.equal(refused.status, 503);
    releaseSidecar();
    assert.equal((await running).status, 200);
    assert.equal((await queued).status, 200);
    assert.equal(service.stats.busy, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(service) {
  const app = express();
  service.mount(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}

const squarePng = (size, red) => sharp({ create: { width: size, height: size, channels: 3, background: { r: red, g: 0, b: 0 } } }).png().toBuffer();

test("depth service: one client holds at most two jobs, even after it leaves", async () => {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const service = createDepthService({
    depthUrl: "http://sidecar.invalid",
    maxInFlight: 1,
    maxQueued: 8,
    clientKey: (req) => req.get("x-client"),
    fetchImpl: async () => {
      await gate;
      return new Response(DEPTH_PNG, { status: 200 });
    }
  });
  const { base, close } = await listen(service);
  const post = (client, body, signal) => fetch(`${base}/api/depth`, {
    method: "POST", headers: { "content-type": "image/png", "x-client": client }, body, signal
  });
  try {
    const images = await Promise.all([1, 2, 3, 4, 5].map((n) => squarePng(16, n)));
    const leaving = new AbortController();
    const first = post("a", images[0], leaving.signal).catch(() => null);
    const second = post("a", images[1], leaving.signal).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await post("a", images[2], AbortSignal.timeout(2000))).status, 503);
    leaving.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Its jobs are still queued, so leaving frees nothing.
    assert.equal((await post("a", images[2], AbortSignal.timeout(2000))).status, 503);
    const other = post("b", images[3]);
    open();
    assert.equal((await other).status, 200);
    await Promise.all([first, second]);
    assert.equal((await post("a", images[4])).status, 200);
  } finally {
    open();
    await close();
  }
});

test("depth service refuses an image over its pixel ceiling before queueing", async () => {
  let calls = 0;
  const service = createDepthService({
    depthUrl: "http://sidecar.invalid",
    maxPixels: 100 * 100,
    fetchImpl: async () => {
      calls += 1;
      return new Response(DEPTH_PNG, { status: 200 });
    }
  });
  const { base, close } = await listen(service);
  try {
    assert.equal((await postDepth(base, await squarePng(101, 1), "image/png")).status, 413);
    assert.equal(calls, 0);
    assert.equal((await postDepth(base, await squarePng(100, 1), "image/png")).status, 200);
  } finally {
    await close();
  }
});

test("built-in backend: a timed-out job retires a loaded worker, not a loading one", async () => {
  const loading = createBuiltinBackend({ mock: true, maxEdge: 32, timeoutMs: 1 });
  try {
    await assert.rejects(loading.compute(OTHER_IMAGE), /timed out/);
    assert.notEqual(loading.state, "idle");
  } finally {
    await loading.close();
  }
  const slow = createBuiltinBackend({ mock: true, mockDelayMs: 1000, maxEdge: 32, timeoutMs: 300 });
  try {
    await assert.rejects(slow.compute(OTHER_IMAGE), /timed out/);
    assert.equal(slow.state, "idle");
  } finally {
    await slow.close();
  }
});

test("?depth= strength parsing", () => {
  assert.equal(parseStrength(""), null);
  assert.equal(parseStrength("?depth=0.2"), 0.2);
  assert.equal(parseStrength("?depth="), 0.15);
  assert.equal(parseStrength("?depth=9"), 0.5);
  assert.equal(parseStrength("?depth=abc"), 0);
});

test("?depthpx= parsing and grid size", () => {
  assert.equal(parsePxPerQuad(""), 2);
  assert.equal(parsePxPerQuad("?depthpx=3"), 3);
  assert.equal(parsePxPerQuad("?depthpx=0"), 2);
  assert.deepEqual(depthGrid(1024, 768, 2), { cols: 512, rows: 384 });
  assert.deepEqual(depthGrid(300, 200, 2), { cols: 150, rows: 100 });
  assert.deepEqual(depthGrid(4000, 20, 2), { cols: 512, rows: 16 });
  assert.deepEqual(depthGrid(0, 0, 2), { cols: 128, rows: 128 });
});

test("health reports depth off while the sidecar does not answer", async () => {
  const server = await startServer({ DEPTH_URL: "http://127.0.0.1:9" });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.depth.enabled, false);
  } finally {
    await server.stop();
  }
});

test("depth provider: builtin on a dev server, off in production, DEPTH_URL picks the sidecar", () => {
  const pick = (env) => resolveDepthProvider(env, { production: env.NODE_ENV === "production", electron: false }).provider;
  assert.equal(pick({}), "builtin");
  assert.equal(pick({ NODE_ENV: "production" }), "off");
  assert.equal(resolveDepthProvider({}, { production: false, electron: true }).provider, "off");
  assert.equal(pick({ DEPTH_URL: "" }), "off");
  assert.equal(pick({ DEPTH_URL: "http://127.0.0.1:9" }), "sidecar");
  assert.equal(pick({ DEPTH_PROVIDER: "builtin", NODE_ENV: "production" }), "builtin");
  assert.equal(pick({ DEPTH_PROVIDER: "off", DEPTH_URL: "http://127.0.0.1:9" }), "off");
  assert.equal(resolveDepthProvider({ DEPTH_PROVIDER: "sidecar" }).url, "http://127.0.0.1:8790");
});

test("built-in backend: the worker turns image bytes into a grayscale PNG", async () => {
  const backend = createBuiltinBackend({ mock: true, maxEdge: 32 });
  try {
    assert.equal(await backend.available(), true);
    const png = await backend.compute(OTHER_IMAGE);
    const meta = await sharp(png).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.channels, 1);
    assert.equal(Math.max(meta.width, meta.height), 32);
    // The mock's depth is a left-to-right ramp, so the right edge is nearer (whiter).
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const at = (x, y) => data[((y * info.width) + x) * info.channels];
    const mid = Math.floor(info.height / 2);
    assert.ok(at(info.width - 1, mid) > at(0, mid) + 200);
    assert.equal(backend.state, "ready");
  } finally {
    await backend.close();
  }
});

test("built-in backend: a model that cannot load reports unavailable", async () => {
  const backend = createBuiltinBackend({ model: "onnx-community/no-such-depth-model", localOnly: true });
  try {
    await assert.rejects(backend.compute(OTHER_IMAGE));
    assert.equal(await backend.available(), false);
    await assert.rejects(backend.compute(OTHER_IMAGE), /unavailable/);
  } finally {
    await backend.close();
  }
});

test("/api/depth with the built-in provider", async () => {
  const server = await startServer({ DEPTH_URL: undefined, DEPTH_PROVIDER: "builtin", DEPTH_BUILTIN_MOCK: "1" });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.depth.enabled, true);
    assert.equal(health.depth.provider, "builtin");
    const res = await postDepth(server.base, IMAGE);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
  } finally {
    await server.stop();
  }
});

test("depth placement: headsets and phones ask the server, WebGPU browsers compute", () => {
  const quest = "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 OculusBrowser/40.0 Chrome/138 Safari/537.36";
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141 Safari/537.36";
  assert.equal(chooseDepthPlacement({ userAgent: quest, hasWebGpu: true, serverAvailable: true }), "server");
  assert.equal(chooseDepthPlacement({ userAgent: quest, hasWebGpu: true, serverAvailable: false }), null);
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: true, serverAvailable: true }), "client-webgpu");
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: false, serverAvailable: true }), "server");
  assert.equal(chooseDepthPlacement({ userAgent: mac, hasWebGpu: false, serverAvailable: false }), "client-wasm");
  assert.equal(chooseDepthPlacement({ override: "server", userAgent: mac, hasWebGpu: true, serverAvailable: true }), "server");
  assert.equal(chooseDepthPlacement({ override: "client", userAgent: quest, hasWebGpu: false, serverAvailable: true }), "client-wasm");
  assert.equal(parsePlacementOverride("?depthon=client"), "client");
  assert.equal(parsePlacementOverride("?depthon=gpu"), null);
});

test("depth normalisation clips to the 2nd-98th percentile and resamples", () => {
  const values = Float32Array.from({ length: 100 }, (_, i) => i);
  values[99] = 1e6; // one outlier must not flatten the rest
  const gray = normalizeDepth(values);
  assert.equal(gray[0], 0);
  assert.equal(gray[99], 255);
  assert.ok(gray[50] > 100 && gray[50] < 160);
  const small = resampleGray(new Uint8Array([0, 255, 0, 255]), 2, 2, 4);
  assert.deepEqual([small.width, small.height], [4, 4]);
});

test("health names the depth runtime; a dev server serves it from node_modules", async () => {
  const server = await startServer({ DEPTH_URL: "" });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.match(health.depth.assets.ort, /^\/api\/depth-assets\/ort\/[^/]+\/$/);
    assert.equal(health.depth.assets.models, null, "no folder: weights from Hugging Face");
    const wasm = await fetch(`${server.base}${health.depth.assets.ort}ort-wasm-simd-threaded.asyncify.wasm`, { method: "HEAD" });
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get("content-type"), "application/wasm");
  } finally {
    await server.stop();
  }
});

test("depth service measures a GIF by its frame, not its declared screen", async () => {
  let calls = 0;
  const service = createDepthService({
    depthUrl: "http://sidecar.invalid",
    maxPixels: 100 * 100,
    fetchImpl: async () => {
      calls += 1;
      return new Response(DEPTH_PNG, { status: 200 });
    }
  });
  const gif = await sharp({ create: { width: 300, height: 300, channels: 3, background: "red" } }).gif().toBuffer();
  const lying = Buffer.from(gif);
  lying.writeUInt16LE(10, 6);
  lying.writeUInt16LE(10, 8);
  const honest = await sharp({ create: { width: 50, height: 50, channels: 3, background: "red" } }).gif().toBuffer();
  const { base, close } = await listen(service);
  try {
    assert.equal((await postDepth(base, lying, "image/gif")).status, 413);
    assert.equal(calls, 0);
    assert.equal((await postDepth(base, honest, "image/gif")).status, 200);
  } finally {
    await close();
  }
});
