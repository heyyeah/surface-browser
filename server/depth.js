// POST /api/depth: depth maps for the selected sphere image, from one backend:
//   builtin — Depth Anything V2 Small in-process via transformers.js, in a worker
//             thread (server/depth-builtin.js)
//   sidecar — the Python server at DEPTH_URL (scripts/depth-spike/depth_server.py)
// resolveDepthProvider() picks it; with none the route is not mounted.
// available() says whether the backend can answer, so /api/health reports depth
// only while it can.
//
// The client posts image bytes it already has, so the route fetches nothing and
// cannot be pointed at a URL. Results are cached in memory by content hash, not
// by a client-supplied URL, so one caller cannot plant a map for another's image.

import { createHash } from "node:crypto";
import express from "express";
import { decodedPixels, detectRasterImage } from "./images.js";

// Which backend serves /api/depth:
//   DEPTH_PROVIDER=builtin|sidecar|off wins;
//   else DEPTH_URL set: non-empty = sidecar, empty = off;
//   else off in production and the desktop app, builtin on a dev server.
export function resolveDepthProvider(env = process.env, { production = env.NODE_ENV === "production", electron = Boolean(process.versions.electron) } = {}) {
  const explicit = String(env.DEPTH_PROVIDER || "").trim().toLowerCase();
  const url = String(env.DEPTH_URL ?? "").trim();
  if (explicit === "off" || explicit === "builtin") {
    return { provider: explicit, url: "" };
  }
  if (explicit === "sidecar") {
    return { provider: "sidecar", url: url || "http://127.0.0.1:8790" };
  }
  if (env.DEPTH_URL !== undefined) {
    return url ? { provider: "sidecar", url } : { provider: "off", url: "" };
  }
  return production || electron ? { provider: "off", url: "" } : { provider: "builtin", url: "" };
}

// The sidecar backend: POST the bytes, a PNG comes back.
export function createSidecarBackend({ url, timeoutMs = 20_000, fetchImpl = fetch }) {
  const endpoint = String(url || "").trim().replace(/\/+$/, "");
  // Last health check, reused for a few seconds so /api/health stays cheap.
  let probe = { at: 0, ok: false, inFlight: null };
  return {
    name: "sidecar",
    async compute(image) {
      const response = await fetchImpl(`${endpoint}/depth`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: image,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        throw new Error(`depth sidecar ${response.status}`);
      }
      return Buffer.from(await response.arrayBuffer());
    },
    async available() {
      if (Date.now() - probe.at < 10_000) {
        return probe.ok;
      }
      probe.inFlight ??= fetchImpl(`${endpoint}/health`, { signal: AbortSignal.timeout(1_000) })
        .then((response) => response.ok, () => false)
        .then((ok) => {
          probe = { at: Date.now(), ok, inFlight: null };
          return ok;
        });
      return probe.inFlight;
    }
  };
}

export function createDepthService({
  depthUrl = "",
  backend = null,
  maxBodyBytes = 4 * 1024 * 1024,
  maxInFlight = 1,
  maxQueued = 8,
  // Jobs one client may have queued or running. Held until the job settles, not
  // until the client goes: a disconnect does not stop a queued job.
  maxPerClient = 2,
  clientKey = null,
  // Decoded at full size before the model shrinks it: a 64 MP PNG under 1 MB
  // took the process to 2 GB. Clients send proxied (<= 1024 px) or GenAI images.
  maxPixels = 2048 * 2048,
  cacheEntries = 200,
  timeoutMs = 20_000,
  fetchImpl = fetch
} = {}) {
  const source = backend
    || (String(depthUrl || "").trim() ? createSidecarBackend({ url: depthUrl, timeoutMs, fetchImpl }) : null);
  const cache = new Map(); // hash -> png Buffer; Map order is recency
  const pending = new Map(); // hash -> Promise<Buffer>, so a repeat waits instead of queueing
  const waiters = [];
  const jobsByClient = new Map();
  let active = 0;
  const stats = { hits: 0, computed: 0, busy: 0, failed: 0 };

  function remember(hash, png) {
    cache.delete(hash);
    cache.set(hash, png);
    while (cache.size > cacheEntries) {
      cache.delete(cache.keys().next().value);
    }
  }

  async function acquire() {
    if (active < maxInFlight) {
      active += 1;
      return;
    }
    if (waiters.length >= maxQueued) {
      throw new DepthBusyError();
    }
    await new Promise((resolve) => waiters.push(resolve));
  }

  function release() {
    const next = waiters.shift();
    if (next) {
      next(); // the slot passes straight on
    } else {
      active -= 1;
    }
  }

  async function compute(image) {
    await acquire();
    try {
      const png = await source.compute(image);
      if (detectRasterImage(png)?.contentType !== "image/png") {
        throw new Error(`depth ${source.name} returned no PNG`);
      }
      return png;
    } finally {
      release();
    }
  }

  async function depthFor(image, client) {
    const hash = createHash("sha256").update(image).digest("hex");
    const cached = cache.get(hash);
    if (cached) {
      stats.hits += 1;
      remember(hash, cached);
      return cached;
    }
    let job = pending.get(hash);
    if (!job) {
      const held = jobsByClient.get(client) || 0;
      if (clientKey && held >= maxPerClient) {
        throw new DepthBusyError();
      }
      jobsByClient.set(client, held + 1);
      job = compute(image).finally(() => {
        pending.delete(hash);
        const left = (jobsByClient.get(client) || 1) - 1;
        if (left > 0) {
          jobsByClient.set(client, left);
        } else {
          jobsByClient.delete(client);
        }
      });
      pending.set(hash, job);
    }
    const png = await job;
    stats.computed += 1;
    remember(hash, png);
    return png;
  }

  async function handle(req, res) {
    const image = Buffer.isBuffer(req.body) ? req.body : null;
    let detected = null;
    let pixels = 0;
    try {
      detected = image ? detectRasterImage(image) : null;
      pixels = detected ? await decodedPixels(image, detected) : 0;
    } catch {
      detected = null;
    }
    if (!detected) {
      res.status(415).json({ error: "Unsupported image format" });
      return;
    }
    if (pixels > maxPixels) {
      res.status(413).json({ error: "Image too large for a depth map" });
      return;
    }
    try {
      const png = await depthFor(image, clientKey ? clientKey(req) : "");
      res.setHeader("content-type", "image/png");
      res.setHeader("content-security-policy", "default-src 'none'; sandbox");
      res.setHeader("cache-control", "no-store");
      res.send(png);
    } catch (err) {
      if (err instanceof DepthBusyError) {
        stats.busy += 1;
        res.status(503).json({ error: "busy" });
        return;
      }
      stats.failed += 1;
      res.status(502).json({ error: "Depth failed" });
    }
  }

  return {
    enabled: Boolean(source),
    provider: source?.name || "off",
    available: async () => (source ? source.available() : false),
    stats,
    cacheSize: () => cache.size,
    mount(app) {
      if (!source) {
        return;
      }
      app.post("/api/depth", express.raw({ type: () => true, limit: maxBodyBytes }), handle);
    }
  };
}

class DepthBusyError extends Error {
  constructor() {
    super("busy");
    this.name = "DepthBusyError";
  }
}
