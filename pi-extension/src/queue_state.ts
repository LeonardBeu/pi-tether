/**
 * Queue + steer subsystem — extracted verbatim from index.ts
 * (branch refactor/extract-images-queue, part 1 of 3).
 *
 * Owns the queued-items list, the pending-steer bookkeeping, the agent
 * message buffer (session_sync's source of truth), and their test hooks.
 * index-internal predicates/helpers (busy check, turn id, broadcast,
 * wakeAgent, echo, stringifyContent) are injected via initQueueState() —
 * this module never imports index.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  ClientMessage,
  QueuedMessageItem,
  ServerMessage,
} from "./protocol/types.js";
import type { PlainPeerChannel } from "./transport/peer_channel.js";

type ClientUserMessage = Extract<ClientMessage, { type: "user_message" }>;

type SendUserMessageOptions =
  NonNullable<Parameters<ExtensionAPI["sendUserMessage"]>[1]>;

type WakeAgentResult = { ok: true } | { ok: false; detail: string };

/** index.ts-owned helpers the queue/steer code calls into. Injected once at wiring. */
export type QueueStateDeps = {
  /** `_currentTurnId !== null || _myRoomMeta?.working` — the shared busy predicate. */
  isBusy: () => boolean;
  getCurrentTurnId: () => string | null;
  setCurrentTurnId: (id: string | null) => void;
  broadcastToActive: (msg: ServerMessage) => void;
  wakeAgent: (
    content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
    label: string,
    steeringBehavior?: SendUserMessageOptions["deliverAs"],
  ) => WakeAgentResult;
  echoUserMessage: (msg: ClientUserMessage, forceSteer?: boolean) => void;
  stringifyContent: (content: unknown) => string;
};

let _deps: QueueStateDeps | null = null;

/** Wire the index.ts-owned dependencies. Call once during extension load. */
export function initQueueState(deps: QueueStateDeps): void {
  _deps = deps;
}

function deps(): QueueStateDeps {
  if (!_deps) throw new Error("queue_state: initQueueState() not called");
  return _deps;
}

// ── State reset helpers (index.ts teardown paths) ────────────────────────────

/** Clear the pending-steer bookkeeping (stop / relay-close / new-session). */
export function resetSteerState(): void {
  _pendingSteers = [];
  resetLastConsumedSteer();
}

/** Clear only the consumed-steer dedup latch (agent_end path). */
export function resetLastConsumedSteer(): void {
  _lastConsumedSteerText = null;
}

/** True when at least one item waits in the queue (teardown broadcast gate). */
export function hasQueuedItems(): boolean {
  return _queuedItems.length > 0;
}

/** Drop the whole session history buffer (`session_new` reset path). */
export function resetMessageBuffer(): void {
  _messageBuffer = [];
}

/** Live buffer reference — index.ts pushes agent messages and answers session_sync. */
export function getMessageBuffer(): BufferMsg[] {
  return _messageBuffer;
}
// Snapshot of agent messages, captured on every agent_end event. Used to
// answer session_sync. Cleared on _goIdle.
export type BufferMsg = {
  role: "user" | "assistant" | "toolResult" | string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: { input?: number; output?: number };
  /** Plan/32: pre-compaction token count, set on the synthetic
   *  `role:"compaction"` marker pushed in `session_compact`. */
  tokensBefore?: number;
};
let _messageBuffer: BufferMsg[] = [];
type PendingSteer = { id: string; text: string };
let _pendingSteers: PendingSteer[] = [];
let _lastConsumedSteerText: string | null = null;

type AndroidQueuedItem = QueuedMessageItem & { editable: true };
let _queuedItems: AndroidQueuedItem[] = [];

function _queuedStateMessage(): ServerMessage {
  const first = _queuedItems[0];
  return {
    type: "queued_message_state",
    ...(first ? { id: first.id, text: first.text } : {}),
    items: _queuedItems.map((item) => ({ ...item })),
  };
}

export function _sendQueuedState(sender: PlainPeerChannel): void {
  sender.send(_queuedStateMessage());
}

function _broadcastQueuedState(): void {
  deps().broadcastToActive(_queuedStateMessage());
}

export function _resetQueuedItems({ broadcast = false }: { broadcast?: boolean } = {}): void {
  _queuedItems = [];
  if (broadcast) _broadcastQueuedState();
}

export function _upsertQueuedItem(item: AndroidQueuedItem): void {
  const index = _queuedItems.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    _queuedItems = [..._queuedItems, item];
  } else {
    _queuedItems = [
      ..._queuedItems.slice(0, index),
      item,
      ..._queuedItems.slice(index + 1),
    ];
  }
  _broadcastQueuedState();
}

export function _clearQueuedItems(targetId?: string): void {
  _queuedItems = targetId
    ? _queuedItems.filter((item) => item.id !== targetId)
    : [];
  _broadcastQueuedState();
}

function _isBusyForQueueDrain(): boolean {
  return deps().isBusy();
}

function _normalizeSteerText(text: string): string {
  return text.trim();
}

export function _trackPendingSteer(id: string, text: string): void {
  const key = _normalizeSteerText(text);
  if (!key) return;
  _pendingSteers.push({ id, text: key });
}

function _consumePendingSteerForStartedUser(text: string): string | null {
  if (_pendingSteers.length === 0) return null;
  const key = _normalizeSteerText(text);
  const index = key ? _pendingSteers.findIndex((item) => item.text === key) : -1;
  const [item] = _pendingSteers.splice(index >= 0 ? index : 0, 1);
  return item?.id ?? null;
}

export function _broadcastConsumedSteerForUserContent(content: unknown): void {
  const text = deps().stringifyContent(content);
  if (_lastConsumedSteerText === text) {
    _lastConsumedSteerText = null;
    return;
  }
  const id = _consumePendingSteerForStartedUser(text);
  if (!id) return;
  _lastConsumedSteerText = text;
  deps().broadcastToActive({ type: "steer_consumed", id });
}

export function _maybeDrainQueuedItem(): void {
  if (_isBusyForQueueDrain()) return;
  const item = _queuedItems.shift();
  if (!item) return;
  _broadcastQueuedState();

  const previousTurnId = deps().getCurrentTurnId();
  deps().setCurrentTurnId(item.id);
  const msg: ClientUserMessage = { type: "user_message", id: item.id, text: item.text };
  const wake = deps().wakeAgent(item.text, `queued app user_message id=${item.id}`, "steer");
  if (!wake.ok) {
    deps().setCurrentTurnId(previousTurnId);
    _queuedItems = [item, ..._queuedItems];
    _broadcastQueuedState();
    deps().broadcastToActive({
      type: "error",
      code: "internal_error",
      in_reply_to: item.id,
      message: `Agent rejected queued message: ${wake.detail}`,
    });
    return;
  }
  deps().echoUserMessage(msg, false);
}

export function _setMessageBufferForTest(msgs: unknown[]): void {
  _messageBuffer = msgs as BufferMsg[];
}

/** Test-only accessor: returns a defensive copy of the buffer. */
export function _getMessageBufferForTest(): unknown[] {
  return [..._messageBuffer];
}

export function _getPendingSteerIdsForTest(text: string): string[] {
  const key = _normalizeSteerText(text);
  return _pendingSteers.filter((item) => item.text === key).map((item) => item.id);
}
