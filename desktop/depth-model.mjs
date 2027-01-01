// The optional depth model: reports whether it is on disk and downloads it when
// the visitor says so in Settings (src/desktop-depth.js). The page may only name
// a precision; files, revision and hashes come from server/depth-model.js.

const CHANNEL = "depth-model";

function failureReason(err, signal) {
  if (signal.aborted) {
    return "cancelled";
  }
  const text = `${err?.code || ""} ${err?.message || ""} ${err?.cause?.code || ""}`;
  if (/ENOSPC/.test(text)) {
    return "disk";
  }
  return /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ENOTFOUND|EAI_AGAIN/.test(text) ? "offline" : "failed";
}

// `model` is the server/depth-model.js module; `isTrusted(event)` says the
// message came from the app's own window; `send(channel, data)` reaches it.
export function setupDepthModel({ ipcMain, model, root, fetchImpl, isTrusted, send }) {
  // null | { dtype, received, total, controller, done }. Written only by
  // download(), which clears it on every outcome.
  let active = null;

  function status(dtype) {
    const names = model.depthModelFilesFor(dtype);
    if (!names) {
      return null;
    }
    const total = names.reduce((sum, name) => sum + model.DEPTH_MODEL_PIN.files[name].size, 0);
    if (active) {
      return { state: "downloading", received: active.received, total: active.total };
    }
    return { state: model.hasDepthModel(root, dtype) ? "ready" : "missing", received: 0, total };
  }

  async function download(dtype) {
    const names = model.depthModelFilesFor(dtype);
    if (!names) {
      return { ok: false, reason: "failed" };
    }
    if (active) {
      return active.done;
    }
    const controller = new AbortController();
    const job = { dtype, received: 0, total: status(dtype).total, controller, done: null };
    active = job;
    let lastSent = 0;
    job.done = model.downloadDepthModel({
      root,
      names,
      fetchImpl,
      signal: controller.signal,
      onProgress({ received, total }) {
        job.received = received;
        if (Date.now() - lastSent > 200 || received === total) {
          lastSent = Date.now();
          send(`${CHANNEL}-progress`, { received, total });
        }
      }
    }).then(
      () => ({ ok: true }),
      (err) => {
        const reason = failureReason(err, controller.signal);
        if (reason !== "cancelled") {
          console.warn("Depth model download failed:", err?.message);
        }
        return { ok: false, reason };
      }
    ).finally(() => {
      active = null;
    });
    return job.done;
  }

  ipcMain.handle(`${CHANNEL}-status`, (event, dtype) => (isTrusted(event) ? status(dtype) : null));
  ipcMain.handle(`${CHANNEL}-download`, (event, dtype) => (isTrusted(event) ? download(dtype) : null));
  ipcMain.on(`${CHANNEL}-cancel`, (event) => {
    if (isTrusted(event)) {
      active?.controller.abort();
    }
  });
}
