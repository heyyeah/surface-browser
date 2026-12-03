// Property tests for server-side input handling: image sniffing, size snapping,
// emoji modifier parsing, concurrency slots. Seeds and replay: scripts/lib/prop.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  ImageFormatError,
  detectRasterImage,
  inspectImportedRasterImage,
  looksLikeSvg,
  planImageSizeFit
} from "../server/images.js";
import { createConcurrencyGuard } from "../server/concurrency-guard.js";
import { parseVaryModifierTexts, splitVaryModifierEntries } from "../shared/vary-modifiers.js";
import { forAll, int, pick, chance } from "./lib/prop.mjs";

// --- Image sniffing -----------------------------------------------------------

const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function u32be(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function validHeader(rand) {
  const w = int(rand, 1, 4000);
  const h = int(rand, 1, 4000);
  const kind = pick(rand, ["png", "jpeg", "webp-x", "webp-l", "gif"]);
  const tail = Array.from({ length: int(rand, 14, 60) }, () => int(rand, 0, 255));
  switch (kind) {
    case "png":
      return { kind, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...u32be(w), ...u32be(h), ...tail] };
    case "jpeg":
      return { kind, bytes: [0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, ...new Array(10).fill(1), ...tail] };
    case "webp-x":
      return { kind, bytes: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, 0, (h - 1) & 255, ((h - 1) >> 8) & 255, 0, ...tail] };
    case "webp-l": {
      const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
      return { kind, bytes: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 8, 0, 0, 0, 0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255, 0, 0, 0, ...tail] };
    }
    default:
      return { kind, bytes: [0x47, 0x49, 0x46, 0x38, int(rand, 0, 1) ? 0x39 : 0x37, 0x61, w & 255, w >> 8, h & 255, h >> 8, ...tail] };
  }
}

const TYPE_OF = { png: "image/png", jpeg: "image/jpeg", "webp-x": "image/webp", "webp-l": "image/webp", gif: "image/gif" };

function genSniffCase(rand) {
  const header = validHeader(rand);
  const bytes = header.bytes.slice();
  const mode = pick(rand, ["valid", "flip", "truncate", "noise"]);
  if (mode === "flip") {
    for (let n = int(rand, 1, 4); n > 0; n -= 1) bytes[int(rand, 0, bytes.length - 1)] = int(rand, 0, 255);
  } else if (mode === "truncate") {
    bytes.length = int(rand, 0, bytes.length);
  } else if (mode === "noise") {
    bytes.splice(0, bytes.length, ...Array.from({ length: int(rand, 0, 80) }, () => int(rand, 0, 255)));
  }
  const declared = pick(rand, ["", "application/octet-stream", "image/png", "image/jpeg", "image/jpg", "IMAGE/WEBP; charset=x", "image/gif", "text/html", "image/svg+xml"]);
  return { kind: header.kind, mode, bytes, declared, pad: int(rand, 1, 17) };
}

function sniff(buffer) {
  try {
    return detectRasterImage(buffer);
  } catch (err) {
    assert.ok(err instanceof ImageFormatError, `unexpected ${err?.name}: ${err?.message}`);
    return "refused";
  }
}

test("image sniffing: depends only on the bytes, never on the declared type, and never throws oddly", () => {
  forAll("image sniff", genSniffCase, ({ kind, mode, bytes, declared, pad }) => {
    const buffer = Buffer.from(bytes);
    const result = sniff(buffer);
    // The same bytes at another offset of a bigger buffer, or copied, sniff the same.
    const wrapped = Buffer.concat([Buffer.alloc(pad, 0xaa), buffer, Buffer.alloc(pad, 0x55)]).subarray(pad, pad + buffer.length);
    assert.deepEqual(sniff(wrapped), result);
    assert.deepEqual(sniff(Buffer.from(buffer)), result);
    if (result && result !== "refused") {
      assert.ok(RASTER_TYPES.has(result.contentType), result.contentType);
      assert.ok(Number.isInteger(result.width) && result.width >= 1 && Number.isInteger(result.height) && result.height >= 1);
    }
    if (mode === "valid") {
      assert.equal(result?.contentType, TYPE_OF[kind]);
    }
    // Import: the declared type can only veto; it never changes what the bytes are.
    let imported;
    try {
      imported = inspectImportedRasterImage(buffer, declared);
    } catch (err) {
      assert.ok(err instanceof ImageFormatError);
    }
    if (imported) {
      assert.deepEqual(imported, result);
    } else if (result && result !== "refused") {
      const norm = declared.split(";")[0].trim().toLowerCase().replace("image/jpg", "image/jpeg");
      assert.ok(norm && norm !== "application/octet-stream" && norm !== result.contentType, `refused ${declared} for ${result.contentType}`);
    }
  }, { runs: 400, shrink: () => [] });
});

function timeMs(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

// Shapes that make a backtracking regex explode, at growing lengths.
const ADVERSARIAL = [
  (n) => "<!--".repeat(n),
  (n) => "<!-- x -->".repeat(n),
  (n) => `<?xml version="1.0"?>${" ".repeat(n)}x`,
  (n) => `<!--${"-".repeat(n)}`,
  (n) => `${"<!-- a --> ".repeat(n)}<!doctype ${"x".repeat(n)}`,
  (n) => " \n\t".repeat(n) + "<svx",
  (n) => `﻿${"<!---->".repeat(n)}<sv`,
  (n) => `<!--${"- ".repeat(n)}`
];

test("looksLikeSvg: linear on adversarial input, and only the first 4 KiB matter", () => {
  let slowest = 0;
  forAll("looksLikeSvg adversarial", (rand) => ({ shape: int(rand, 0, ADVERSARIAL.length - 1), n: int(rand, 1, 3000), tail: int(rand, 0, 500) }), ({ shape, n, tail }) => {
    const text = ADVERSARIAL[shape](n);
    const buffer = Buffer.from(text + "z".repeat(tail));
    let result;
    const ms = timeMs(() => { result = looksLikeSvg(buffer); });
    slowest = Math.max(slowest, ms);
    assert.ok(ms < 100, `${ms.toFixed(1)} ms on shape ${shape} x ${n}`);
    assert.equal(result, looksLikeSvg(buffer.subarray(0, 4096)));
    assert.equal(result, false, "no <svg ever appears");
  }, { runs: 200, shrink: () => [] });
  assert.ok(slowest < 100);
});

test("looksLikeSvg: prolog, comments and doctype in any mix still find <svg", () => {
  forAll("looksLikeSvg positive", (rand) => {
    const parts = [];
    if (chance(rand, 0.3)) parts.push("﻿");
    parts.push(" \n\t".repeat(int(rand, 0, 3)));
    if (chance(rand, 0.5)) parts.push('<?xml version="1.0" encoding="UTF-8"?>', " \n".repeat(int(rand, 0, 2)));
    for (let n = int(rand, 0, 5); n > 0; n -= 1) parts.push(`<!-- ${"c-d ".repeat(int(rand, 0, 20))}-->`, " ".repeat(int(rand, 0, 2)));
    if (chance(rand, 0.4)) parts.push("<!DOCTYPE svg PUBLIC \"x\">", "\n");
    parts.push(pick(rand, ["<svg ", "<SVG>", "<svg\n"]), "width=\"1\">", "a".repeat(int(rand, 0, 5000)));
    return parts.join("");
  }, (text) => {
    // A prolog longer than the 4 KiB window is legitimately not recognised.
    const head = text.search(/<svg/i);
    if (Buffer.byteLength(text.slice(0, head + 6)) <= 4096) {
      assert.equal(looksLikeSvg(Buffer.from(text)), true);
    }
  }, { shrink: () => [] });
});

// --- Size snapping ------------------------------------------------------------

const CAP = 589_824;

function genSize(rand) {
  const mode = int(rand, 0, 2);
  return {
    sw: int(rand, 1, 6000),
    sh: int(rand, 1, 6000),
    bw: int(rand, 64, 2048),
    bh: int(rand, 64, 2048),
    options: mode === 0 ? {} : mode === 1 ? { maxPixels: CAP } : { maxPixels: CAP, minWidth: 640, minHeight: 512 }
  };
}

test("planImageSizeFit: multiples of 64, inside the box and the area cap, nearest rounding", () => {
  forAll("size snapping", genSize, ({ sw, sh, bw, bh, options }) => {
    const { width, height } = planImageSizeFit(sw, sh, bw, bh, options);
    assert.ok(width >= 64 && height >= 64 && width % 64 === 0 && height % 64 === 0, `${width}x${height}`);
    if (options.maxPixels) {
      assert.ok(width * height <= CAP, `${width}x${height} is over the cap`);
    }
    if (options.minWidth) {
      assert.ok(width >= 640 && height >= 512, `${width}x${height} is under the floor`);
      return;
    }
    // Without a floor the box is a ceiling, and rounding goes to the nearest step.
    const boxW = Math.max(Math.floor(bw / 64) * 64, 64);
    const boxH = Math.max(Math.floor(bh / 64) * 64, 64);
    assert.ok(width <= boxW && height <= boxH, `${width}x${height} outside ${boxW}x${boxH}`);
    if (!options.maxPixels) {
      const scale = Math.min(boxW / sw, boxH / sh, 1);
      for (const [got, ideal] of [[width, sw * scale], [height, sh * scale]]) {
        if (ideal >= 32) {
          assert.ok(Math.abs(got - ideal) <= 32 + 1e-9, `${got} is not the nearest step to ${ideal}`);
        }
      }
    }
  }, { runs: 1500, shrink: () => [] });
});

// --- Emoji modifier parsing ---------------------------------------------------

const EMOJI = ["🧊", "🌶️", "🦄", "👩🏽‍🚀", "🧑‍🤝‍🧑", "🇨🇭", "🇫🇷", "🏳️‍🌈", "❤️", "👍🏽", "🦦", "🐙", "⭐"];

test("splitVaryModifierEntries: any mix of separators (or none) returns the same emoji in order", () => {
  forAll("emoji entries", (rand) => {
    const list = Array.from({ length: int(rand, 0, 12) }, () => pick(rand, EMOJI));
    const seps = list.map(() => pick(rand, ["", "", " ", ",", "\n", "\t", ", ", " ; ", "  ", "\r\n"]));
    return { list, seps, lead: pick(rand, ["", " ", "\n"]) };
  }, ({ list, seps, lead }) => {
    const raw = lead + list.map((e, i) => e + (i < list.length - 1 ? seps[i] : "")).join("");
    assert.deepEqual(splitVaryModifierEntries(raw).map((entry) => entry.emoji), list, JSON.stringify(raw));
  }, { runs: 300, shrink: () => [] });
});

const WORDS = ["otter", "playful", "wet", "fur,", "neon", "glow", "24k", "in", "the", "rain."];

test("parseVaryModifierTexts: one text per emoji from any mix of line breaks, ';' and bindings", () => {
  forAll("emoji texts", (rand) => {
    return Array.from({ length: int(rand, 0, 8) }, () => ({
      emoji: pick(rand, EMOJI),
      text: Array.from({ length: int(rand, 1, 5) }, () => pick(rand, WORDS)).join(" "),
      bind: pick(rand, [" ", ": ", " : ", "= ", " = ", "\t"]),
      line: pick(rand, ["\n", ";", "\r\n", " ;\n", "\n\n"])
    }));
  }, (entries) => {
    const raw = entries.map((e) => `${e.emoji}${e.bind}${e.text}${e.line}`).join("");
    const expected = {};
    for (const e of entries) expected[e.emoji] = e.text; // a later line overrides an earlier one
    assert.deepEqual(parseVaryModifierTexts(raw), expected, JSON.stringify(raw));
  }, { runs: 300 });
});

test("parseVaryModifierTexts: a binding with no space keeps the whole text", () => {
  assert.deepEqual(parseVaryModifierTexts("🦦:otter fur"), { "🦦": "otter fur" });
});

// --- Concurrency slots --------------------------------------------------------

function fakeRes() {
  const res = new EventEmitter();
  res.locals = {};
  res.statusCode = 200;
  res.headersSent = false;
  res.destroyed = false;
  res.setHeader = () => {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = () => { res.headersSent = true; };
  return res;
}

test("concurrency guard: slots never exceed the ceilings, double release is a no-op, all return to zero", () => {
  const MAX = 4;
  const PER_CLIENT = 2;
  const seen = { promoted: 0, refused: 0 };
  forAll("concurrency slots", (rand) => {
    const ops = [];
    for (let n = int(rand, 5, 80); n > 0; n -= 1) {
      const roll = rand();
      ops.push({ t: roll < 0.45 ? "arrive" : roll < 0.65 ? "finish" : roll < 0.8 ? "workDone" : roll < 0.9 ? "closeEarly" : "closeBusy", client: int(rand, 0, 3), pick: rand(), wait: chance(rand, 0.6) });
    }
    return ops;
  }, (ops) => {
    const guard = createConcurrencyGuard(MAX, PER_CLIENT, { waitMs: 3_600_000, clientKey: (req) => req.client });
    const reqs = [];
    const everyRes = [];
    const admitted = (r) => r.admitted && !r.released;
    // A slot is back when the response finishes, or the handler says it is done, or
    // the client leaves before any work started. A close during work only arms a backstop.
    const release = (r) => { r.released = r.released || r.admitted; };
    const check = () => {
      const live = reqs.filter(admitted);
      assert.ok(live.length <= MAX, `${live.length} slots in use, ceiling ${MAX}`);
      for (let c = 0; c < 4; c += 1) {
        assert.ok(live.filter((r) => r.client === c).length <= PER_CLIENT, `client ${c} over its ceiling`);
      }
      for (const r of reqs) {
        assert.ok(!(r.admitted && r.res.statusCode === 503), "admitted and refused");
      }
      seen.promoted = Math.max(seen.promoted, reqs.filter((r) => r.admitted && !r.immediate).length);
      seen.refused = Math.max(seen.refused, reqs.filter((r) => r.res.statusCode === 503).length);
    };
    const arrive = (client) => {
      const res = fakeRes();
      const r = { client, res, admitted: false, released: false, closed: false };
      reqs.push(r);
      everyRes.push(res);
      guard({ client }, res, () => { r.admitted = true; });
      r.immediate = r.admitted;
      return r;
    };
    try {
      for (const op of ops) {
        if (op.t === "arrive") {
          arrive(op.client);
        } else {
          const pool = reqs.filter((r) => (op.t === "closeEarly" ? !r.closed : admitted(r) || (!r.admitted && !r.closed)));
          if (pool.length === 0) continue;
          const r = pool[Math.floor(op.pick * pool.length)];
          if (op.t === "finish") {
            if (!r.admitted) continue;
            r.res.emit("finish");
            release(r);
          } else if (op.t === "workDone") {
            if (!r.admitted) continue;
            r.res.locals.concurrencyWorkStarted = true;
            r.res.locals.releaseConcurrencySlot();
            r.res.locals.releaseConcurrencySlot(); // twice: the second must change nothing
            release(r);
          } else if (op.t === "closeEarly") {
            if (r.closed) continue;
            r.closed = true;
            r.res.destroyed = true;
            r.res.emit("close");
            if (r.admitted) release(r); // no work started: the slot is freed at once
          } else if (!r.closed && r.admitted) {
            r.closed = true;
            r.res.locals.concurrencyWorkStarted = true; // work in flight: only a backstop timer is armed
            r.res.destroyed = true;
            r.res.emit("close");
          }
        }
        // Admissions the guard made on its own (a waiter promoted by a release) show up here.
        check();
      }
      // Drain: end every admitted request (which promotes waiters), until none are left.
      for (let guardRail = 0; guardRail < 1000 && reqs.some(admitted); guardRail += 1) {
        const r = reqs.find(admitted);
        r.res.locals.releaseConcurrencySlot();
        release(r);
        check();
      }
      for (const r of reqs) {
        if (!r.admitted && !r.closed && r.res.statusCode !== 503) {
          r.res.destroyed = true;
          r.res.emit("close");
        }
      }
      assert.equal(reqs.filter(admitted).length, 0);
      // Back to zero: MAX fresh requests from distinct clients are all admitted at once.
      const fresh = Array.from({ length: MAX }, (_, i) => arrive(100 + i));
      assert.ok(fresh.every((r) => r.admitted), "a slot leaked: fresh requests were not admitted");
      const extra = arrive(200);
      assert.ok(!extra.admitted, "the ceiling is gone");
      check();
    } finally {
      for (const res of everyRes) {
        res.destroyed = true;
        res.emit("close"); // clears any waiter timer still pending after a failure
      }
    }
  }, { runs: 150 });
  assert.ok(process.env.PROP_SEED || (seen.promoted > 0 && seen.refused > 0), "generator never queued or refused anyone");
});
