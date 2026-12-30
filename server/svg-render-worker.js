// One SVG render per process, for rasterizeSvg (images.js), which kills this
// process at the deadline: librsvg cannot be interrupted mid-tile.
import { ImageFormatError, renderSanitizedSvg, sanitizeSvg } from "./images.js";
import { preferAsOomVictim } from "./oom-victim.js";

// A few KB of filters or nested groups can make librsvg allocate gigabytes in
// half a second. It draws on another thread, so this one can watch the total.
// An ordinary SVG peaks near 100 MB, and one can overshoot by about 120.
const MAX_RSS_BYTES = 300 * 1024 * 1024;
const RSS_CHECK_MS = 10;

preferAsOomVictim();

process.once("message", async ({ svg, maxEdgePx }) => {
  const watch = setInterval(() => {
    if (process.memoryUsage.rss() > MAX_RSS_BYTES) {
      clearInterval(watch);
      // SIGKILL: a normal exit would wait for the drawing thread.
      process.send({ formatError: true, message: "SVG needs too much memory to draw" }, () => process.kill(process.pid, "SIGKILL"));
    }
  }, RSS_CHECK_MS);
  try {
    const clean = Buffer.from(sanitizeSvg(Buffer.from(svg).toString("utf8")));
    const png = await renderSanitizedSvg(clean, maxEdgePx);
    process.send({ png });
  } catch (err) {
    process.send({ formatError: err instanceof ImageFormatError, message: err?.message || String(err) });
  }
});
