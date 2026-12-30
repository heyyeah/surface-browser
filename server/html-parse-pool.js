// Page HTML is parsed in child processes with a deadline and a memory limit.
// A hostile page can make either one large: 200 KB of <img>s in one container takes
// over 3 s (each looks for its card link), which on the main thread would freeze
// every visitor's requests; unclosed formatting tags multiply into many nodes.
//
// Processes, not worker threads: a thread that reaches its resourceLimits aborts
// the whole server about one time in eight.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { minimalChildEnv, parseNonNegativeInteger, parsePositiveInteger } from "./env.js";

const WORKER_PATH = fileURLToPath(new URL("./html-parse-worker.js", import.meta.url));
const POOL_SIZE = parsePositiveInteger(process.env.HTML_PARSE_WORKERS, 2);
const PARSE_DEADLINE_MS = parseNonNegativeInteger(process.env.HTML_PARSE_DEADLINE_MS, 3000);
// Per worker. A 10 MB ordinary page needs 256-384.
const PARSE_MAX_HEAP_MB = parsePositiveInteger(process.env.HTML_PARSE_MAX_HEAP_MB, 512);
// Queued parses beyond this are refused rather than piling up behind slow ones.
const QUEUE_MAX = 32;

export class HtmlParseError extends Error {}

const idle = [];
let workerCount = 0;
const queue = [];
let nextId = 1;

function spawn() {
  const worker = fork(WORKER_PATH, [], {
    env: minimalChildEnv(),
    execArgv: [`--max-old-space-size=${PARSE_MAX_HEAP_MB}`],
    serialization: "advanced",
    // Out of memory prints a page of native stack; the job's error says enough.
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  workerCount += 1;
  const onReady = (reply) => {
    if (reply?.ready) {
      worker.off("message", onReady);
      worker.ready = true;
      worker.job?.startDeadline();
    }
  };
  worker.on("message", onReady);
  worker.on("error", () => retire(worker, "HTML parse failed"));
  worker.on("exit", () => retire(worker, "HTML parse failed"));
  return worker;
}

// An idle worker is not a reason to keep this process alive (tests, shutdown).
function keepAlive(worker, busy) {
  const method = busy ? "ref" : "unref";
  worker[method]();
  worker.channel?.[method]();
}

// The worker's current job fails and the worker is replaced on next demand.
function retire(worker, message) {
  if (worker.retired) {
    return;
  }
  worker.retired = true;
  workerCount -= 1;
  const index = idle.indexOf(worker);
  if (index >= 0) {
    idle.splice(index, 1);
  }
  const job = worker.job;
  worker.job = null;
  if (job) {
    clearTimeout(job.timer);
    job.reject(new HtmlParseError(message));
  }
  worker.kill("SIGKILL");
  pump();
}

function pump() {
  while (queue.length) {
    let worker = idle.pop();
    if (!worker && workerCount < POOL_SIZE) {
      worker = spawn();
    }
    if (!worker) {
      return;
    }
    run(worker, queue.shift());
  }
}

function run(worker, job) {
  worker.job = job;
  keepAlive(worker, true);
  job.startDeadline = () => {
    if (PARSE_DEADLINE_MS && !job.timer) {
      job.timer = setTimeout(() => retire(worker, "Page HTML took too long to parse"), PARSE_DEADLINE_MS);
    }
  };
  if (worker.ready) {
    job.startDeadline();
  }
  const onMessage = (reply) => {
    if (reply.id !== job.id || worker.job !== job) {
      return;
    }
    worker.off("message", onMessage);
    clearTimeout(job.timer);
    worker.job = null;
    keepAlive(worker, false);
    idle.push(worker);
    if (reply.error) {
      job.reject(new HtmlParseError(reply.error));
    } else {
      job.resolve(reply.result);
    }
    pump();
  };
  worker.on("message", onMessage);
  worker.send({ id: job.id, html: job.html, sourceUrl: job.sourceUrl, limit: job.limit });
}

// Resolves { title, items } as parseHtmlForImages does; rejects HtmlParseError
// when the parse overruns, fails, or too many are waiting.
export function parseHtmlForImagesOffThread(html, sourceUrl, limit) {
  if (queue.length >= QUEUE_MAX) {
    return Promise.reject(new HtmlParseError("Too many pages waiting to be parsed"));
  }
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, html, sourceUrl, limit, resolve, reject, timer: null });
    pump();
  });
}
