import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// Can the JavaScript-page renderer actually start a browser? The playwright
// package being installed is not enough: each Playwright version wants its own
// Chromium build, and a package update leaves the old build behind.
//
// via: "app"      the desktop app renders with Electron (no download needed)
//      "channel"  PLAYWRIGHT_CHANNEL names a system browser (the box); launch
//                 errors still surface per render
//      "bundled"  Playwright's own build, checked on disk
//      "missing"  no playwright package
export const CHROMIUM_INSTALL_COMMAND = "cd clients/browser && npx playwright install chromium";

const CHECK_TTL_MS = 5000;
let externalRenderer = false;
let cached = null;

// extract.js's setPageRenderer() calls this.
export function setExternalRendererPresent(present) {
  externalRenderer = Boolean(present);
  cached = null;
}

export function getChromiumStatus({ now = Date.now(), resolveExecutable = bundledExecutablePath } = {}) {
  if (externalRenderer) {
    return { usable: true, via: "app" };
  }
  if (process.env.PLAYWRIGHT_CHANNEL) {
    return { usable: true, via: "channel" };
  }
  if (cached && now - cached.at < CHECK_TTL_MS) {
    return cached.status;
  }
  const executable = resolveExecutable();
  const status = executable === null
    ? { usable: false, via: "missing" }
    : { usable: isBundledBuildPresent(executable), via: "bundled" };
  cached = { at: now, status };
  return status;
}

export function resetChromiumStatusCache() {
  cached = null;
}

// headless: true launches chromium_headless_shell-<rev>, a sibling of the full
// chromium-<rev> folder whose path executablePath() returns.
export function isBundledBuildPresent(executable, exists = fs.existsSync) {
  if (!executable) {
    return false;
  }
  const parts = executable.split(path.sep);
  const index = parts.findIndex((part) => /^chromium-\d+$/.test(part));
  if (index === -1) {
    return exists(executable);
  }
  const revision = parts[index].slice("chromium-".length);
  const shellDir = [...parts.slice(0, index), `chromium_headless_shell-${revision}`].join(path.sep);
  return exists(shellDir);
}

function bundledExecutablePath() {
  try {
    const { chromium } = createRequire(import.meta.url)("playwright");
    return chromium.executablePath() || "";
  } catch {
    return null;
  }
}
