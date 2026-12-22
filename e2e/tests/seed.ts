/**
 * App-side test helpers: localStorage seeding (the QR-pairing bypass) and
 * mock-control calls. Exact key/encoding formats verified against:
 *  - app/lib/pairing/storage.dart:8,228  (`dev.pitether.peers:<remoteEpk>`,
 *    remoteEpk = base64url WITHOUT padding, see epk_encoding.dart toAppEpk)
 *  - app/lib/data/preferences/preferences.dart:27-29 (prefs.* keys)
 */
import { expect, type Page } from "@playwright/test";
import { MOCK_HTTP, RELAY_HTTP } from "../ports.ts";

export interface ReceivedRecord {
  ts: number;
  peer: string;
  type: string;
  inner: Record<string, unknown>;
}

/** Metadata for an image attached inline on a user_message. */
export interface ImageRecord {
  mime: string;
  dataLen: number;
}

export interface MockState {
  pubkey: string;
  epkUrlSafe: string;
  roomId: string;
  sessionName: string;
  appConnected: boolean;
  /** The app's peer_id (base64 std owner pubkey) once it has connected. */
  appPeer: string | null;
  received: ReceivedRecord[];
  /** Metadata of every image seen inline on a user_message. */
  images: ImageRecord[];
  /** Short echoes of image-bearing user messages (ordering asserts). */
  messages: { role: string; text: string; images: ImageRecord[] }[];
  /** Override-mode web-push payloads the relay POSTed to /push. */
  pushes: Record<string, unknown>[];
  approvals: { tool_call_id: string; decision: string }[];
  uiRequests: Record<string, unknown>[];
  uiResponses: Record<string, unknown>[];
  cancels: { id: string; target_id: string }[];
  modelSets: { provider: string; model_id: string }[];
  pendingTool: unknown;
  armedHistory: boolean;
  strict: boolean;
  streaming: string | null;
  lastUserId: string | null;
}

export async function getMockState(): Promise<MockState> {
  const res = await fetch(MOCK_HTTP + "/state");
  expect(res.ok).toBeTruthy();
  return (await res.json()) as MockState;
}

export async function resetMock(): Promise<void> {
  const res = await fetch(MOCK_HTTP + "/reset", { method: "POST" });
  expect(res.ok).toBeTruthy();
}

export async function runScenario(name: string, args: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(MOCK_HTTP + "/scenario", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, args }),
  });
  expect(res.ok).toBeTruthy();
}

/**
 * Seed the app's localStorage BEFORE first paint so the router boots straight
 * into the chat with the mock as its paired peer (no QR pairing needed).
 * Call before page.goto().
 */
export async function seedApp(page: Page): Promise<void> {
  const s = await getMockState();
  const epk = s.epkUrlSafe;
  await page.addInitScript(
    ([epkArg, roomId, sessionName, relayUrl]) => {
      localStorage.setItem(
        `dev.pitether.peers:${epkArg}`,
        JSON.stringify({
          remote_epk: epkArg,
          session_name: sessionName,
          relay_url: relayUrl,
          paired_at: new Date().toISOString(),
          nickname: null,
          room_id: roomId,
        }),
      );
      // `<epk>:<roomId>` — preferences.selectedRoomId reads the room half,
      // which becomes ConnectionManager's active room (the relay rewrites the
      // mock's room into received frames, so demux requires this match).
      localStorage.setItem("prefs.selected_peer_epk", `${epkArg}:${roomId}`);
      localStorage.setItem("prefs.relay_url", relayUrl);
      localStorage.setItem("prefs.onboarding_completed", "true");
    },
    [epk, s.roomId, s.sessionName, RELAY_HTTP] as const,
  );
}

/** Wait until the mock has seen the app connect. */
export async function waitAppConnected(page: Page): Promise<MockState> {
  await page.goto("/");
  await expect
    .poll(async () => (await getMockState()).appConnected, { timeout: 15_000 })
    .toBeTruthy();
  return getMockState();
}