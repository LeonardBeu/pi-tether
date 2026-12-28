/**
 * Peer-lifecycle subsystem — extracted verbatim from index.ts
 * (branch refactor/extract-peer-lifecycle, part 2 of 3).
 *
 * Owns the "what happens when a peer connects/disconnects/changes presence"
 * closure cluster: the connected-peer maps, the pair/reconnect auto-listener,
 * per-owner channel attach/detach, owner-revocation bookkeeping, and the
 * peers.json inspection helpers.
 *
 * index-internal state/helpers (state machine, relay handle, lifecycle
 * generations, turn id, footer, notify, ctx resolution, pairings cache,
 * self-revoke producer, displayName) are injected via initPeerLifecycle() —
 * this module never imports index.ts.
 *
 * Home: top-level src/, NOT src/mesh/ — mesh/ holds relay-protocol modules
 * only (canonical/client/encoding/self_revoke/siblings/verify); this is
 * extension-level wiring, like received_images.ts / queue_state.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { qrSession } from "./pairing/qr.js";
import {
  addPeer,
  listPeers,
  type PeerRecord,
} from "./pairing/storage.js";
import {
  canonicalizeEd25519PublicKey,
  decodeEd25519PublicKey,
  publicKeyFingerprint,
} from "./mesh/encoding.js";
import type { SelfRevoke } from "./mesh/self_revoke.js";
import type { MeshNode } from "./session/mesh_node.js";
import type {
  ClientMessage,
  PairErrorCode,
  ServerMessage,
} from "./protocol/types.js";
import type { RelayClient } from "./transport/relay_client.js";
import { PlainPeerChannel } from "./transport/peer_channel.js";
import { roomIdFor } from "./rooms.js";

/** index.ts-owned state/helpers the peer-lifecycle code calls into.
 *  Injected once at wiring. */
export type PeerLifecycleDeps = {
  /** `_state` — "idle" gates disconnect handling and listener authority. */
  getState: () => "idle" | "started";
  isDisposed: () => boolean;
  getRelay: () => RelayClient | null;
  getRelayLifecycleGeneration: () => number;
  /** `_agentRunActive` — mid-turn-flap guard in `_onPeerDisconnect` (PR #22). */
  isAgentRunActive: () => boolean;
  setCurrentTurnId: (id: string | null) => void;
  refreshFooter: (ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null) => void;
  safeNotify: (message: string, level?: "info" | "warning" | "error") => void;
  liveCtx: () => { ui?: unknown } | null;
  /** The `_noopCtx` sentinel object — `_abortCurrentTurn` identity-compares
   *  against it, so the exact instance must be injected. */
  getNoopCtx: () => NoopCtx;
  routeClientMessageFrom: (
    sender: PlainPeerChannel,
    msg: ClientMessage,
    ctx: Pick<ExtensionContext, "abort">,
  ) => void;
  getMyRoomId: () => string | null;
  getSessionStartedAt: () => number | null;
  displayName: (cwd: string) => string;
  getLastCtx: () => Pick<ExtensionContext, "ui" | "abort" | "cwd"> | null;
  getPi: () => ExtensionAPI | null;
  refreshPairingsCache: () => void;
  getSelfRevoke: () => SelfRevoke | null;
  getSelfRevokeEpoch: () => number;
};

type NoopCtx = { ui: { notify: () => undefined }; abort: () => undefined };

let _deps: PeerLifecycleDeps | null = null;

/** Wire the index.ts-owned dependencies. Call once during extension load. */
export function initPeerLifecycle(deps: PeerLifecycleDeps): void {
  _deps = deps;
}

function deps(): PeerLifecycleDeps {
  if (!_deps) throw new Error("peer_lifecycle: initPeerLifecycle() not called");
  return _deps;
}

// ── Connected-peer state ──────────────────────────────────────────────────────

/**
 * Owners currently connected via the relay. Key = app peer pubkey (Ed25519,
 * base64 standard); value = the dedicated PlainPeerChannel routing messages
 * to/from that owner.
 *
 * Operational notes:
 *   - Adding/removing entries is exclusively in `_attachPeerChannel` and
 *     `_detachPeerChannel` (or index.ts `_goIdle` for the bulk teardown).
 *     Don't mutate directly elsewhere — those helpers keep the footer/log/
 *     state in sync.
 *   - `paired` UX state is `_activePeers.size > 0`. The footer and the
 *     `/pi-tether status` output both derive from this.
 */
export const _activePeers = new Map<string, PlainPeerChannel>();
/**
 * Plan/73: app peer ids that declared `session_sync.thinking: true`.
 * `thinking_chunk` deltas and thinking history events go ONLY to these peers —
 * an old app would persist every unknown frame type as an error bubble, so
 * capability must be learned, not assumed. Grows on each declaring sync; cleared
 * with the peer (detach/idle/relay-close).
 * shortcut: capability learned at first session_sync, upgrade to pair-time
 * handshake if a turn ever runs before activation sync.
 */
export const _thinkingCapablePeers = new Set<string>();
/** Owners that declared `session_sync.agent_notify: true` (live only).
 *  `agent_notify` frames go ONLY to these peers — an old app would persist
 *  every unknown frame as an error bubble, so capability must be learned
 *  (same rule as `_thinkingCapablePeers`). Cleared with the peer on detach. */
export const _agentNotifyPeers = new Set<string>();
/** Last-known `agent_notify` opt-in per owner, surviving detach so the
 *  offline drop→push fallback can gate on it. A toggle made while offline
 *  is not knowable until the next `session_sync`; last-known is the best
 *  available signal. Cleared on idle teardown. */
const _agentNotifyLastKnown = new Map<string, boolean>();

export function updateAgentNotifyCapability(appPeerId: string, enabled: boolean): void {
  _agentNotifyLastKnown.set(appPeerId, enabled);
  if (enabled) _agentNotifyPeers.add(appPeerId);
  else _agentNotifyPeers.delete(appPeerId);
}

/** Last-known `agent_notify` opt-in (unknown = false). Used to gate the
 *  offline drop→push fallback for `agent_notify` frames. */
export function isAgentNotifyOptInLastKnown(appPeerId: string): boolean {
  return _agentNotifyLastKnown.get(appPeerId) === true;
}

/** Live-only clear (relay close / detach): no peer is attached, so no live
 *  opt-in can be trusted — but last-known opt-in MUST survive, or the
 *  offline drop→push fallback rejects every owner after a relay restart
 *  until they reconnect and sync again. */
export function clearAgentNotifyLive(): void {
  _agentNotifyPeers.clear();
}

/** Full clear (idle teardown): no peers, no last-known state. */
export function clearAgentNotifyCapabilities(): void {
  _agentNotifyPeers.clear();
  _agentNotifyLastKnown.clear();
}
let _peerShort = "";  // shortid of the most recently attached peer (UX hint only)

export function _getPeerShort(): string {
  return _peerShort;
}

export function _setPeerShort(value: string): void {
  _peerShort = value;
}

// Local-mesh presence (broker peer count) — refreshed from the MeshNode
// broker; index.ts reads it for the footer/status and zeroes it on mesh
// teardown.
let _sessionPeerCount = 0;

export function _getSessionPeerCount(): number {
  return _sessionPeerCount;
}

export function _setSessionPeerCount(count: number): void {
  _sessionPeerCount = count;
}

/** Re-queries the broker for the authoritative peer list. The broker's map is
 *  the source of truth — incremental +1/-1 counters drift after failover, lost
 *  `peer_left` broadcasts (e.g., leader leaves), or any dropped event. Called
 *  on every `peer_joined`/`peer_left` and once on join. Fire-and-forget. */
export function _refreshSessionPeerCount(
  peer: MeshNode,
  ctx?: Pick<ExtensionContext, "ui"> | null,
): void {
  void peer.request("broker", { type: "list_peers" }, 2000)
    .then((reply) => {
      const peers = (reply.body as { peers?: string[] } | null)?.peers;
      if (Array.isArray(peers)) {
        _sessionPeerCount = peers.length;
        deps().refreshFooter(ctx);
      }
    })
    .catch(() => { /* older broker without list_peers — keep prior count */ });
}

// ── Multi-channel helpers ─────────────────────────────────────────────────────

/**
 * Sends `msg` to every currently-attached owner channel. The default
 * dispatch for application-level events that are part of "the agent
 * session is doing X" (agent_chunk, tool_request, tool_result, agent_done,
 * user_input mirror, room_meta_update, etc.) — all paired devices see the
 * same stream.
 *
 * Per-request responses (e.g. `session_history` answering a specific
 * `session_sync` query, or `pair_ok` answering `pair_request`) must NOT
 * use this — they go to the sender channel directly.
 */
export function _broadcastToActive(
  msg: ServerMessage,
  only?: (appPeerId: string) => boolean,
): number {
  let sent = 0;
  for (const [appPeerId, ch] of _activePeers) {
    // Plan/73: `only` gates a broadcast to a capability subset (e.g.
    // `_thinkingCapablePeers`) without duplicating the send loop.
    if (only && !only(appPeerId)) continue;
    try { ch.send(msg); sent++; } catch { /* best-effort per channel */ }
  }
  return sent;
}

/** Returns true when at least one owner is attached. Derived `paired` UX. */
export function _anyPeerActive(): boolean {
  return _activePeers.size > 0;
}

// ── Offline-owner push fallback ──────────────────────────────────────────────

/**
 * Frame types the relay's offline drop→push path notifies on (see
 * relay/src/push/mod.rs `should_notify`). Sending anything else to an
 * offline owner is pure waste — the relay drops it silently and logs a
 * warning. Keep this set in sync with that policy.
 */
const _OFFLINE_PUSH_NOTIFIABLE_TYPES: ReadonlySet<string> = new Set([
  "agent_done",
  "extension_ui_request",
  "agent_notify",
]);

/**
 * Offline-owner fallback for notification-worthy frames.
 *
 * `_broadcastToActive` only reaches owners with a live channel — when the
 * app is offline (the exact case where the relay's Web Push matters, e.g.
 * after a relay restart cleared `_activePeers`), the frame would never
 * leave this process. This sends the frame directly to every *known* owner
 * (peers.json) without an attached channel: the relay cannot route it,
 * drops it, and its drop→push path delivers a notification to the owner's
 * browser. Owners that ARE attached are skipped — the normal broadcast
 * covers them.
 *
 * Fire-and-forget best-effort: relay down, peers.json unreadable, or a
 * throw mid-send are all swallowed. A lost notification is recoverable; an
 * exception escaping an SDK event callback kills the pi process — same
 * policy as PlainPeerChannel.send.
 */
export function _sendNotifyToOfflineOwners(
  msg: ServerMessage,
  /** Per-offline-owner gate (e.g. last-known `agent_notify` opt-in).
   *  Owners failing it are skipped; absent = no extra gate. */
  offlineAllowed?: (appPeerId: string) => boolean,
): void {
  const type = (msg as { type?: unknown }).type;
  if (typeof type !== "string" || !_OFFLINE_PUSH_NOTIFIABLE_TYPES.has(type)) return;
  if (!deps().getRelay()) return; // relay down — nothing can route or push
  void (async () => {
    try {
      const offline: string[] = [];
      for (const record of await listPeers()) {
        const inspected = _inspectPeerRecord(record);
        if (!inspected?.runtimeKey) continue;
        if (_activePeers.has(inspected.runtimeKey)) continue; // attached — broadcast covers it
        if (offlineAllowed && !offlineAllowed(inspected.runtimeKey)) continue;
        offline.push(inspected.runtimeKey);
      }
      if (offline.length === 0) return;
      const ct = Buffer.from(JSON.stringify(msg)).toString("base64");
      for (const peer of offline) {
        try {
          // Re-read the relay handle: a reconnect may have replaced the
          // connection while peers.json was being read.
          deps().getRelay()?.send(JSON.stringify({ peer, ct }));
        } catch { /* relay went down mid-send — drop this frame */ }
      }
    } catch { /* peers.json unreadable — skip this notification */ }
  })();
}

/**
 * Adds an owner's channel to `_activePeers`. Also updates the UX hint
 * `_peerShort` (last-attached shortid) so the footer + status can pick
 * a representative device when only one is connected.
 */
function _attachPeerChannel(appPeerId: string, channel: PlainPeerChannel): void {
  _activePeers.set(appPeerId, channel);
  _peerShort = appPeerId.slice(0, 8);
}

/** Detaches a single owner's channel + removes it from the map. Used by
 *  `_onPeerDisconnect`, index.ts `_cmdRevoke`, and the SelfRevoke callback. */
export function _detachPeerChannel(appPeerId: string): void {
  const ch = _activePeers.get(appPeerId);
  if (!ch) return;
  try { ch.detach(); } catch { /* best-effort */ }
  _activePeers.delete(appPeerId);
  _thinkingCapablePeers.delete(appPeerId);  // Plan/73: capability dies with the peer
  _agentNotifyPeers.delete(appPeerId);  // live opt-in dies with the peer; last-known is kept for offline gating
  if (_peerShort === appPeerId.slice(0, 8)) {
    // Pick a different remaining peer for the UX hint, or clear when none.
    const next = _activePeers.keys().next().value;
    _peerShort = next ? next.slice(0, 8) : "";
  }
}

// ── Peer lookup helpers ───────────────────────────────────────────────────────

export interface InspectedPeerRecord {
  readonly record: PeerRecord;
  readonly rawHandle: string;
  readonly runtimeKey: string | null;
}

function _rawOwnerFingerprint(rawValue: unknown): string {
  let fingerprintInput: string;
  if (typeof rawValue === "string") {
    fingerprintInput = rawValue;
  } else {
    try {
      const serialized = JSON.stringify(rawValue);
      const type = rawValue === null ? "null" : typeof rawValue;
      fingerprintInput = `${type}:${serialized ?? ""}`;
    } catch {
      fingerprintInput = `${typeof rawValue}:unserializable`;
    }
  }
  return createHash("sha256")
    .update(fingerprintInput, "utf8")
    .digest("hex")
    .slice(0, 8);
}

function _runtimeOwnerFingerprint(runtimeKey: string): string {
  try {
    return publicKeyFingerprint(
      decodeEd25519PublicKey(runtimeKey, "Owner runtime key"),
    );
  } catch {
    // Relay authentication guarantees canonical keys in production. This
    // fallback keeps diagnostics metadata-only at defensive/test boundaries.
    return _rawOwnerFingerprint(runtimeKey);
  }
}

export function _inspectPeerRecord(record: unknown): InspectedPeerRecord | null {
  if (!record || typeof record !== "object") {
    const fingerprint = _rawOwnerFingerprint(record);
    console.warn(`[pi-tether] event=invalid_owner_record owner_fp=${fingerprint}`);
    return null;
  }

  const candidate = record as Partial<Record<keyof PeerRecord, unknown>>;
  const rawHandle = candidate.remote_epk;
  if (typeof rawHandle !== "string") {
    const fingerprint = _rawOwnerFingerprint(rawHandle);
    console.warn(`[pi-tether] event=invalid_owner_record owner_fp=${fingerprint}`);
    return null;
  }

  const safeRecord: PeerRecord = {
    name: typeof candidate.name === "string" ? candidate.name : "Unknown Owner",
    remote_epk: rawHandle,
    paired_at: typeof candidate.paired_at === "string" ? candidate.paired_at : "",
  };
  try {
    const runtimeKey = canonicalizeEd25519PublicKey(
      rawHandle,
      "stored Owner public key",
    );
    return { record: safeRecord, rawHandle, runtimeKey };
  } catch {
    const fingerprint = _rawOwnerFingerprint(rawHandle);
    console.warn(`[pi-tether] event=invalid_owner_record owner_fp=${fingerprint}`);
    return { record: safeRecord, rawHandle, runtimeKey: null };
  }
}

function _reportRevocationByFingerprint(canonicalOwnerPubkey: string): void {
  const fingerprint = _runtimeOwnerFingerprint(canonicalOwnerPubkey);
  deps().getPi()?.sendMessage({
    customType: "pi-tether:mesh-revoked",
    content:
      `🔒 Revoked by Owner ${fingerprint}…\n\n` +
      `The mobile app for this Owner removed this PC from the mesh. ` +
      `Re-pair via /pi-tether pair if this was unexpected.`,
    display: true,
  });
}

/** Detaches + reports an owner channel that the broker says is gone.
 *  Called from index.ts's SelfRevoke reconciliation callback. */
export function _revokeActiveOwnerRuntime(canonicalOwnerPubkey: string): void {
  if (!_activePeers.has(canonicalOwnerPubkey)) return;
  deps().refreshPairingsCache();
  _detachPeerChannel(canonicalOwnerPubkey);
  deps().refreshFooter();
  _reportRevocationByFingerprint(canonicalOwnerPubkey);
}

async function _findKnownPeer(appPeerIdStd: string): Promise<PeerRecord | null> {
  let runtimeKey: string;
  try {
    runtimeKey = canonicalizeEd25519PublicKey(appPeerIdStd, "Relay Owner key");
  } catch {
    return null;
  }
  for (const record of await listPeers()) {
    const inspected = _inspectPeerRecord(record);
    if (inspected?.runtimeKey === runtimeKey) return inspected.record;
  }
  return null;
}

// ── Per-owner disconnect ──────────────────────────────────────────────────────

/**
 * Per-owner disconnect callback. Fires when one specific owner's channel
 * detaches (e.g. relay told us the peer is gone). Other owners' channels
 * keep running — relay stays "started".
 *
 * Exported so tests can trigger the disconnect path for a specific peer.
 *
 * Backward-compat: a no-arg call (legacy tests / pre-W2D callers) falls
 * back to detaching the most recently attached peer, mirroring the old
 * singleton semantics.
 */
export function _onPeerDisconnect(appPeerId?: string): void {
  if (deps().getState() === "idle") return;
  const target = appPeerId ?? [..._activePeers.keys()].pop();
  if (!target) return;
  if (!_activePeers.has(target)) return;

  _detachPeerChannel(target);
  if (_anyPeerActive()) {
    // Other owners still attached — keep _currentTurnId so they continue
    // seeing the in-flight agent stream.
    deps().refreshFooter();
    return;
  }

  // No owner left. Keep the turn id while the agent run is still active —
  // a mid-turn flap (last owner offline → reconnect) must not suppress the
  // rest of the turn's live stream (message_update/agent_end gate on
  // _currentTurnId). Chunks produced during the offline gap are
  // intentionally NOT replayed live — the history resync on chat-activate
  // covers them. When no run is active, clear so the next pair_request
  // starts cleanly (agent_end nulls it at turn end; seeding at prompt time
  // covers a stale id from a run that ended while detached).
  if (!deps().isAgentRunActive()) deps().setCurrentTurnId(null);
  deps().refreshFooter();
  deps().safeNotify("[pi-tether] All app peers disconnected, listening for reconnect", "info");
  // Auto-listener stays up — same listener catches the reconnect on any peer.
}

// ── Owner attach ──────────────────────────────────────────────────────────────

/**
 * Attaches a new owner channel to the multi-owner set. Replaces the
 * pre-W2D singleton `_promoteToPaired` which set `_state = "paired"` and
 * a single `_peerChannel`. The relay state remains `started`; pairing
 * status is derived from `_activePeers.size`.
 *
 * Idempotent for the same `appPeerId` (re-attaching tears down the prior
 * channel and installs a fresh one — covers reconnect from the same
 * device without leaking listeners).
 */
function _attachOwner(
  relay: RelayClient,
  appPeerId: string,
  peerName: string,
  firstInner?: ClientMessage,
): PlainPeerChannel {
  const peerShort = appPeerId.slice(0, 8);

  // Drop any stale channel for this owner before re-attaching.
  if (_activePeers.has(appPeerId)) _detachPeerChannel(appPeerId);

  // Prefer always-fresh session_start ctx for async relay routing — `_lastCtx`
  // is a captured command ctx that goes stale after session replacement (#55).
  const channel = new PlainPeerChannel(
    relay,
    appPeerId,
    deps().getMyRoomId() ?? undefined,
    (msg) => deps().routeClientMessageFrom(channel, msg, (deps().liveCtx() as NoopCtx) ?? deps().getNoopCtx()),
    () => _onPeerDisconnect(appPeerId),
  );

  _attachPeerChannel(appPeerId, channel);
  deps().refreshFooter();

  deps().safeNotify(
    `[pi-tether] Owner attached: peer=${peerShort}, name=${peerName} ` +
    `(${_activePeers.size} active)`,
    "info",
  );

  if (firstInner) {
    // The PlainPeerChannel listener fired on the same line that triggered
    // attachment in some flows; we route explicitly here too to ensure the
    // inner reaches the handler exactly once.
    void firstInner;
  }
  return channel;
}

// ── Auto-listener ─────────────────────────────────────────────────────────────
//
// Installed while in 'started' state. Decodes the outer envelope as
// base64(JSON) and dispatches per sender peer_id:
//   • Sender already in `_activePeers` → ignored here (the per-owner
//     PlainPeerChannel listens on the same relay event and handles its own
//     traffic via its `remotePeerId` filter)
//   • `pair_request` from a new peer → validate token, persist peer, send
//     pair_ok/pair_error, attach a new channel
//   • Non-pair message from a known peer (peers.json) without an active
//     channel yet → attach + route the inner (reconnect path)
//   • Anything else (unknown peer + non-pair) → emit `error: unknown_peer`

export function _installAutoListener(relay: RelayClient): () => void {
  const listenerGeneration = deps().getRelayLifecycleGeneration();
  const hasListenerAuthority = (): boolean =>
    !deps().isDisposed() &&
    deps().getState() === "started" &&
    deps().getRelay() === relay &&
    deps().getRelayLifecycleGeneration() === listenerGeneration;
  const onMsg = async (line: string) => {
    let outer: { peer?: string; ct?: string };
    try { outer = JSON.parse(line) as { peer?: string; ct?: string }; }
    catch { return; }

    if (!outer.peer || !outer.ct) return;

    if (!hasListenerAuthority()) return;
    // Already-attached owners: their PlainPeerChannel handles routing.
    if (_activePeers.has(outer.peer)) return;

    // Decode inner envelope (base64 JSON)
    let inner: ClientMessage;
    try {
      const plaintext = Buffer.from(outer.ct, "base64").toString("utf8");
      const parsed = JSON.parse(plaintext) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof (parsed as Record<string, unknown>).type !== "string"
      ) return;
      inner = parsed as ClientMessage;
    } catch { return; }

    const appPeerId = outer.peer;

    if (inner.type === "pair_request") {
      await _handlePairRequest(relay, appPeerId, inner, hasListenerAuthority);
      return;
    }

    // Reconnect path: known peer (peers.json) without an active channel
    // sends a non-pair message → attach + route through the new channel.
    // See the pairing flow in `pair_request_flow.dart`.
    const known = await _findKnownPeer(appPeerId);
    if (!hasListenerAuthority()) return;
    if (known) {
      const channel = _attachOwner(relay, appPeerId, known.name);
      // The PlainPeerChannel listener for this owner won't have seen the
      // line that triggered the attach (we already consumed it); route
      // it explicitly via the new channel so the sender gets a reply.
      // Use _liveCtx (session_start-fresh) — not bare _lastCtx (#55).
      deps().routeClientMessageFrom(channel, inner, (deps().liveCtx() as NoopCtx) ?? deps().getNoopCtx());
      return;
    }

    // Unknown peer with non-pair_request inner — signal so the app can react
    // (peer was revoked / never paired). pair_request from unknown peer was
    // already handled above as a legitimate path. We never log inner contents,
    // only inner.type.
    const errReply: ServerMessage = {
      type: "error",
      code: "unknown_peer",
      message: "Peer not paired — re-scan QR",
    };
    const errCt = Buffer.from(JSON.stringify(errReply)).toString("base64");
    relay.send(JSON.stringify({ peer: appPeerId, ct: errCt }));
  };

  relay.on("message", onMsg);
  return () => relay.off("message", onMsg);
}

/**
 * Plan/27 Wave A: lazily resolve the pi-extension package version from
 * disk so the `pair_ok.harness.version` field reflects what's actually
 * shipped. The lookup is best-effort — a parse failure (or running this
 * file out-of-tree) falls back to "0.0.0" which is still semver-valid
 * and the app tolerates it. Cached at module load.
 */
function _readExtensionVersion(): string {
  try {
    const here = fileURLToPath(import.meta.url);
    // dist/peer_lifecycle.js → ../../package.json. src/peer_lifecycle.ts under
    // tsx → also resolves to the package root (same depth as index.ts).
    const pkgPath = join(here, "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const _HARNESS = {
  name: "Pi coding agent",
  version: _readExtensionVersion(),
} as const;
const _HOSTNAME = hostname();

async function _handlePairRequest(
  relay: RelayClient,
  appPeerId: string,
  inner: Extract<ClientMessage, { type: "pair_request" }>,
  hasListenerAuthority: () => boolean,
): Promise<void> {
  const sendInner = (msg: ServerMessage) => {
    const ct = Buffer.from(JSON.stringify(msg)).toString("base64");
    relay.send(JSON.stringify({ peer: appPeerId, ct }));
  };

  const sendError = (code: PairErrorCode, message: string) => {
    sendInner({ type: "pair_error", in_reply_to: inner.id, code, message });
  };

  const status = qrSession.consumeToken(inner.token);
  if (status !== "ok") {
    let code: PairErrorCode;
    if (status === "expired") code = "token_expired";
    else if (status === "consumed") code = "token_consumed";
    else code = "token_unknown";
    let msg: string;
    if (code === "token_expired") {
      msg = "Ephemeral token expired. Generate a new QR with /pi-tether pair.";
    } else if (code === "token_consumed") {
      msg = "Token already consumed by another pair_request.";
    } else {
      msg = "Token was not issued by this Pi.";
    }
    sendError(code, msg);
    return;
  }

  // A delayed signed revoke must lose authority before the same-process
  // re-pair enters storage; the replacement owns a fresh token snapshot.
  const producer = deps().getSelfRevoke();
  const producerEpoch = deps().getSelfRevokeEpoch();
  producer?.invalidateStorageAuthority();
  const pairedAt = new Date().toISOString();
  try {
    await addPeer({
      name: inner.device_name,
      remote_epk: appPeerId,
      paired_at: pairedAt,
    });
    if (!hasListenerAuthority()) return;
    deps().refreshPairingsCache();
    if (producer && deps().getSelfRevoke() === producer && deps().getSelfRevokeEpoch() === producerEpoch) {
      void producer.requestFreshCheck().catch(() => {
        // The regular cadence retries; pairing itself already succeeded.
      });
    }
  } catch (err) {
    if (!hasListenerAuthority()) return;
    sendError("internal_error", `Failed to persist peer: ${String(err)}`);
    return;
  }

  const lastCtx = deps().getLastCtx();
  const cwd = lastCtx && "cwd" in lastCtx
    ? (lastCtx as ExtensionCommandContext).cwd
    : process.cwd();
  // Prefer the user-configured agent_name (with broker suffix when on the
  // mesh) over the legacy parent/folder path — matches what the user sees
  // in the terminal title and in /pi-tether status.
  const sessionName = deps().displayName(cwd);

  _attachOwner(relay, appPeerId, inner.device_name);

  sendInner({
    type: "pair_ok",
    in_reply_to: inner.id,
    session_name: sessionName,
    session_started_at: deps().getSessionStartedAt() ?? Date.now(),
    // App uses this to address subsequent inner messages to the right room
    // when this Pi runs alongside others with the same epk. Defensive fallback
    // to roomIdFor(cwd, name) covers the edge case where pair_request lands
    // before _cmdStart could set _myRoomId (shouldn't happen in practice) —
    // and stays plan/41-consistent (same (cwd, name) derivation as the announce).
    room_id: deps().getMyRoomId() ?? roomIdFor(cwd, sessionName),
    // Plan/27 Wave A — surface the host coding-agent identity + machine
    // hostname so the app can render a meaningful device row (and tell
    // two PCs apart even when nicknames collide).
    harness: _HARNESS,
    hostname: _HOSTNAME,
  });

  // Notify local RPC clients (e.g. Cockpit) that pairing completed, so they can
  // close the QR screen and show the new device. Pure data event (display:false)
  // — still emitted to the RPC stdout via the session stream.
  deps().getPi()?.sendMessage({
    customType: "pi-tether:paired",
    content: `Paired with ${inner.device_name}`,
    details: { name: inner.device_name, peerId: appPeerId, pairedAt },
    display: false,
  });
}
