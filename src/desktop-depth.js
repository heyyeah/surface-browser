// The desktop app's "Depth model" row in Settings: offers the download, shows
// its progress, then turns depth relief on without a restart. The download runs
// in the app's main process (desktop/depth-model.mjs) and outlives this panel.
import { detectLocalModel } from "./depth-placement.js";
import { refreshDepth } from "./depth.js";

const FAILURES = {
  offline: "No internet connection. Depth relief stays off; everything else works.",
  disk: "Not enough disk space for the depth model.",
  failed: "The depth model could not be downloaded. Please try again later."
};
const megabytes = (bytes) => Math.round(bytes / 1e6);

// The row now on screen; an older one (Settings was reopened) stops updating.
let currentRow = null;
let listening = false;

// Null outside the desktop app.
export function buildDepthModelRow(makeEl) {
  const bridge = window.surfaceDesktop?.depthModel;
  if (!bridge) {
    return null;
  }
  const row = makeEl("div", "settings-field", { tabindex: "-1" });
  row.appendChild(makeEl("label", null, { text: "Depth model" }));
  const text = makeEl("div", "settings-hint", { role: "status" });
  const actions = makeEl("div", "settings-test-row");
  row.append(text, actions);
  currentRow = row;

  let dtype = null;
  let size = 0;
  const button = (label, onClick) => {
    const el = makeEl("button", "settings-test-btn", { type: "button", text: label });
    el.addEventListener("click", onClick);
    return el;
  };

  // The only writer of the row. Phases: "checking" | "missing" | "confirm" |
  // "downloading" | "ready" | "error".
  const show = (phase, { received = 0, total = size, message = "" } = {}) => {
    const focused = actions.contains(document.activeElement);
    row.dataset.phase = phase;
    text.textContent = {
      checking: "Checking…",
      missing: "Depth relief needs a model that is not installed.",
      confirm: `Download the Depth Anything V2 Small model (${megabytes(size)} MB) from Hugging Face? It is kept on this computer and runs here.`,
      downloading: `Downloading: ${megabytes(received)} of ${megabytes(total)} MB`,
      ready: "Installed. The next images you open get relief.",
      error: message
    }[phase];
    const buttons = {
      missing: () => [button("Download…", () => show("confirm"))],
      confirm: () => [button("Download", start), button("Cancel", () => show("missing"))],
      downloading: () => [button("Cancel", () => bridge.cancel())],
      error: () => [button("Try again", start)]
    }[phase]?.() || [];
    actions.replaceChildren(...buttons);
    actions.hidden = !buttons.length;
    if (focused) {
      // Focus left on a removed button would take Escape away from the dialog.
      (buttons[0] || row).focus();
    }
  };

  async function start() {
    show("downloading");
    const result = await bridge.download(dtype);
    if (result?.ok) {
      await refreshDepth();
      show("ready");
    } else if (result?.reason === "cancelled") {
      show("missing");
    } else {
      show("error", { message: FAILURES[result?.reason] || FAILURES.failed });
    }
  }

  row.onProgress = ({ received, total }) => {
    if (row.dataset.phase === "downloading") {
      text.textContent = `Downloading: ${megabytes(received)} of ${megabytes(total)} MB`;
    }
  };
  if (!listening) {
    listening = true;
    bridge.onProgress((progress) => currentRow?.onProgress(progress));
  }

  show("checking");
  void (async () => {
    ({ dtype } = await detectLocalModel(navigator.gpu));
    const status = await bridge.status(dtype);
    size = status?.total || 0;
    if (status?.state === "downloading") {
      // Joins the running download.
      await start();
    } else {
      show(status?.state === "ready" ? "ready" : "missing");
    }
  })();
  return row;
}
