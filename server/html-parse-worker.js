// Runs parseHtmlForImages for html-parse-pool.js, which kills this process when a
// parse overruns: a stuck synchronous parse cannot be stopped from inside.
import { parseHtmlForImages } from "./html-images.js";
import { preferAsOomVictim } from "./oom-victim.js";

preferAsOomVictim();

// Imports are done: the pool starts a parse's deadline from here, so a cold
// worker's module load is not charged to the page.
process.send({ ready: true });

process.on("message", ({ id, html, sourceUrl, limit }) => {
  try {
    process.send({ id, result: parseHtmlForImages(html, sourceUrl, limit) });
  } catch (err) {
    process.send({ id, error: err?.message || String(err) });
  }
});
