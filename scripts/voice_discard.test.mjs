// Closing the VR panel mid-dictation discards the transcript.
//
// On server STT, stop() finishes the recording and still POSTs it to /api/stt.
// When the panel closed in between (left X, a bookmark, the end of the VR
// session), the transcript used to arrive anyway and auto-confirm ~3 s later
// into a load nobody asked for: in GenAI mode, a paid batch.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Just enough Web Audio for startServerStt to record one buffer.
let processor = null;
class FakeAudioContext {
  sampleRate = 16000;
  destination = {};
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    processor = { connect() {}, disconnect() {}, onaudioprocess: null };
    return processor;
  }
  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }
  close() {
    return Promise.resolve();
  }
}
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    language: "en-US",
    languages: ["en-US"],
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) }
  }
});
globalThis.window = { AudioContext: FakeAudioContext, location: { search: "" } };

const { guardVoiceCallbacks, startServerStt } = await import("../src/voice.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Records, stops (which starts transcription), runs `between`, then lets /api/stt
// answer. Returns the callbacks that reached the panel.
async function dictate(between) {
  let answer;
  globalThis.fetch = () => new Promise((resolve) => {
    answer = resolve;
  });
  let current = true;
  const seen = [];
  const handle = startServerStt(guardVoiceCallbacks({
    onFinal: (text) => seen.push(`final:${text}`),
    onError: (message) => seen.push(`error:${message}`),
    onEnd: () => seen.push("end")
  }, () => current));
  await settle();
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } });
  handle.stop();
  await settle();
  assert.ok(answer, "stop() posted the recording to /api/stt");
  between(() => {
    current = false;
  });
  answer({ ok: true, status: 200, json: async () => ({ text: "otters" }) });
  await settle();
  return seen;
}

test("a transcript still reaches an open panel", async () => {
  assert.deepEqual(await dictate(() => {}), ["final:otters", "end"]);
});

test("a transcript that lands after the panel closed is dropped", async () => {
  assert.deepEqual(await dictate((closePanel) => closePanel()), []);
});

test("hidePanel discards the session before stopping it, and both voice paths are guarded", () => {
  const vrpanel = read("src/vrpanel.js");
  const hide = vrpanel.slice(vrpanel.indexOf("function hidePanel"));
  const body = hide.slice(0, hide.indexOf("\nfunction "));
  assert.ok(body.indexOf("voiceTurn += 1") >= 0, "hidePanel bumps the voice turn");
  assert.ok(body.indexOf("voiceTurn += 1") < body.indexOf("stopVoiceSession()"), "before stop() can call back");
  assert.match(vrpanel, /startVoiceDictation\(guardVoiceCallbacks\(/);
  assert.match(vrpanel, /startServerStt\(guardVoiceCallbacks\(/);
  assert.equal((vrpanel.match(/\}, \(\) => turn === voiceTurn\)\);/g) || []).length, 2);
});
