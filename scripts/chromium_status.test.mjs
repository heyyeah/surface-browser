import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getChromiumStatus,
  isBundledBuildPresent,
  resetChromiumStatusCache,
  setExternalRendererPresent
} from "../server/chromium-status.js";
import { startServer } from "./contract_helpers.mjs";

test("bundled build: the headless shell beside chromium-<rev> decides", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ms-playwright-"));
  try {
    const exe = path.join(root, "chromium-1254", "chrome-mac-arm64", "Chrome");
    assert.equal(isBundledBuildPresent(exe), false, "nothing installed");
    fs.mkdirSync(path.join(root, "chromium_headless_shell-1248"), { recursive: true });
    assert.equal(isBundledBuildPresent(exe), false, "an older build does not count");
    fs.mkdirSync(path.join(root, "chromium_headless_shell-1254"), { recursive: true });
    assert.equal(isBundledBuildPresent(exe), true);
    assert.equal(isBundledBuildPresent(""), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("status: app renderer and channel are usable without a download; missing package is not", () => {
  const savedChannel = process.env.PLAYWRIGHT_CHANNEL;
  try {
    delete process.env.PLAYWRIGHT_CHANNEL;
    resetChromiumStatusCache();
    assert.deepEqual(getChromiumStatus({ resolveExecutable: () => null }), { usable: false, via: "missing" });
    resetChromiumStatusCache();
    assert.deepEqual(
      getChromiumStatus({ resolveExecutable: () => "/nowhere/chromium-1/chrome" }),
      { usable: false, via: "bundled" }
    );
    process.env.PLAYWRIGHT_CHANNEL = "chrome";
    assert.deepEqual(getChromiumStatus({ resolveExecutable: () => null }), { usable: true, via: "channel" });
    delete process.env.PLAYWRIGHT_CHANNEL;
    setExternalRendererPresent(true);
    assert.deepEqual(getChromiumStatus({ resolveExecutable: () => null }), { usable: true, via: "app" });
  } finally {
    setExternalRendererPresent(false);
    resetChromiumStatusCache();
    if (savedChannel === undefined) {
      delete process.env.PLAYWRIGHT_CHANNEL;
    } else {
      process.env.PLAYWRIGHT_CHANNEL = savedChannel;
    }
  }
});

test("status is cached briefly, then re-checked (an install needs no restart)", () => {
  resetChromiumStatusCache();
  let installed = false;
  const resolveExecutable = () => (installed ? "" : "/nowhere/chromium-1/chrome");
  const first = getChromiumStatus({ now: 1000, resolveExecutable });
  installed = true;
  assert.equal(getChromiumStatus({ now: 2000, resolveExecutable }), first, "within the TTL");
  assert.notEqual(getChromiumStatus({ now: 10_000, resolveExecutable }), first, "after it");
  resetChromiumStatusCache();
});

test("settings: PLAYWRIGHT_ENABLED defaults to the browser being usable, and meta says how to install", async () => {
  // A channel counts as usable without touching disk, so the default is predictable here.
  const server = await startServer({ PLAYWRIGHT_ENABLED: "", PLAYWRIGHT_CHANNEL: "chrome" });
  try {
    const payload = await (await fetch(`${server.base}/api/settings`)).json();
    assert.equal(payload.settings.PLAYWRIGHT_ENABLED.value, true);
    assert.equal(payload.settings.PLAYWRIGHT_ENABLED.source, "default");
    assert.equal(payload.meta.chromium.usable, true);
    assert.equal(payload.meta.chromium.via, "channel");
    assert.match(payload.meta.chromium.installCommand, /npx playwright install chromium/);
    const health = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(health.playwright, true);

    const put = await fetch(`${server.base}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { PLAYWRIGHT_ENABLED: false } })
    });
    assert.equal(put.status, 200);
    const after = await (await fetch(`${server.base}/api/health`)).json();
    assert.equal(after.playwright, false, "the saved choice beats the default");
  } finally {
    await server.stop();
  }
});

test("settings: an explicit env 0 turns it off even with a browser", async () => {
  const server = await startServer({ PLAYWRIGHT_ENABLED: "0", PLAYWRIGHT_CHANNEL: "chrome" });
  try {
    const payload = await (await fetch(`${server.base}/api/settings`)).json();
    assert.equal(payload.settings.PLAYWRIGHT_ENABLED.value, false);
    assert.equal(payload.settings.PLAYWRIGHT_ENABLED.source, "env");
  } finally {
    await server.stop();
  }
});
