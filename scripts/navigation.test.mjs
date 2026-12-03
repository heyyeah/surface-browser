import test from "node:test";
import assert from "node:assert/strict";
import { genAiAddressText, pendingDestination, resolveBackTarget, sameDestination } from "../src/navigation.js";

const Z = { mode: "url", query: "https://example.com" };
const A = { mode: "genai", query: "boxccd still 03 from boxc.net", source: { id: "a" } };
const B = { mode: "genai", query: "boxccd still 03 from boxc.net", source: { id: "b", stack: ["🌹"] } };

test("Back with nothing pending pops the history", () => {
  assert.deepEqual(resolveBackTarget({ history: [Z], current: A, pending: null }), { entry: Z, pop: true });
});

test("Back while a new destination loads returns to the page being left", () => {
  // B has no images yet, so A was never pushed: popping would skip it.
  assert.deepEqual(resolveBackTarget({ history: [Z], current: A, pending: B }), { entry: A, pop: false });
});

test("a variation of the same prompt is a new destination", () => {
  assert.equal(sameDestination(A, B), false, "same prompt, different source image");
});

test("Back during a reload of the current page pops as usual", () => {
  const reload = { mode: A.mode, query: A.query, source: { id: "a" } };
  assert.deepEqual(resolveBackTarget({ history: [Z], current: A, pending: reload }), { entry: Z, pop: true });
});

test("Back with no current page and nothing behind has nowhere to go", () => {
  assert.deepEqual(resolveBackTarget({ history: [], current: null, pending: B }), { entry: null, pop: true });
});

test("an image import with no prompt yet is pending too", () => {
  const launch = { mode: "genai", query: null };
  assert.deepEqual(resolveBackTarget({ history: [], current: Z, pending: launch }), { entry: Z, pop: false });
});

// State after Z then A loaded and A's sphere is showing.
function inSphereOfA(overrides = {}) {
  return {
    cycleRequestInFlight: false,
    extractedItems: [{ imageUrl: "https://example.com/a.jpg" }],
    menuLoad: { mode: A.mode, query: A.query, failed: false },
    genAiLaunch: null,
    pendingExitQuery: null,
    ...overrides
  };
}

function backFrom(state) {
  return resolveBackTarget({ history: [Z], current: A, pending: pendingDestination(state, null) });
}

test("Back after a failed img2img import returns to the page just left", () => {
  // The import failed, so the exit landed in an empty tunnel (prepareForTunnelRun)
  // without any request starting: menuLoad is still A's, not failed.
  assert.deepEqual(backFrom(inSphereOfA({ extractedItems: [] })), { entry: A, pop: false });
  // ...and while the import was still running it was already pending.
  assert.deepEqual(backFrom(inSphereOfA({ genAiLaunch: { status: "importing" } })), { entry: A, pop: false });
});

test("Back from a showing page still pops", () => {
  assert.deepEqual(backFrom(inSphereOfA()), { entry: Z, pop: true });
});

test("Back after a failed reload of the current page pops as usual", () => {
  const page = { mode: "url", query: "https://example.org" };
  const state = inSphereOfA({ extractedItems: [], menuLoad: { ...page, failed: true } });
  assert.deepEqual(
    resolveBackTarget({ history: [Z], current: page, pending: pendingDestination(state, null) }),
    { entry: Z, pop: true }
  );
});

test("the address bar adds the varied image's emoji chain to the prompt", () => {
  assert.equal(genAiAddressText("otters", []), "otters");
  assert.equal(genAiAddressText("otters", undefined), "otters");
  assert.equal(genAiAddressText("otters", ["🌹"]), "otters 🌹");
  assert.equal(genAiAddressText("otters", ["🌹", "🐙"]), "otters 🌹🐙");
});
