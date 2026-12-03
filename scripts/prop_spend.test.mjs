// Property tests for server/spend-guard.js. Seeds and replay: scripts/lib/prop.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createSpendGuard, spendClientKey, utcDayKey } from "../server/spend-guard.js";
import { forAll, int, pick, chance, rng } from "./lib/prop.mjs";

const CAPS = { genaiDaily: 30, genaiDailyPerIp: 8, searchDaily: 20, searchDailyPerIp: 5 };
const LIMITS = { genai: { global: 30, ip: 8 }, search: { global: 20, ip: 5 } };
const PREFIX_FACTOR = 4;
const KEYS = [
  "",
  "1.2.3.4",
  "5.6.7.8",
  spendClientKey("2001:db8:1:2::1"),
  spendClientKey("2001:db8:1:3::9"), // same /48 as the one above
  spendClientKey("2001:db8:9:9::1")
];
const prefix48 = (key) => /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(key)?.[1] ?? "";

function genOps(rand) {
  const ops = [];
  for (let n = int(rand, 5, 60); n > 0; n -= 1) {
    const roll = rand();
    if (roll < 0.5) {
      ops.push({ t: "reserve", scope: pick(rand, ["genai", "genai", "search"]), key: int(rand, 0, KEYS.length - 1), amount: int(rand, 0, 15) });
    } else if (roll < 0.65) {
      ops.push({ t: "settle", pick: rand(), delivered: rand() });
    } else if (roll < 0.8) {
      ops.push({ t: "refund", pick: rand() });
    } else if (roll < 0.92) {
      // Sometimes a long jump that crosses UTC midnight.
      ops.push({ t: "advance", ms: chance(rand, 0.3) ? int(rand, 3, 30) * 3_600_000 : int(rand, 1, 600_000) });
    } else {
      ops.push({ t: "restart" });
    }
  }
  return ops;
}

function runSpendOps(ops) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surface-browser-prop-spend-"));
  try {
    let nowMs = Date.parse("2026-03-10T12:00:00Z");
    const open = () => createSpendGuard({
      caps: CAPS,
      statePath: path.join(dir, "spend.json"),
      persistDelayMs: 3_600_000,
      ipv6PrefixFactor: PREFIX_FACTOR,
      now: () => nowMs
    });
    let guard = open();
    const receipts = [];

    // What a correct guard holds for the current UTC day, rebuilt from receipts alone.
    const model = (scope) => {
      const day = utcDayKey(nowMs);
      const byKey = new Map();
      const byPrefix = new Map();
      let total = 0;
      for (const rec of receipts) {
        if (rec.scope !== scope || rec.day !== day || rec.held === 0) continue;
        total += rec.held;
        if (rec.key) byKey.set(rec.key, (byKey.get(rec.key) || 0) + rec.held);
        const p = prefix48(rec.key);
        if (p) byPrefix.set(p, (byPrefix.get(p) || 0) + rec.held);
      }
      return { total, byKey, byPrefix };
    };

    for (const op of ops) {
      if (op.t === "advance") {
        nowMs += op.ms;
      } else if (op.t === "reserve") {
        const key = KEYS[op.key];
        const before = model(op.scope);
        const limit = LIMITS[op.scope];
        const p = prefix48(key);
        const expectOk = op.amount === 0 || (
          before.total + op.amount <= limit.global &&
          (!key || (before.byKey.get(key) || 0) + op.amount <= limit.ip) &&
          (!p || (before.byPrefix.get(p) || 0) + op.amount <= limit.ip * PREFIX_FACTOR)
        );
        const r = guard.reserve(op.scope, { key, amount: op.amount });
        assert.equal(r.ok, expectOk, `reserve ${JSON.stringify(op)} expected ok=${expectOk}, got ${JSON.stringify(r)}`);
        if (r.ok && r.amount > 0) {
          receipts.push({ r, scope: op.scope, key: r.key, day: r.day, held: r.amount, open: true });
        }
        // Counters match the receipts exactly, per scope and per client. Only a
        // real reservation rolls the day over, so a zero-amount one proves nothing.
        for (const scope of op.amount > 0 ? ["genai", "search"] : []) {
          const m = model(scope);
          assert.equal(guard.snapshot()[scope].total, m.total, `${scope} total`);
          assert.ok(m.total <= LIMITS[scope].global, `${scope} total over cap`);
          assert.deepEqual(
            new Map(guard.clients(scope).map((c) => [c.key, c.used])),
            m.byKey,
            `${scope} per-client counts`
          );
        }
      } else if (op.t === "settle" || op.t === "refund") {
        const live = receipts.filter((rec) => rec.open);
        if (live.length === 0) continue;
        const rec = live[Math.floor(op.pick * live.length)];
        rec.open = false; // exactly once, as the callers promise
        if (op.t === "refund") {
          guard.release(rec.r);
          rec.held = 0;
        } else {
          const delivered = Math.floor(op.delivered * (rec.r.amount + 1));
          guard.release(rec.r, rec.r.amount - delivered);
          rec.held = delivered;
        }
      } else {
        // Restart: whatever was flushed reloads identically.
        guard.flush();
        const next = open();
        const a = guard.snapshot();
        const b = next.snapshot();
        assert.deepEqual({ genai: b.genai, search: b.search, day: b.day }, { genai: a.genai, search: a.search, day: a.day });
        assert.deepEqual(next.clients("genai"), guard.clients("genai"));
        guard = next;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("spend guard: counters equal the live receipts, never exceed a cap, survive restart and midnight", () => {
  forAll("spend-guard conservation", genOps, runSpendOps, { runs: 30 });
});

// --- spendClientKey ---------------------------------------------------------

const hex = (n) => n.toString(16);

function genHextet(rand) {
  return chance(rand, 0.35) ? 0 : int(rand, 1, 0xffff);
}

// Every legal-ish spelling of 8 hextets: random zero-run compression (any run,
// not only the longest), case, leading zeros, an embedded IPv4 tail, a zone id.
function spell(rand, h) {
  const style = (n) => {
    let s = hex(n);
    if (chance(rand, 0.4)) s = s.padStart(4, "0");
    return chance(rand, 0.5) ? s.toUpperCase() : s;
  };
  let groups = h.map(style);
  let tail = null;
  if (chance(rand, 0.25)) {
    tail = `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
    groups = groups.slice(0, 6);
  }
  const runs = [];
  for (let i = 0; i < groups.length; i += 1) {
    if (h[i] !== 0) continue;
    let j = i;
    while (j < groups.length && h[j] === 0) j += 1;
    runs.push([i, j]);
    i = j;
  }
  let text;
  if (runs.length && chance(rand, 0.7)) {
    const [from, to] = pick(rand, runs);
    const len = int(rand, 1, to - from);
    const start = from + int(rand, 0, to - from - len);
    const left = groups.slice(0, start).join(":");
    const right = [...groups.slice(start + len), ...(tail ? [tail] : [])].join(":");
    text = `${left}::${right}`;
  } else {
    text = [...groups, ...(tail ? [tail] : [])].join(":");
  }
  return chance(rand, 0.15) ? `${text}%${pick(rand, ["eth0", "en1", "12"])}` : text;
}

function genAddressCase(rand) {
  const head = [];
  do {
    head.length = 0;
    for (let i = 0; i < 4; i += 1) head.push(genHextet(rand));
  } while (head.every((v) => v === 0)); // the all-zero /64 is where IPv4-mapped lives
  const lower = () => Array.from({ length: 4 }, () => genHextet(rand));
  const other = head.slice();
  other[int(rand, 0, 3)] ^= int(rand, 1, 0xffff); // differs in at least one hextet
  if (other.every((v) => v === 0)) other[0] = 1;
  return { head, other, a: lower(), b: lower(), c: lower(), spellSeed: int(rand, 0, 2 ** 30) };
}

test("spendClientKey: every spelling inside one /64 gives one key, other /64s differ", () => {
  forAll("spendClientKey /64", genAddressCase, ({ head, other, a, b, c, spellSeed }) => {
    const rand = rng(spellSeed);
    const inside = [[...head, ...a], [...head, ...b], [...head, ...c]];
    const spellings = inside.flatMap((h) => [spell(rand, h), spell(rand, h), spell(rand, h)]);
    for (const text of spellings) {
      assert.ok(net.isIPv6(text.split("%")[0]), `generator made an invalid address: ${text}`);
    }
    const keys = new Set(spellings.map(spendClientKey));
    assert.equal(keys.size, 1, `spellings split across keys: ${[...keys].join(" | ")} for ${spellings.join(" ")}`);
    const outside = spendClientKey(spell(rand, [...other, ...a]));
    assert.notEqual(outside, [...keys][0], `different /64 collapsed: ${[...other, ...a].map(hex).join(":")}`);
  }, { shrink: () => [], runs: 300 });
});

test("spendClientKey: IPv4-mapped spellings equal the dotted IPv4 key; junk never throws", () => {
  forAll("spendClientKey mapped", (rand) => ({ q: [int(rand, 0, 255), int(rand, 0, 255), int(rand, 0, 255), int(rand, 0, 255)], upper: chance(rand, 0.5), junk: int(rand, 0, 1e9) }), ({ q, upper, junk }) => {
    const dotted = q.join(".");
    const hexForm = `::ffff:${hex((q[0] << 8) | q[1])}:${hex((q[2] << 8) | q[3])}`;
    const forms = [`::ffff:${dotted}`, hexForm, `0:0:0:0:0:ffff:${dotted}`, `0000:0000:0000:0000:0000:FFFF:${dotted}`];
    for (const form of forms) {
      assert.equal(spendClientKey(upper ? form.toUpperCase() : form), dotted);
    }
    const noise = [String(junk), `${junk}:${junk}`, "::::", ":::1", "1::2::3", `${dotted}.5`, "", null, undefined, { toString: () => "x" }];
    for (const value of noise) {
      assert.equal(typeof spendClientKey(value), "string");
    }
  }, { shrink: () => [], runs: 200 });
});

test("spend guard: the first clients() after midnight lists today's clients, not yesterday's", () => {
  let nowMs = Date.parse("2026-03-10T12:00:00Z");
  const guard = createSpendGuard({ caps: CAPS, now: () => nowMs });
  assert.equal(guard.reserve("genai", { key: "1.2.3.4", amount: 8 }).ok, true);
  nowMs += 24 * 3_600_000;
  assert.deepEqual(guard.clients("genai"), []);
});
