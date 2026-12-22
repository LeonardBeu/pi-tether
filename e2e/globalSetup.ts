/**
 * Playwright global setup: start the Rust relay (serving the built Flutter web
 * app) + the mock Pi extension, wait for both to be ready, and register a
 * teardown that kills both process trees on every exit path.
 *
 * Builds are NOT done here — run `pnpm build:relay` / `pnpm build:app` first.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MOCK_HTTP, MOCK_PORT, RELAY_HTTP, RELAY_PORT } from "./ports.ts";

const E2E_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const REPO = path.resolve(E2E_DIR, "..");
const TMP = path.join(E2E_DIR, ".tmp");

function resolveRelay(): string {
  const release = path.join(REPO, "relay", "target", "release", "relay.exe");
  const debug = path.join(REPO, "relay", "target", "debug", "relay.exe");
  if (fs.existsSync(release)) return release;
  if (fs.existsSync(debug)) return debug;
  throw new Error("relay binary not found — run `pnpm build:relay` (or a debug build) first");
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }).unref();
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // already dead — fine
  }
}

async function waitForHttp(url: string, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok || res.status < 500) return;
    } catch {
      // not up yet
    }
    await delay(250);
  }
  throw new Error(`${what} did not become ready at ${url} within ${timeoutMs}ms`);
}

export default async function globalSetup(): Promise<() => void> {
  const webDir = path.join(REPO, "app", "build", "web");
  if (!fs.existsSync(path.join(webDir, "index.html"))) {
    throw new Error("app/build/web missing — run `pnpm build:app` first");
  }
  const relayBin = resolveRelay();

  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    // stale .tmp locked by a dying relay from a previous run — keep going
  }
  fs.mkdirSync(TMP, { recursive: true });
  const dbPath = path.join(TMP, "mesh-e2e.db");
  const pidsPath = path.join(TMP, "pids.json");

  const relayLog = fs.openSync(path.join(TMP, "relay.log"), "w");
  const relay = spawn(relayBin, [], {
    cwd: REPO,
    stdio: ["ignore", relayLog, relayLog],
    env: {
      ...process.env,
      PITETHER_WEB_DIR: webDir,
      PITETHER_RELAY_PORT: String(RELAY_PORT),
      PITETHER_MESH_DB_PATH: dbPath,
      // Swap encrypted web-push for a plain JSON POST to the mock's /push
      // recorder (push specs assert on state.pushes).
      PITETHER_PUSH_ENDPOINT_OVERRIDE: `http://127.0.0.1:${MOCK_PORT}/push`,
    },
  });

  const mockLog = fs.openSync(path.join(TMP, "mock.log"), "w");
  const mock = spawn(process.execPath, ["--import", "tsx", "mock/index.ts"], {
    cwd: E2E_DIR,
    stdio: ["ignore", mockLog, mockLog],
    env: {
      ...process.env,
      E2E_RELAY_PORT: String(RELAY_PORT),
      E2E_MOCK_PORT: String(MOCK_PORT),
    },
  });

  fs.writeFileSync(
    pidsPath,
    JSON.stringify({ relay: relay.pid, mock: mock.pid }, null, 2),
  );

  try {
    await waitForHttp(RELAY_HTTP + "/", "relay");
    await waitForHttp(MOCK_HTTP + "/health", "mock");
  } catch (err) {
    killTree(relay.pid);
    killTree(mock.pid);
    throw err;
  }

  return () => {
    killTree(relay.pid);
    killTree(mock.pid);
    try {
      fs.rmSync(dbPath, { force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // relay still releasing the file — next setup wipes .tmp anyway
    }
  };
}