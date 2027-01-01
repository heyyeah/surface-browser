// Surface Browser desktop: the same Express server and client as the web build,
// in one Electron app. The server runs in this (main) process on a random
// loopback port and serves dist/; the window loads it like a browser would, so
// the app behaves exactly as when the web version runs locally.
//
// Pages that need JavaScript render in a hidden Electron window instead of
// Playwright (page-renderer.mjs).

import { app, BrowserWindow, ipcMain, Menu, net as electronNet, session, shell } from "electron";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setupDepthModel } from "./depth-model.mjs";
import { createElectronPageRenderer } from "./page-renderer.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Packaged, server/ and dist/ sit beside this file; in the repo, one level up.
const ROOT = fs.existsSync(path.join(HERE, "server")) ? HERE : path.resolve(HERE, "..");
const importFrom = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

// Matches the installer's shortcut, so Windows groups the window under it.
if (process.platform === "win32") {
  app.setAppUserModelId("net.boxc.surfacebrowser");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;
let origin = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error("The server did not start"));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
}

function depthModelRoot() {
  return path.join(app.getPath("userData"), "depth-model");
}

// Every file the server writes goes under the app's data folder: inside the app
// bundle nothing is writable. A .env in that folder configures the app the way
// one does a local web install (keys, providers); the settings panel works too.
async function configureServerEnv(port) {
  const data = app.getPath("userData");
  fs.mkdirSync(path.join(data, "logs"), { recursive: true });
  const { config } = await import("dotenv");
  config({ path: path.join(data, ".env"), quiet: true });
  const at = (name) => path.join(data, name);
  const defaults = {
    SETTINGS_FILE_PATH: at("settings.json"),
    FAVOURITES_FILE_PATH: at("favourites.json"),
    SPEND_STATE_PATH: at("spend-state.json"),
    KILL_SWITCH_PATH: at("KILL_SWITCH"),
    LIVE_STATS_PATH: at("live-stats.json"),
    QUERY_LOG_PATH: at("logs/queries.jsonl"),
    LOG_API_QUERIES_FILE: at("logs/query.log"),
    XR_DIAG_LOG_FILE: at("logs/xr-diag.log"),
    SPEND_LOG_FILE: at("logs/spend.log"),
    SCREENSHOT_DIR_PATH: at("screenshots"),
    GENAI_IMAGE_DIR_PATH: at("generated-images"),
    // The bundled speech model is not shipped (about 430 MB).
    STT_PROVIDER: "off"
  };
  for (const [key, value] of Object.entries(defaults)) {
    process.env[key] ??= value;
  }
  // Not overridable: the app must serve itself, on loopback only.
  Object.assign(process.env, {
    PORT: String(port),
    BIND_HOST: "127.0.0.1",
    SERVE_STATIC_DIR: path.join(ROOT, "dist"),
    DEPTH_APP_MODEL_ROOT: depthModelRoot(),
    // From the repo it is node_modules/onnxruntime-web, the server's default.
    DEPTH_APP_RUNTIME_DIR: ROOT === HERE ? path.join(HERE, "depth-runtime") : "",
    PLAYWRIGHT_ENABLED: "1"
  });
}

async function startServer() {
  const port = await freePort();
  await configureServerEnv(port);
  const extract = await importFrom("server/extract.js");
  const netPolicy = await importFrom("server/net-policy.js");
  const render = await importFrom("server/playwright-render.js");
  extract.setPageRenderer(createElectronPageRenderer({
    collectRenderedImages: extract.collectRenderedImages,
    renderCollectArgs: extract.renderCollectArgs,
    requestHeadersForUpstream: render.requestHeadersForUpstream,
    responseHeadersForFulfil: render.responseHeadersForFulfil,
    timings: extract.RENDER_TIMINGS,
    skippedResourceTypes: render.RENDER_SKIPPED_RESOURCE_TYPES,
    userAgent: netPolicy.browserUserAgent()
  }));
  await importFrom("server/index.js");
  await waitForPort(port);
  return `http://127.0.0.1:${port}`;
}

function isAppUrl(url) {
  return url === origin || url.startsWith(`${origin}/`);
}

function openExternally(url) {
  if (/^https?:\/\//i.test(url)) {
    void shell.openExternal(url);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: "#0b1220",
    title: "Surface Browser",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(HERE, "preload.cjs")
    }
  });
  // The app's own pages stay in the window; any other link opens in the
  // system browser, so no web page ever runs with the app's origin.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      openExternally(url);
    }
  });
  // index.html's <title> names the WebXR build; there is no VR on the desktop.
  mainWindow.on("page-title-updated", (event) => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(["fullscreen", "clipboard-sanitized-write"].includes(permission));
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  void mainWindow.loadURL(origin);
}

// Update state has one writer, setUpdateState(). Values: "idle" | "checking" |
// "available" | "downloading" | "installing". Nothing downloads until the
// visitor clicks Update; after that it installs and restarts without asking again.
let updateState = "idle";
let updateVersion = "";
let manualCheck = false;
let updaterPromise = null;

function setUpdateState(state, version = updateVersion) {
  updateState = state;
  updateVersion = version;
}

function updatesSupported() {
  return app.isPackaged && ["darwin", "win32"].includes(process.platform);
}

// The page shows these as a toast (src/desktop-update.js). Kinds: "available" |
// "downloading" | "latest" | "error" | "failed" | "checking" | "unsupported".
function notifyPage(kind, version = updateVersion) {
  mainWindow?.webContents.send("update-notice", { kind, version });
}

function fromMainWindow(event) {
  return mainWindow !== null && event.sender === mainWindow.webContents;
}

// The startup check can find an update before the page has loaded.
ipcMain.handle("update-pending", (event) =>
  fromMainWindow(event) && ["available", "downloading"].includes(updateState)
    ? { kind: updateState, version: updateVersion }
    : null);

ipcMain.on("update-download", async (event) => {
  if (!fromMainWindow(event) || updateState !== "available") {
    return;
  }
  setUpdateState("downloading");
  notifyPage("downloading");
  try {
    await (await updaterPromise).autoUpdater.downloadUpdate();
  } catch {
    // The "error" event has already reported it.
  }
});

async function startDepthModel() {
  setupDepthModel({
    ipcMain,
    model: await importFrom("server/depth-model.js"),
    root: depthModelRoot(),
    // Chromium's network stack, for the system's proxy settings; uncached, or it
    // keeps a second copy of the weights.
    fetchImpl: (url, options) => electronNet.fetch(url, { ...options, credentials: "omit", cache: "no-store" }),
    isTrusted: fromMainWindow,
    send: (channel, data) => mainWindow?.webContents.send(channel, data)
  });
}

function getUpdater() {
  updaterPromise ??= import("electron-updater").then(({ default: updater }) => {
    const { autoUpdater } = updater;
    autoUpdater.autoDownload = false;
    autoUpdater.on("update-available", (info) => {
      manualCheck = false;
      setUpdateState("available", info.version);
      notifyPage("available");
    });
    autoUpdater.on("update-not-available", () => {
      setUpdateState("idle");
      if (manualCheck) {
        manualCheck = false;
        notifyPage("latest", app.getVersion());
      }
    });
    autoUpdater.on("update-downloaded", (info) => {
      setUpdateState("installing", info.version);
      autoUpdater.quitAndInstall();
    });
    autoUpdater.on("error", (err) => {
      console.warn("Update failed:", err?.message);
      if (updateState === "downloading" || updateState === "installing") {
        setUpdateState("available");
        notifyPage("failed");
        return;
      }
      setUpdateState("idle");
      if (manualCheck) {
        manualCheck = false;
        notifyPage("error");
      }
    });
    return updater;
  });
  return updaterPromise;
}

async function checkForUpdates({ manual = false } = {}) {
  if (!updatesSupported()) {
    if (manual) {
      notifyPage("unsupported");
    }
    return;
  }
  if (updateState !== "idle") {
    if (manual && updateState !== "installing") {
      notifyPage(updateState);
    }
    return;
  }
  manualCheck = manual;
  setUpdateState("checking");
  try {
    await (await getUpdater()).autoUpdater.checkForUpdates();
  } catch {
    // The "error" event has already reported it.
    if (updateState === "checking") {
      setUpdateState("idle");
    }
  }
}

function buildMenu() {
  const checkItem = { label: "Check for Updates…", click: () => void checkForUpdates({ manual: true }) };
  const template = process.platform === "darwin"
    ? [
      {
        role: "appMenu",
        submenu: [
          { role: "about" },
          checkItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" }
        ]
      },
      { role: "fileMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" }
    ]
    : [
      { role: "fileMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
      { role: "help", submenu: [checkItem, { role: "about" }] }
    ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  app.quit();
});

app.whenReady().then(async () => {
  origin = await startServer();
  await startDepthModel();
  // Keyed by origin, and the port changes at every launch: earlier entries are
  // never used again, and the depth runtime alone adds 17 MB each time.
  await session.defaultSession.clearCodeCaches({}).catch(() => {});
  buildMenu();
  createWindow();
  void checkForUpdates();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
