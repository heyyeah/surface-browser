import fs from "node:fs";

// For child processes that handle untrusted input: if the service runs out of
// memory, the kernel should take this process, not the API. Linux only.
export function preferAsOomVictim() {
  try {
    fs.writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {
    // Not Linux.
  }
}
