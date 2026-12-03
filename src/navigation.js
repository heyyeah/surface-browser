// Pure navigation helpers (no DOM, no state import), tested in
// scripts/navigation.test.mjs.

function sameDestination(left, right) {
  return Boolean(left && right)
    && left.mode === right.mode
    && left.query === right.query
    && (left.source?.id || "") === (right.source?.id || "");
}

// Where Back goes. A destination still on its way (a request with no images
// yet, an image import, a sphere exit toward a link) is not on the history
// stack: the page being left is only pushed once the new one has images. So
// popping then would skip the page the viewer is leaving; Back abandons the
// pending one and returns there instead. A pending reload of the current page
// (a tunnel cycle) is not a new destination, so Back pops as usual.
function resolveBackTarget({ history, current, pending }) {
  if (pending && current && !sameDestination(pending, current)) {
    return { entry: current, pop: false };
  }
  return { entry: history.length ? history[history.length - 1] : null, pop: true };
}

// Pending, but not any page: an img2img launch whose import failed lands in an
// empty tunnel without a request (and so without a failed menuLoad).
const NO_DESTINATION = Object.freeze({ mode: null, query: null });

// The destination the viewer is heading to but has not reached: a request still
// running, an image import, or a sphere exit toward a link. `state` is the app
// state; `requestTarget` the running request's destination.
function pendingDestination(state, requestTarget) {
  if (state.cycleRequestInFlight) {
    return requestTarget;
  }
  // An empty tunnel with nothing loading: the viewer is on neither page, so Back
  // returns to the one they left rather than the one before it.
  if (state.extractedItems.length === 0) {
    return state.menuLoad?.failed ? state.menuLoad : NO_DESTINATION;
  }
  if (state.genAiLaunch) {
    return { mode: "genai", query: null };
  }
  if (state.pendingExitQuery) {
    return {
      mode: state.pendingExitMode || state.currentLoadMode,
      query: state.pendingExitQuery,
      source: state.pendingExitSource
    };
  }
  return null;
}

// The address bar for a GenAI run: the prompt, then the emoji chain of the image
// it varies, so each round reads differently and going Back visibly changes it.
// Display only; the request and its history entry keep the bare prompt.
function genAiAddressText(prompt, stack) {
  const emoji = Array.isArray(stack) ? stack.filter(Boolean).join("") : "";
  return emoji ? `${prompt} ${emoji}` : prompt;
}

export { sameDestination, resolveBackTarget, pendingDestination, genAiAddressText };
