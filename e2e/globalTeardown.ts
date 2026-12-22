/** Safety net: kill any relay/mock PIDs left in .tmp/pids.json (idempotent). */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const E2E_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

export default function globalTeardown(): void {
  const pidsPath = path.join(E2E_DIR, ".tmp", "pids.json");
  try {
    const pids = JSON.parse(fs.readFileSync(pidsPath, "utf8")) as {
      relay?: number;
      mock?: number;
    };
    for (const pid of [pids.relay, pids.mock]) {
      if (pid === undefined) continue;
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }).unref();
        } else {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        // already dead
      }
    }
  } catch {
    // no pids file — nothing to do
  }
}