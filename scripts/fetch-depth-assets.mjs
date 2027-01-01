#!/usr/bin/env node
// Fills a depth assets folder (server/depth-assets.js): the installed
// onnxruntime-web runtime, copied from node_modules, and the Depth Anything V2
// Small weights from Hugging Face at the revision in the folder's manifest (a
// new folder gets the one pinned in server/depth-model.js). Only what is missing
// is fetched, checked against size and sha256; a complete folder makes no
// network request.
//
//   node scripts/fetch-depth-assets.mjs <dir> [--refresh-model]
//
// --refresh-model looks up the repo's current revision instead of keeping the
// one in the manifest.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEPTH_MODEL_FILES, DEPTH_MODEL_ID, MANIFEST_NAME, ORT_FILES, installedOrt } from "../server/depth-assets.js";
import { DEPTH_MODEL_PIN, HUGGING_FACE, depthModelDir, downloadDepthModel } from "../server/depth-model.js";

function readManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), "utf8"));
  } catch {
    return {};
  }
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.part`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

async function resolveRevision(fetchImpl) {
  const response = await fetchImpl(`${HUGGING_FACE}/api/models/${DEPTH_MODEL_ID}?blobs=true`);
  if (!response.ok) {
    throw new Error(`Hugging Face model info: HTTP ${response.status}`);
  }
  const info = await response.json();
  const revision = String(info?.sha || "");
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error("Hugging Face model info has no revision");
  }
  const files = {};
  for (const file of DEPTH_MODEL_FILES) {
    const sibling = info.siblings?.find((entry) => entry.rfilename === file);
    if (!sibling || !Number.isInteger(sibling.size)) {
      throw new Error(`Hugging Face lists no ${file} with a size`);
    }
    files[file] = { size: sibling.size, ...(sibling.lfs?.sha256 ? { sha256: sibling.lfs.sha256 } : {}) };
  }
  return { revision, files };
}

export async function fetchDepthAssets({
  dir,
  ort = installedOrt(),
  fetchImpl = fetch,
  pinned = DEPTH_MODEL_PIN,
  refreshModel = false,
  log = (line) => console.log(line)
}) {
  if (!dir) {
    throw new Error("usage: fetch-depth-assets.mjs <dir> [--refresh-model]");
  }
  if (!ort) {
    throw new Error("onnxruntime-web is not installed (it comes with @huggingface/transformers); run npm ci first");
  }
  fs.mkdirSync(dir, { recursive: true });
  const manifest = readManifest(dir);
  // The revision becomes a path below dir: a manifest naming anything else is
  // ignored (refetched), never followed.
  if (!/^[0-9a-f]{40}$/.test(String(manifest.revision || ""))) {
    delete manifest.revision;
  }
  const result = { copied: [], downloaded: [] };

  const ortDir = path.join(dir, "ort", ort.version);
  for (const file of ORT_FILES) {
    const source = path.join(ort.dist, file);
    const target = path.join(ortDir, file);
    if (sizeOf(target) !== sizeOf(source)) {
      fs.mkdirSync(ortDir, { recursive: true });
      fs.copyFileSync(source, `${target}.part`);
      fs.renameSync(`${target}.part`, target);
      result.copied.push(`ort/${ort.version}/${file}`);
    }
  }

  const haveAll = (revision, files) => DEPTH_MODEL_FILES.every((file) => sizeOf(path.join(depthModelDir(dir, revision), file)) === files?.[file]?.size);
  let { revision, files } = manifest;
  if (refreshModel || !revision || !files || !haveAll(revision, files)) {
    // Keep the manifest's revision unless asked to move; it only needs filling.
    if (refreshModel || !revision || !files) {
      ({ revision, files } = refreshModel || !pinned ? await resolveRevision(fetchImpl) : pinned);
    }
    result.downloaded = await downloadDepthModel({
      root: dir,
      names: DEPTH_MODEL_FILES,
      pin: { revision, files },
      fetchImpl,
      onFile: (name, size) => log(`Downloading ${DEPTH_MODEL_ID}/${name} (${(size / 1e6).toFixed(1)} MB)`)
    });
  }

  writeAtomic(path.join(dir, MANIFEST_NAME), `${JSON.stringify({ model: DEPTH_MODEL_ID, revision, files, ortVersion: ort.version }, null, 2)}\n`);
  log(result.copied.length || result.downloaded.length
    ? `Depth assets in ${dir}: copied ${result.copied.length}, downloaded ${result.downloaded.length}`
    : `Depth assets in ${dir} are complete`);
  return { ...result, revision, ortVersion: ort.version };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  fetchDepthAssets({ dir: args.find((arg) => !arg.startsWith("--")), refreshModel: args.includes("--refresh-model") })
    .catch((err) => {
      console.error(String(err?.message || err));
      process.exit(1);
    });
}
