// Contract tests for the daily spend caps and the operator kill switch.
//
// The unit tests in spend_guard.test.mjs cover the counter itself; these prove
// the wiring — that the caps are reserved on the real paid routes, that the
// refusal is a 429 the client can already render, that a kill switch file 503s
// both paid endpoints with no restart, and that a cached search neither calls
// the provider nor spends quota.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, startMockSdapi, startImageSearchMock, findFreePort } from "./contract_helpers.mjs";
import { encodePng } from "./png.mjs";

// The build line is read from the checkout's .git directory. A copy of the
// source without one (a release archive, a linked worktree) has no commit to
// report, so the two tests about it do not apply there.
const HAS_GIT_DIR = fs.existsSync(path.join(import.meta.dirname, "..", "..", "..", ".git", "HEAD"));

// Blank the spend vars so a developer's server/.env cannot arm a cap mid-test.
// One fal image at a time unless a test says otherwise: most tests here pin
// which call a scripted fal answers how, which needs a fixed call order.
const CLEAN = {
  GENAI_FAL_PARALLEL_IMAGES: "1",
  GENAI_DAILY_IMAGE_CAP: "",
  GENAI_DAILY_IMAGES_PER_IP: "",
  SEARCH_DAILY_QUERY_CAP: "",
  SEARCH_DAILY_QUERIES_PER_IP: "",
  SPEND_STATE_PATH: "",
  KILL_SWITCH_PATH: "",
  KILL_SWITCH_CACHE_MS: "",
  SEARCH_CACHE_MAX: "",
  SEARCH_CACHE_TTL_MS: ""
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "surface-browser-spend-e2e-"));
}

function genai(server, body) {
  return fetch(`${server.base}/api/genai`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function genAiImagesUsed(server) {
  return (await (await fetch(`${server.base}/admin/live.json`)).json()).quota.genai.used;
}

// A fal stand-in: `respond(call, res)` answers each generation call in turn.
async function startScriptedFal(respond) {
  const http = await import("node:http");
  const port = await findFreePort();
  let calls = 0;
  const server = http.default.createServer((_req, res) => {
    calls += 1;
    respond(calls, res);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${port}`,
    calls: () => calls,
    stop: () => new Promise((resolve) => server.close(resolve))
  };
}

function sendFalImage(res) {
  const png = encodePng(8, 8, Buffer.alloc(8 * 8 * 3, 128));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ images: [{ url: `data:image/png;base64,${png.toString("base64")}` }], seed: 1 }));
}

test("/api/health names the commit it is serving", { skip: !HAS_GIT_DIR }, async () => {
  // The first question when a device report and the working tree disagree:
  // which commit is being served.
  const server = await startServer({ ...CLEAN });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.ok(health.build, "health must carry a build block");
    // Read from the git plumbing FILES, not by running git: the checkout is
    // root-owned while the service runs as `surface`, and git refuses a repo it
    // does not own. A subprocess would pass here and fail in production.
    assert.match(health.build.commit, /^[0-9a-f]{7}$/, "a short sha");
    assert.equal(typeof health.build.branch, "string");
    // TWO commits, and the distinction matters. `commit` is the CHECKOUT (what
    // the client was built from) and is re-read, because a client-only deploy
    // does not restart Node. `running` is what the process booted at.
    assert.match(health.build.running, /^[0-9a-f]{7}$/, "the running process's sha");
    assert.equal(health.build.commit, health.build.running,
      "a server just started has not had time to diverge");
  } finally {
    await server.stop();
  }
});

test("/api/health shows public callers only what the client reads", async () => {
  const server = await startServer({ ...CLEAN });
  try {
    // The header narrows trust: this is how a non-local caller looks through a proxy.
    const reply = await fetch(`${server.base}/api/health`, {
      headers: { "x-surface-dev-client": "203.0.113.9" }
    });
    const health = await reply.json();
    assert.equal(health.ok, true);
    for (const field of ["service", "build", "playwright", "imageCache", "genaiPromptCache"]) {
      assert.equal(field in health, false, `${field} must stay local`);
    }
    assert.equal("provider" in health.genai, false);
    assert.equal(typeof health.genai.enabled, "boolean");
    assert.equal(typeof health.settings.enabled, "boolean");

    const local = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(typeof local.playwright, "boolean");
    assert.equal(typeof local.genai.provider, "string");
  } finally {
    await server.stop();
  }
});

test("the checkout sha is re-read, not frozen at boot", { skip: !HAS_GIT_DIR }, async () => {
  const serverSource = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  // The boot value must stay a constant, and the checkout value must not be one.
  assert.match(serverSource, /const GIT_BUILD_AT_BOOT = readGitBuild\(\);/);
  assert.match(serverSource, /function currentGitBuild\(now = Date\.now\(\)\)/);
  // Cached, because /api/health is polled and two file reads per request is
  // waste — but briefly, because a deploy must show up in seconds.
  assert.match(serverSource, /GIT_BUILD_CACHE_MS = 5000/);
  assert.match(serverSource, /build: \{ \.\.\.currentGitBuild\(\), running: GIT_BUILD_AT_BOOT\.commit \}/);
  const server = await startServer({ ...CLEAN });
  try {
    assert.ok((await (await fetch(`${server.base}/api/health`)).json()).build.commit);
  } finally {
    await server.stop();
  }
});

test("/api/health publishes whether image-list rows are links", async () => {
  const server = await startServer({ ...CLEAN });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.imageList.links, true, "dev default keeps the rows clickable");
  } finally {
    await server.stop();
  }
});

test("GENAI_IMAGE_LIST_LINKS=0 reaches the client", async () => {
  // A generated image's URL addresses one specific image; off, the rows are
  // readable but not shareable.
  const server = await startServer({ ...CLEAN, GENAI_IMAGE_LIST_LINKS: "0" });
  try {
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.imageList.links, false);
    assert.equal(health.imageList.enabled, true, "the two switches are independent");
  } finally {
    await server.stop();
  }
});

test("GENAI_DAILY_IMAGE_CAP: the global cap counts images and answers 429 budget/daily", async () => {
  const dir = tempDir();
  const mock = await startMockSdapi();
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    GENAI_DAILY_IMAGE_CAP: "4",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const first = await genai(server, { prompt: "otters", count: 3 });
    assert.equal(first.status, 200);

    // 3 spent, 4 capped: a 3-image request cannot fit, and the reservation is
    // taken before the provider is called, so nothing is billed.
    const refused = await genai(server, { prompt: "otters two", count: 3 });
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: "budget", scope: "daily" });

    // The remaining single image still goes through.
    const last = await genai(server, { prompt: "otters three", count: 1 });
    assert.equal(last.status, 200);
    assert.equal((await genai(server, { prompt: "otters four", count: 1 })).status, 429);
  } finally {
    await server.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GENAI_DAILY_IMAGES_PER_IP: a per-client cap answers 429 budget/ip", async () => {
  const dir = tempDir();
  const mock = await startMockSdapi();
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    GENAI_DAILY_IMAGES_PER_IP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    assert.equal((await genai(server, { prompt: "a", count: 2 })).status, 200);
    const refused = await genai(server, { prompt: "b", count: 1 });
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: "budget", scope: "ip" });
  } finally {
    await server.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/admin/live shows who is capped, and a reset frees that client", async () => {
  const dir = tempDir();
  const mock = await startMockSdapi();
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    GENAI_DAILY_IMAGES_PER_IP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  const reset = (body) => fetch(`${server.base}/api/admin/quota/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  try {
    assert.equal((await genai(server, { prompt: "a", count: 2 })).status, 200);
    const { quota } = await (await fetch(`${server.base}/admin/live.json`)).json();
    assert.equal(quota.genai.used, 2);
    const [client] = quota.genai.clients;
    assert.deepEqual([client.used, client.limit], [2, 2]);
    assert.equal((await genai(server, { prompt: "b", count: 1 })).status, 429);

    const freed = await reset({ scope: "genai", key: client.key });
    assert.equal(freed.status, 200);
    assert.equal((await freed.json()).quota.genai.used, 0);
    assert.equal((await genai(server, { prompt: "b", count: 1 })).status, 200);
    assert.equal((await reset({ scope: "nope" })).status, 400);
  } finally {
    await server.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing provider releases the reservation instead of burning quota", async () => {
  const dir = tempDir();
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    // A port with nothing on it: the request fails before any image exists.
    GENAI_ENDPOINT: "http://127.0.0.1:1",
    GENAI_DAILY_IMAGE_CAP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const failed = await genai(server, { prompt: "unreachable", count: 2 });
    assert.ok(failed.status >= 500, `provider failure surfaced (${failed.status})`);

    // Had the failure kept its reservation, the whole cap would be gone and
    // this would come back 429. It still fails (same dead endpoint) — but with
    // a 5xx, which is the proof that the quota came back.
    const retry = await genai(server, { prompt: "unreachable", count: 2 });
    assert.notEqual(retry.status, 429, "quota was released after the failure");
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai: a fal response that answers 200 but fails to parse is billed, not refunded", async () => {
  const dir = tempDir();
  // fal said yes (200) before our own JSON.parse choked on it — a naive
  // handler would treat this identically to the connection-refused case above and
  // hand the quota back, but fal may already have run (and billed) the job.
  // The batch is generated one image per call, so the first call's failure ends
  // it: that image is billed and the second, never requested, is not.
  const badFal = await startScriptedFal((_call, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not actually json");
  });
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: badFal.base,
    GENAI_DAILY_IMAGE_CAP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const broken = await genai(server, { prompt: "otters", count: 2 });
    assert.equal(broken.status, 502, "malformed fal response surfaced as a failure");
    assert.equal(badFal.calls(), 1);
    assert.equal(await genAiImagesUsed(server), 1, "the billed image is kept, the unrequested one released");

    const next = await genai(server, { prompt: "otters two", count: 2 });
    assert.equal(next.status, 429, "quota was NOT refunded for a billed-but-unparsable response");
    assert.deepEqual(await next.json(), { error: "budget", scope: "daily" });
  } finally {
    await server.stop();
    await badFal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The sync route runs the same job as the async one, so these pin the same
// settlement from the sync side: what was delivered or billed is kept, the rest
// released.
test("genai sync: a mid-batch 200-but-unparsable image is billed, not refunded", async () => {
  const dir = tempDir();
  const flakyFal = await startScriptedFal((call, res) => {
    if (call === 1) {
      sendFalImage(res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not actually json");
  });
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: flakyFal.base,
    GENAI_DAILY_IMAGE_CAP: "3",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const failed = await genai(server, { prompt: "otters", count: 3 });
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /^GenAI failed: /);
    assert.equal(flakyFal.calls(), 2, "the third image was never requested");
    assert.equal(await genAiImagesUsed(server), 2, "the delivered image and the billed one are kept");
  } finally {
    await server.stop();
    await flakyFal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai: a fal 200 with no images (safety-filtered) is billed, not refunded", async () => {
  const dir = tempDir();
  const emptyFal = await startScriptedFal((_call, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ images: [], seed: 1 }));
  });
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: emptyFal.base,
    GENAI_DAILY_IMAGE_CAP: "3",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const empty = await genai(server, { prompt: "otters", count: 1 });
    const body = await empty.json();
    assert.equal(empty.status, 200, body.error);
    assert.equal(emptyFal.calls(), 1);
    assert.equal(body.items.length, 0, "no image is fabricated for the empty slot");
    assert.equal(await genAiImagesUsed(server), 1, "fal billed the call, so the credit is kept");
  } finally {
    await server.stop();
    await emptyFal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai sync: a provider error mid-batch charges only the images delivered", async () => {
  const dir = tempDir();
  const failingFal = await startScriptedFal((call, res) => {
    if (call === 1) {
      sendFalImage(res);
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "busy" }));
  });
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: failingFal.base,
    GENAI_DAILY_IMAGE_CAP: "3",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const failed = await genai(server, { prompt: "otters", count: 3 });
    assert.equal(failed.status, 502);
    assert.equal(await genAiImagesUsed(server), 1, "a refused call is not billed; the delivered image is");
  } finally {
    await server.stop();
    await failingFal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async job: a mid-batch 200-but-unparsable image is billed, not refunded", async () => {
  const dir = tempDir();
  const http = await import("node:http");
  const port = await findFreePort();
  let calls = 0;
  // The async progress job (startGenAiProgressJob) generates one image per
  // provider round-trip. The first call succeeds and is delivered; the second
  // says 200 (fal already billed it) but the body is not JSON, so it never
  // reaches job.items. The naive "release count minus delivered" refund would
  // hand that second credit back even though it was billed — the same trap as
  // the synchronous route above, hidden behind the per-image loop.
  const flakyFal = http.default.createServer((_req, res) => {
    calls += 1;
    if (calls === 1) {
      const png = encodePng(8, 8, Buffer.alloc(8 * 8 * 3, 128));
      const body = JSON.stringify({ images: [{ url: `data:image/png;base64,${png.toString("base64")}` }], seed: 1 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not actually json");
  });
  await new Promise((resolve) => flakyFal.listen(port, "127.0.0.1", resolve));
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: `http://127.0.0.1:${port}`,
    GENAI_DAILY_IMAGE_CAP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const start = await genai(server, { prompt: "otters", count: 2, async: true });
    assert.equal(start.status, 202);
    let payload = await start.json();
    assert.match(payload.jobId, /^gj_/);

    for (let attempt = 0; attempt < 30 && payload.status !== "failed" && payload.status !== "complete"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const poll = await fetch(`${server.base}/api/genai/job/${payload.jobId}`);
      assert.equal(poll.status, 200);
      payload = await poll.json();
    }

    assert.equal(payload.status, "failed", payload.error || "the second image's bad body should fail the job");
    assert.equal(payload.items.length, 1, "the first image was delivered before the failure");

    // Both reserved credits are gone: one for the delivered image, one for the
    // billed-but-unparsable second call. If that second credit had been
    // refunded, this next single-image request would succeed instead of 429.
    const next = await genai(server, { prompt: "otters two", count: 1 });
    assert.equal(next.status, 429, "quota was NOT refunded for the billed-but-unparsable second image");
    assert.deepEqual(await next.json(), { error: "budget", scope: "daily" });
  } finally {
    await server.stop();
    await new Promise((resolve) => flakyFal.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async job: a 200 whose body then stalls past the deadline is billed, not refunded", async () => {
  const dir = tempDir();
  const http = await import("node:http");
  const port = await findFreePort();
  let calls = 0;
  // The sibling test above covers a body that arrives and is garbage. This one
  // covers a body deadline: fal answers 200 (billed) and
  // then stops writing, so the abort fires DURING the body read. The failure
  // surfaces as an AbortError with the billing flag already set; treating
  // AbortError as "refund" would hand back an image fal already charged for. A user cancel is GenAiAbortError, not AbortError, so
  // this does not make cancelling expensive.
  const stallingFal = http.default.createServer((_req, res) => {
    calls += 1;
    if (calls === 1) {
      const png = encodePng(8, 8, Buffer.alloc(8 * 8 * 3, 128));
      const body = JSON.stringify({ images: [{ url: `data:image/png;base64,${png.toString("base64")}` }], seed: 1 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }
    // Headers only, then silence: never end, never write another byte.
    res.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
    res.write("{");
  });
  await new Promise((resolve) => stallingFal.listen(port, "127.0.0.1", resolve));
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: `http://127.0.0.1:${port}`,
    // Short: the first call answers at once on loopback; only the stall waits it out.
    GENAI_TIMEOUT_MS: "500",
    REQUEST_TIMEOUT_MS: "500",
    GENAI_DAILY_IMAGE_CAP: "2",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const start = await genai(server, { prompt: "otters", count: 2, async: true });
    assert.equal(start.status, 202);
    let payload = await start.json();

    for (let attempt = 0; attempt < 80 && payload.status !== "failed" && payload.status !== "complete"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const poll = await fetch(`${server.base}/api/genai/job/${payload.jobId}`);
      assert.equal(poll.status, 200);
      payload = await poll.json();
    }

    assert.equal(payload.status, "failed", payload.error || "the stalled body should fail the job");
    assert.equal(payload.items.length, 1, "the first image was delivered before the stall");

    const next = await genai(server, { prompt: "otters two", count: 1 });
    assert.equal(next.status, 429, "quota was NOT refunded for the billed-then-aborted second image");
    assert.deepEqual(await next.json(), { error: "budget", scope: "daily" });
  } finally {
    await server.stop();
    await new Promise((resolve) => stallingFal.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("search: a provider response that answers 200 but fails to parse is billed, not refunded", async () => {
  const dir = tempDir();
  const http = await import("node:http");
  const port = await findFreePort();
  const badSearch = http.default.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not actually json");
  });
  await new Promise((resolve) => badSearch.listen(port, "127.0.0.1", resolve));
  const server = await startServer({
    ...CLEAN,
    IMAGE_SEARCH_PROVIDER: "custom",
    IMAGE_SEARCH_ENDPOINT: `http://127.0.0.1:${port}/search`,
    SEARCH_DAILY_QUERY_CAP: "1",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const broken = await fetch(`${server.base}/api/search/images?q=otters`);
    assert.ok(broken.status >= 500, `malformed search response surfaced as a failure (${broken.status})`);

    const next = await fetch(`${server.base}/api/search/images?q=badgers`);
    assert.equal(next.status, 429, "quota was NOT refunded for a billed-but-unparsable response");
    assert.deepEqual(await next.json(), { error: "budget", scope: "daily" });
  } finally {
    await server.stop();
    await new Promise((resolve) => badSearch.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SEARCH_DAILY_QUERY_CAP: cache hits are free, new queries are not", async () => {
  const dir = tempDir();
  const mock = await startImageSearchMock();
  const server = await startServer({
    ...CLEAN,
    IMAGE_SEARCH_PROVIDER: "custom",
    IMAGE_SEARCH_ENDPOINT: mock.endpoint,
    SEARCH_DAILY_QUERY_CAP: "1",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const first = await fetch(`${server.base}/api/search/images?q=otters`);
    assert.equal(first.status, 200);

    // Same query again: served from the in-memory cache, so it must not count.
    const cached = await fetch(`${server.base}/api/search/images?q=otters`);
    assert.equal(cached.status, 200, "a repeat query is not a budget refusal");
    const cachedJson = await cached.json();
    assert.equal(cachedJson.sourceUrl, "image-search:otters");
    assert.ok(cachedJson.items.length >= 1);

    // A different query has to hit the provider and the day's single query is
    // already spent.
    const refused = await fetch(`${server.base}/api/search/images?q=badgers`);
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: "budget", scope: "daily" });
  } finally {
    await server.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("kill switch: the file 503s both paid routes and lifts without a restart", async () => {
  const dir = tempDir();
  const killPath = path.join(dir, "KILL_SWITCH");
  fs.writeFileSync(killPath, "");
  const mock = await startMockSdapi();
  const searchMock = await startImageSearchMock();
  const server = await startServer({
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    IMAGE_SEARCH_PROVIDER: "custom",
    IMAGE_SEARCH_ENDPOINT: searchMock.endpoint,
    KILL_SWITCH_PATH: killPath,
    KILL_SWITCH_CACHE_MS: "50"
  });
  try {
    const killedGenai = await genai(server, { prompt: "otters", count: 1 });
    assert.equal(killedGenai.status, 503);
    assert.deepEqual(await killedGenai.json(), { error: "disabled" });

    const killedSearch = await fetch(`${server.base}/api/search/images?q=otters`);
    assert.equal(killedSearch.status, 503);
    assert.deepEqual(await killedSearch.json(), { error: "disabled" });

    // Health stays up so the server still looks alive to a monitor.
    const health = await fetch(`${server.base}/api/health`);
    assert.equal(health.status, 200);

    fs.rmSync(killPath);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal((await genai(server, { prompt: "otters", count: 1 })).status, 200);
    assert.equal((await fetch(`${server.base}/api/search/images?q=otters`)).status, 200);
  } finally {
    await server.stop();
    await mock.stop();
    await searchMock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("spend state survives a restart: the budget is not refilled by a bounce", async () => {
  const dir = tempDir();
  const statePath = path.join(dir, "spend-state.json");
  const mock = await startMockSdapi();
  const env = {
    ...CLEAN,
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    GENAI_DAILY_IMAGE_CAP: "2",
    SPEND_STATE_PATH: statePath,
    SPEND_PERSIST_DELAY_MS: "0"
  };
  const first = await startServer(env);
  try {
    assert.equal((await genai(first, { prompt: "otters", count: 2 })).status, 200);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !fs.existsSync(statePath)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(statePath), "state persisted");
  } finally {
    await first.stop();
  }

  const second = await startServer(env);
  try {
    const refused = await genai(second, { prompt: "otters", count: 1 });
    assert.equal(refused.status, 429, "today's spend is remembered across a restart");
  } finally {
    await second.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/api/health does not leak budget numbers", async () => {
  const dir = tempDir();
  const server = await startServer({
    ...CLEAN,
    GENAI_DAILY_IMAGE_CAP: "10",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    const body = await (await fetch(`${server.base}/api/health`)).text();
    assert.doesNotMatch(body, /budget|cap|spend|quota/i);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Cost control: the idle auto-advance suspension. The client
// decides when to stop, but only the server decides whether it may — an
// operator must be able to turn the piece into an unattended kiosk, or tighten
// the timeout, without shipping a new build.
test("/api/health publishes the idle auto-advance timeout", async () => {
  const server = await startServer({ ...CLEAN, AUTO_ADVANCE_IDLE_TIMEOUT_MS: "" });
  try {
    const body = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(
      body.autoAdvance?.idleTimeoutMs,
      300_000,
      "the shipped default suspends idle auto-advance; it must not be off by omission"
    );
  } finally {
    await server.stop();
  }
});

test("AUTO_ADVANCE_IDLE_TIMEOUT_MS=0 reaches the client as the kiosk opt-out", async () => {
  const server = await startServer({ ...CLEAN, AUTO_ADVANCE_IDLE_TIMEOUT_MS: "0" });
  try {
    const body = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(body.autoAdvance.idleTimeoutMs, 0);
  } finally {
    await server.stop();
  }
});

// --- Settlement edges: cancel, supersede, unfetchable image, queue full, replay.

function genaiAs(server, clientId, body) {
  return fetch(`${server.base}/api/genai`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-genai-client-id": clientId },
    body: JSON.stringify(body)
  });
}

async function waitFor(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function jobItems(server, jobId) {
  return (await (await fetch(`${server.base}/api/genai/job/${jobId}`)).json()).items.length;
}

// Call 1 answers at once, call 2 is held until release(); later calls answer at once.
async function startHeldSecondCallFal() {
  const held = [];
  const fal = await startScriptedFal((call, res) => {
    if (call === 2) {
      held.push(res);
      return;
    }
    sendFalImage(res);
  });
  return { ...fal, held: () => held.length, release: () => held.forEach(sendFalImage) };
}

function falServer(fal, dir, extra = {}) {
  return startServer({
    ...CLEAN,
    GENAI_PROVIDER: "fal",
    FAL_KEY: "test-key",
    GENAI_FAL_BASE_URL: fal.base,
    GENAI_DAILY_IMAGE_CAP: "10",
    SPEND_STATE_PATH: path.join(dir, "spend-state.json"),
    ...extra
  });
}

// A cancel aborts the provider call already sent, but fal may have run it, so
// the in-flight image is charged; only the never-requested third is released.
test("genai async: a job cancelled after 1 of 3 charges the delivered and in-flight images", async () => {
  const dir = tempDir();
  const fal = await startHeldSecondCallFal();
  const server = await falServer(fal, dir);
  try {
    const start = await genaiAs(server, "visitor", { prompt: "otters", count: 3, async: true });
    assert.equal(start.status, 202);
    const { jobId } = await start.json();
    await waitFor(async () => fal.held() === 1 && await jobItems(server, jobId) === 1, "image 1 and call 2 in flight");
    assert.equal(await genAiImagesUsed(server), 3, "the whole batch is reserved");

    const cancelled = await fetch(`${server.base}/api/genai/job/${jobId}`, { method: "DELETE" });
    assert.equal((await cancelled.json()).status, "cancelled");
    fal.release();
    await waitFor(async () => await genAiImagesUsed(server) !== 3, "the settlement");
    assert.equal(await genAiImagesUsed(server), 2);
    assert.equal(fal.calls(), 2, "the third image was never requested");
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async: a job superseded by the same client's next prompt settles like a cancel", async () => {
  const dir = tempDir();
  const fal = await startHeldSecondCallFal();
  const server = await falServer(fal, dir);
  try {
    const start = await genaiAs(server, "visitor", { prompt: "otters", count: 3, async: true });
    const { jobId } = await start.json();
    await waitFor(async () => fal.held() === 1 && await jobItems(server, jobId) === 1, "image 1 and call 2 in flight");

    const next = await genaiAs(server, "visitor", { prompt: "badgers", count: 1, async: true });
    assert.equal(next.status, 202);
    const nextJob = await next.json();
    assert.equal((await (await fetch(`${server.base}/api/genai/job/${jobId}`)).json()).status, "cancelled");
    await waitFor(async () => await jobItems(server, nextJob.jobId) === 1, "the new prompt's image");
    // The cancel aborted call 2, so the old job settles without waiting for it.
    await waitFor(async () => await genAiImagesUsed(server) === 3, "the old job's settlement");
    assert.equal(await genAiImagesUsed(server), 3, "old job: delivered + in-flight; new job: 1");
    assert.equal(fal.calls(), 3);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai: a fal 200 whose external image URL cannot be fetched is billed; the rest is released", async () => {
  const dir = tempDir();
  const fal = await startScriptedFal((call, res) => {
    if (call === 1) {
      sendFalImage(res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    // .invalid never resolves (RFC 2606), so the download fails after fal billed.
    res.end(JSON.stringify({ images: [{ url: "https://images.invalid/otter.png" }], seed: 2 }));
  });
  const server = await falServer(fal, dir);
  try {
    const failed = await genai(server, { prompt: "otters", count: 3 });
    // An unresolvable host is a RequestPolicyError in net-policy, hence 400, not 502.
    assert.equal(failed.status, 400);
    assert.equal(fal.calls(), 2, "the third image was never requested");
    assert.equal(await genAiImagesUsed(server), 2, "the delivered image and the billed one are kept");
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai: a full queue (503 busy) releases the whole reservation", async () => {
  const dir = tempDir();
  const held = [];
  const fal = await startScriptedFal((_call, res) => held.push(res));
  const server = await falServer(fal, dir, { GENAI_PARALLEL_JOBS: "1", GENAI_QUEUE_MAX_PENDING: "1" });
  try {
    // Different clients, or the second would supersede the first in the queue.
    const active = genaiAs(server, "a", { prompt: "otters", count: 1 });
    await waitFor(() => held.length === 1, "the active call");
    const pending = genaiAs(server, "b", { prompt: "badgers", count: 1 });
    await waitFor(async () => await genAiImagesUsed(server) === 2, "the pending reservation");

    const busy = await genaiAs(server, "c", { prompt: "stoats", count: 3 });
    assert.equal(busy.status, 503);
    assert.equal(await genAiImagesUsed(server), 2, "the refused batch of 3 is released");

    held.forEach(sendFalImage);
    assert.equal((await active).status, 200);
    await waitFor(() => held.length === 2, "the pending call");
    held.slice(1).forEach(sendFalImage);
    assert.equal((await pending).status, 200);
    assert.equal(await genAiImagesUsed(server), 2);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai: result-cache and prompt-cache replays are served when the daily cap is spent", async () => {
  const dir = tempDir();
  const fal = await startScriptedFal((_call, res) => sendFalImage(res));
  const server = await falServer(fal, dir, {
    GENAI_DAILY_IMAGE_CAP: "1",
    GENAI_PROMPT_CACHE_DIR: path.join(dir, "prompt-cache")
  });
  try {
    const first = await genai(server, { prompt: "otters", count: 1 });
    assert.equal(first.status, 200);
    const cacheKey = (await first.json()).meta.genaiCacheKey;
    assert.ok(cacheKey);
    await waitFor(async () => (await (await fetch(`${server.base}/admin/live.json`)).json()).genaiPromptCache.stored >= 1,
      "the prompt cache store");
    assert.equal((await genai(server, { prompt: "badgers", count: 1 })).status, 429, "the cap is spent");

    const replay = await genai(server, { cacheKey });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).meta.cached, true);
    const repeat = await genai(server, { prompt: "otters", count: 1 });
    assert.equal(repeat.status, 200);
    assert.equal((await repeat.json()).meta.cached, true);
    assert.equal(fal.calls(), 1, "neither replay called the provider");
    assert.equal(await genAiImagesUsed(server), 1);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async: a batch with an empty slot completes as done, not complete-but-waiting", async () => {
  const dir = tempDir();
  const fal = await startScriptedFal((call, res) => {
    if (call === 2) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ images: [], seed: 1 }));
      return;
    }
    sendFalImage(res);
  });
  const server = await falServer(fal, dir);
  try {
    const start = await genaiAs(server, "visitor", { prompt: "otters", count: 3, async: true });
    assert.equal(start.status, 202);
    const { jobId } = await start.json();
    let job;
    await waitFor(async () => {
      job = await (await fetch(`${server.base}/api/genai/job/${jobId}`)).json();
      return job.status === "complete";
    }, "the job to complete");
    assert.equal(job.received, 2);
    assert.equal(job.expected, 2);
    assert.equal(job.done, true);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async: engaging the kill switch stops a running batch after the image in flight", async () => {
  const dir = tempDir();
  const killPath = path.join(dir, "KILL_SWITCH");
  const fal = await startHeldSecondCallFal();
  const server = await falServer(fal, dir, { KILL_SWITCH_PATH: killPath, KILL_SWITCH_CACHE_MS: "50" });
  try {
    const start = await genaiAs(server, "visitor", { prompt: "otters", count: 4, async: true });
    const { jobId } = await start.json();
    await waitFor(async () => fal.held() === 1 && await jobItems(server, jobId) === 1, "image 1 and call 2 in flight");
    fs.writeFileSync(killPath, "");
    await new Promise((resolve) => setTimeout(resolve, 100));
    fal.release();
    await waitFor(async () => (await (await fetch(`${server.base}/api/genai/job/${jobId}`)).json()).status === "cancelled", "the job to stop");
    assert.equal(fal.calls(), 2, "no image is requested after the switch");
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genai async: cancelling a queued job frees its queue slot for another visitor", async () => {
  const dir = tempDir();
  const held = [];
  const fal = await startScriptedFal((_call, res) => held.push(res));
  const server = await falServer(fal, dir, { GENAI_PARALLEL_JOBS: "1", GENAI_QUEUE_MAX_PENDING: "1" });
  try {
    await genaiAs(server, "a", { prompt: "otters", count: 1, async: true });
    await waitFor(() => held.length === 1, "the active call");
    const queued = await (await genaiAs(server, "b", { prompt: "badgers", count: 1, async: true })).json();
    const cancelled = await fetch(`${server.base}/api/genai/job/${queued.jobId}`, { method: "DELETE" });
    assert.equal((await cancelled.json()).status, "cancelled");

    const next = await genaiAs(server, "c", { prompt: "stoats", count: 1, async: true });
    assert.equal(next.status, 202, "the cancelled job no longer holds the only pending slot");
    held.forEach(sendFalImage);
    await waitFor(() => held.length === 2, "c's call after a's");
    held.slice(1).forEach(sendFalImage);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- a fal batch, two images at a time ------------------------------------

// Holds every generation call until the test answers it, by the seed it asked
// for (a batch seeded S asks for S, S+1, ... in slot order).
async function startHoldingFal() {
  const http = await import("node:http");
  const port = await findFreePort();
  const held = [];
  let calls = 0;
  let open = 0;
  let peak = 0;
  const server = http.default.createServer((req, res) => {
    calls += 1;
    open += 1;
    peak = Math.max(peak, open);
    res.on("close", () => {
      open -= 1;
    });
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => held.push({ seed: JSON.parse(raw || "{}").seed, res }));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const take = (seed) => {
    const index = held.findIndex((entry) => entry.seed === seed);
    assert.notEqual(index, -1, `no call held for seed ${seed}`);
    return held.splice(index, 1)[0].res;
  };
  return {
    base: `http://127.0.0.1:${port}`,
    calls: () => calls,
    open: () => open,
    peak: () => peak,
    held: () => held.map((entry) => entry.seed),
    answer(seed) {
      const png = encodePng(8, 8, Buffer.alloc(8 * 8 * 3, seed % 256));
      const res = take(seed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ images: [{ url: `data:image/png;base64,${png.toString("base64")}` }], seed }));
    },
    refuse(seed) {
      const res = take(seed);
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "busy" }));
    },
    garble(seed) {
      const res = take(seed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("not actually json");
    },
    stop() {
      for (const entry of held.splice(0)) {
        entry.res.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function jobSeeds(server, jobId) {
  const job = await (await fetch(`${server.base}/api/genai/job/${jobId}`)).json();
  return { status: job.status, seeds: job.items.map((item) => item.genai?.seed) };
}

test("fal: a batch runs two images at a time and still delivers them in slot order", async () => {
  const dir = tempDir();
  const fal = await startHoldingFal();
  const server = await falServer(fal, dir, { GENAI_FAL_PARALLEL_IMAGES: "2" });
  try {
    const start = await genaiAs(server, "visitor", { prompt: "lanterns", count: 3, seed: 1000, async: true });
    const { jobId } = await start.json();
    await waitFor(() => fal.held().length === 2, "two calls in flight");
    await settle();
    assert.deepEqual(fal.held().sort(), [1000, 1001]);
    assert.equal(fal.calls(), 2, "no third call while two are open");

    // Slot 1 first: it waits for slot 0, since the client reads items by index.
    fal.answer(1001);
    await waitFor(() => fal.held().length === 2, "slot 2 takes the freed lane");
    assert.deepEqual((await jobSeeds(server, jobId)).seeds, []);
    fal.answer(1000);
    await waitFor(async () => (await jobSeeds(server, jobId)).seeds.length === 2, "slots 0 and 1");
    fal.answer(1002);
    await waitFor(async () => (await jobSeeds(server, jobId)).status === "complete", "the batch");
    assert.deepEqual((await jobSeeds(server, jobId)).seeds, [1000, 1001, 1002]);
    assert.equal(fal.peak(), 2);
    assert.equal(await genAiImagesUsed(server), 3);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fal: a cancel aborts both images in flight and charges them, nothing more", async () => {
  const dir = tempDir();
  const fal = await startHoldingFal();
  const server = await falServer(fal, dir, { GENAI_FAL_PARALLEL_IMAGES: "2" });
  try {
    const start = await genaiAs(server, "visitor", { prompt: "lanterns", count: 4, seed: 1000, async: true });
    const { jobId } = await start.json();
    await waitFor(() => fal.held().length === 2, "two calls in flight");
    assert.equal(await genAiImagesUsed(server), 4, "the whole batch is reserved");

    await fetch(`${server.base}/api/genai/job/${jobId}`, { method: "DELETE" });
    await waitFor(() => fal.open() === 0, "both calls aborted");
    // fal may have run an aborted call, so it is charged; the two never sent are not.
    await waitFor(async () => await genAiImagesUsed(server) === 2, "the settlement");
    await settle();
    assert.equal(fal.calls(), 2);
    assert.equal(await genAiImagesUsed(server), 2);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fal: an image that finished behind a failed slot is charged though never shown", async () => {
  const dir = tempDir();
  const fal = await startHoldingFal();
  const server = await falServer(fal, dir, { GENAI_FAL_PARALLEL_IMAGES: "2" });
  try {
    const start = await genaiAs(server, "visitor", { prompt: "lanterns", count: 3, seed: 1000, async: true });
    const { jobId } = await start.json();
    await waitFor(() => fal.held().length === 2, "two calls in flight");
    // A refused call is not billed, and it stops new calls; slot 1 was already sent.
    fal.refuse(1000);
    await settle();
    assert.equal(fal.calls(), 2, "no call after the failure");
    fal.answer(1001);
    await waitFor(async () => (await jobSeeds(server, jobId)).status === "failed", "the failed batch");
    assert.deepEqual((await jobSeeds(server, jobId)).seeds, [], "slot 1 cannot be shown without slot 0");
    assert.equal(await genAiImagesUsed(server), 1, "slot 1 was bought");
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fal: two calls in flight that both answer 200 unparsable are both charged", async () => {
  // Each call has its own billed flag; one shared per job would let the first
  // failure's flag stand for both, or the second clear the first.
  const dir = tempDir();
  const fal = await startHoldingFal();
  const server = await falServer(fal, dir, { GENAI_FAL_PARALLEL_IMAGES: "2" });
  try {
    const start = await genaiAs(server, "visitor", { prompt: "lanterns", count: 2, seed: 1000, async: true });
    const { jobId } = await start.json();
    await waitFor(() => fal.held().length === 2, "two calls in flight");
    fal.garble(1000);
    fal.garble(1001);
    await waitFor(async () => (await jobSeeds(server, jobId)).status === "failed", "the failed batch");
    assert.equal(await genAiImagesUsed(server), 2);
  } finally {
    await server.stop();
    await fal.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a local GPU still generates one image at a time", async () => {
  const dir = tempDir();
  const mock = await startMockSdapi({ MOCK_SDAPI_DELAY_MS: "150" });
  const server = await startServer({
    ...CLEAN,
    GENAI_FAL_PARALLEL_IMAGES: "2",
    GENAI_PROVIDER: "a1111",
    GENAI_ENDPOINT: mock.base,
    SPEND_STATE_PATH: path.join(dir, "spend-state.json")
  });
  try {
    assert.equal((await genai(server, { prompt: "lanterns", count: 3 })).status, 200);
    const { requests } = await (await fetch(`${mock.base}/requests`)).json();
    const arrivals = requests.filter((entry) => entry.path.endsWith("/txt2img")).map((entry) => entry.at);
    assert.equal(arrivals.length, 3);
    for (let index = 1; index < arrivals.length; index += 1) {
      assert.ok(arrivals[index] - arrivals[index - 1] >= 140, `call ${index} started before call ${index - 1} answered`);
    }
  } finally {
    await server.stop();
    await mock.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
