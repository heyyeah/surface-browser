// Headset testing against a production build: `npm run headset`, then
// `ngrok http 4173`. Vite dev mode sends ~13 MB in ~80 requests per load
// (unbundled, unminified, inline source maps); this sends the ~1 MB build.
//
// vite build --watch rebuilds dist-headset/ on every client edit (reload the
// page: there is no hot update), and node --watch restarts the API when a file
// it imports changes (not on the data files it writes under server/). One process serves the page and /api, so ngrok points at it directly.
//
// TRUST_PROXY matters: without Vite's proxy in front, every ngrok request
// arrives from 127.0.0.1, and the loopback checks (settings writes, captures,
// /admin) would wave the whole internet through. Trusting the loopback hop makes
// req.ip the client ngrok names in X-Forwarded-For; a request from this Mac (no
// forwarding header) is still local. "loopback", not "1": with BIND_HOST=0.0.0.0
// a LAN peer could otherwise send X-Forwarded-For: 127.0.0.1 and be local.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist-headset");
const port = process.env.HEADSET_PORT || "4173";

let server = null;

function startServer() {
  server = spawn(process.execPath, ["--watch", "server/index.js"], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      // vite build() sets NODE_ENV=production in this process; the API must
      // keep its dev behaviour (settings token, depth, request logs).
      NODE_ENV: "development",
      PORT: port,
      SERVE_STATIC_DIR: outDir,
      TRUST_PROXY: "loopback"
    }
  });
  server.on("exit", (code, signal) => {
    if (!stopping) {
      console.error(`[headset] API exited (${signal || code})`);
      process.exit(code ?? 1);
    }
  });
  console.log(`[headset] http://127.0.0.1:${port}  ->  ngrok http ${port}`);
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    server?.kill(signal);
    process.exit(0);
  });
}

const watcher = await build({
  root,
  logLevel: "warn",
  build: { outDir, emptyOutDir: true, watch: {} }
});

watcher.on("event", (event) => {
  if (event.code === "ERROR") {
    console.error("[headset] build failed:", event.error?.message || event.error);
  } else if (event.code === "END") {
    console.log(`[headset] built ${new Date().toLocaleTimeString()}; reload the page`);
    if (!server) {
      startServer();
    }
  }
  event.result?.close?.();
});
