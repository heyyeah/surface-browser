// Seeded property runner: no dependencies, reproducible, prints the seed.
//
//   forAll("name", (rand) => input, (input) => { assert... }, { runs: 100 })
//
// Case i runs with seed (base + i), so a plain `npm test` is deterministic. On
// failure the thrown error carries the seed and the (shrunk) counterexample.
// Replay one case: PROP_SEED=1234 npm test. More cases: PROP_RUNS=2000.
// Array inputs shrink by removing chunks while the check still fails; pass
// `shrink(input) => candidates[]` for anything else.

// mulberry32: unlike a bare LCG, the low bits are usable too.
export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

export const int = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
export const pick = (rand, list) => list[Math.floor(rand() * list.length)];
export const chance = (rand, p) => rand() < p;

function arrayShrinks(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return [];
  }
  const out = [];
  for (let size = Math.ceil(input.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let at = 0; at < input.length; at += size) {
      out.push([...input.slice(0, at), ...input.slice(at + size)]);
    }
  }
  return out;
}

function failure(check, input) {
  try {
    check(input);
    return null;
  } catch (err) {
    return err;
  }
}

function shrinkInput(check, input, firstErr, shrink) {
  let best = input;
  let bestErr = firstErr;
  let budget = 400;
  for (let improved = true; improved && budget > 0;) {
    improved = false;
    for (const candidate of shrink(best)) {
      budget -= 1;
      const err = failure(check, candidate);
      if (err) {
        best = candidate;
        bestErr = err;
        improved = true;
        break;
      }
      if (budget <= 0) {
        break;
      }
    }
  }
  return { input: best, err: bestErr };
}

export function forAll(name, generate, check, { runs = 100, shrink = arrayShrinks, baseSeed = 1 } = {}) {
  const replay = process.env.PROP_SEED;
  const seeds = replay !== undefined && replay !== ""
    ? [Number(replay)]
    : Array.from({ length: Number(process.env.PROP_RUNS) || runs }, (_, i) => baseSeed + i);
  for (const seed of seeds) {
    const input = generate(rng(seed));
    const err = failure(check, input);
    if (!err) {
      continue;
    }
    const small = shrinkInput(check, input, err, shrink);
    let shown;
    try {
      shown = JSON.stringify(small.input);
    } catch {
      shown = String(small.input);
    }
    if (shown && shown.length > 2000) {
      shown = `${shown.slice(0, 2000)}...`;
    }
    const out = new Error(
      `property "${name}" failed at seed ${seed} (replay: PROP_SEED=${seed})\n` +
      `counterexample: ${shown}\n${small.err?.message ?? small.err}`
    );
    out.cause = small.err;
    throw out;
  }
}
