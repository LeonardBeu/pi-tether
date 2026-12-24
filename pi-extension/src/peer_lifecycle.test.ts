/**
 * Focused tests for the offline-owner push fallback (`_sendNotifyToOfflineOwners`).
 *
 * The helper bridges the gap between `_broadcastToActive` (live channels only)
 * and the relay's drop→push path: notification-worthy frames must reach the
 * relay even when the owner's app is offline, so the relay can notify their
 * browser. peers.json access is mocked; the rest is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./pairing/storage.js", () => ({
  listPeers: vi.fn(),
  addPeer: vi.fn(),
}));

import { listPeers } from "./pairing/storage.js";
import {
  _activePeers,
  _sendNotifyToOfflineOwners,
  initPeerLifecycle,
  type PeerLifecycleDeps,
} from "./peer_lifecycle.js";
import type { ServerMessage } from "./protocol/types.js";

const mockedListPeers = vi.mocked(listPeers);

/** Valid canonical ed25519 keys: 32 raw bytes, standard base64 with padding.
 *  `decodeEd25519PublicKey` checks alphabet/padding/length only — no curve
 *  validation — so deterministic byte patterns are fine. */
const KEY_A = Buffer.alloc(32, 7).toString("base64");
const KEY_B = Buffer.alloc(32, 9).toString("base64");

type FakeRelay = { send: ReturnType<typeof vi.fn> };

function fakeRelay(): FakeRelay {
  return { send: vi.fn() };
}

/** Install deps exposing only what the helper touches (getRelay). */
function installDeps(relay: FakeRelay | null): void {
  initPeerLifecycle({
    getRelay: () => relay,
  } as unknown as PeerLifecycleDeps);
}

/** Flush the helper's internal async chain (peers.json read + send loop). */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function peerRecord(remoteEpk: string): unknown {
  return { name: "Phone", remote_epk: remoteEpk, paired_at: "" };
}

beforeEach(() => {
  _activePeers.clear();
  mockedListPeers.mockReset();
  mockedListPeers.mockResolvedValue([]);
});

afterEach(() => {
  _activePeers.clear();
});

describe("_sendNotifyToOfflineOwners", () => {
  it("sends agent_done to a known offline owner via the relay", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A)] as never);
    const relay = fakeRelay();
    installDeps(relay);

    _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage);
    await flush();

    expect(relay.send).toHaveBeenCalledTimes(1);
    const outer = JSON.parse(relay.send.mock.calls[0][0] as string) as { peer: string; ct: string };
    expect(outer.peer).toBe(KEY_A);
    expect(JSON.parse(Buffer.from(outer.ct, "base64").toString("utf8"))).toEqual({
      type: "agent_done",
      in_reply_to: "t1",
    });
  });

  it("sends extension_ui_request but not other frame types", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A)] as never);
    const relay = fakeRelay();
    installDeps(relay);

    _sendNotifyToOfflineOwners({ type: "tool_result", tool_call_id: "x" } as unknown as ServerMessage);
    _sendNotifyToOfflineOwners({ type: "agent_message", text: "hi" } as unknown as ServerMessage);
    await flush();
    expect(relay.send).not.toHaveBeenCalled();

    _sendNotifyToOfflineOwners({ type: "extension_ui_request", id: "f1", method: "select", title: "Pick" } as unknown as ServerMessage);
    await flush();
    expect(relay.send).toHaveBeenCalledTimes(1);
  });

  it("skips owners with an attached channel", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A), peerRecord(KEY_B)] as never);
    const relay = fakeRelay();
    installDeps(relay);
    _activePeers.set(KEY_A, {} as never); // attached — broadcast covers it

    _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage);
    await flush();

    expect(relay.send).toHaveBeenCalledTimes(1);
    const outer = JSON.parse(relay.send.mock.calls[0][0] as string) as { peer: string };
    expect(outer.peer).toBe(KEY_B);
  });

  it("sends to every offline owner", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A), peerRecord(KEY_B)] as never);
    const relay = fakeRelay();
    installDeps(relay);

    _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage);
    await flush();

    expect(relay.send).toHaveBeenCalledTimes(2);
    const peers = relay.send.mock.calls.map((c) => (JSON.parse(c[0] as string) as { peer: string }).peer);
    expect(peers).toEqual([KEY_A, KEY_B]);
  });

  it("no-ops (without throwing) when the relay is down", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A)] as never);
    installDeps(null);

    expect(() => _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage)).not.toThrow();
    await flush();
  });

  it("swallows a relay send failure mid-loop", async () => {
    mockedListPeers.mockResolvedValue([peerRecord(KEY_A)] as never);
    const relay = fakeRelay();
    relay.send.mockImplementation(() => {
      throw new Error("relay: not connected");
    });
    installDeps(relay);

    expect(() => _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage)).not.toThrow();
    await flush();
    expect(relay.send).toHaveBeenCalledTimes(1); // attempted, threw, swallowed
  });

  it("no-ops when peers.json holds no usable owner record", async () => {
    mockedListPeers.mockResolvedValue([{ name: "Broken", remote_epk: 42 }] as never);
    const relay = fakeRelay();
    installDeps(relay);

    _sendNotifyToOfflineOwners({ type: "agent_done", in_reply_to: "t1" } as ServerMessage);
    await flush();
    expect(relay.send).not.toHaveBeenCalled();
  });
});