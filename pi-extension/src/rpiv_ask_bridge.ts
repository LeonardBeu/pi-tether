// Bridges @juicesharp/rpiv-ask-user-question questionnaire flows to the
// relay's extension_ui_request/response frames — the rpiv counterpart of the
// Plan/57 pi-ask bridge (extension_ui_bridge.ts). Same wire shape on purpose:
// the app renders rpiv questionnaires exactly like pi-ask flows.
//
// rpiv's event contract (events.ts of the package; channels are immutable per
// its stability policy):
//   OUT rpiv:ask-user:prompt         {questions, toolCallId} — questionnaire open
//   OUT rpiv:ask-user:blocked        {active, toolCallId}   — false ends the wait
//   OUT rpiv:ask-user:answer-result  {ok, code?, reason?, requestId?, toolCallId?}
//   IN  rpiv:ask-user:answer         {toolCallId, requestId?, answers?, cancel?}
//
// Question ids are synthesized as `q0..qN` (rpiv carries none) and mapped back
// to rpiv's questionIndex/optionIndexes on the answer path. rpiv answers are
// strict all-or-nothing: a partial or out-of-range answer is refused whole and
// the verdict arrives on answer-result, surfaced here as a warning notify so
// the app keeps its modal open with a retry hint (same pattern as pi-ask).
//
// Inert when the rpiv package is absent (no events fire, nothing breaks).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FLOW_TTL_MS } from "./extension_ui_bridge.js";
import type {
  AskAnswerWire,
  AskEnrichmentWire,
  AskOptionWire,
  AskQuestionWire,
  ExtensionUiResponseWire,
  ServerMessage,
} from "./protocol/types.js";

const RPIV_PROMPT_EVENT = "rpiv:ask-user:prompt";
const RPIV_BLOCKED_EVENT = "rpiv:ask-user:blocked";
const RPIV_ANSWER_EVENT = "rpiv:ask-user:answer";
const RPIV_ANSWER_RESULT_EVENT = "rpiv:ask-user:answer-result";

/** Minimal view of `pi.events` this bridge needs. */
type EventBus = ExtensionAPI["events"];

/** One rpiv questionnaire we've surfaced to the app and are awaiting an answer for. */
interface RpivFlow {
  toolCallId: string;
  questions: AskQuestionWire[];
}

/** One rpiv answer entry — mirrors the package's AskUserAnswerEntry. */
interface RpivAnswerEntry {
  questionIndex: number;
  optionIndexes?: number[];
  text?: string;
  notes?: string;
}

export interface RpivAskBridge {
  /** Route an inbound `extension_ui_response` from a peer to rpiv. True when consumed. */
  respond(msg: ExtensionUiResponseWire): boolean;
  /** Pending questionnaires for `session_sync` replay (same hole as Plan/57). */
  pendingRequests(): ServerMessage[];
  /** Restart every pending flow's TTL clock — mirrors ExtensionUiBridge. */
  rearmPendingTtl(): void;
  /** Drop all subscriptions + state (best-effort teardown). */
  dispose(): void;
}

/**
 * Wire rpiv's event contract to the relay's extension_ui_request/response
 * frames. Returns `null` only if the SDK exposes no usable `events` bus
 * (defensive — modern Pi always has one); callers stay null-safe.
 */
export function createRpivAskBridge(
  pi: ExtensionAPI,
  broadcast: (msg: ServerMessage) => void,
): RpivAskBridge | null {
  const eventsRaw = (pi as { events?: EventBus }).events;
  if (
    !eventsRaw ||
    typeof eventsRaw.on !== "function" ||
    typeof eventsRaw.emit !== "function"
  ) {
    return null;
  }
  // Assign to a freshly-typed const so the narrowed (non-undefined) type is
  // preserved inside nested closures below (TS re-widens the raw capture).
  const events: EventBus = eventsRaw;

  // toolCallId → flow. rpiv's contract says toolCallId is always set on the
  // prompt; a flow without one could never be answered from the app, so it is
  // skipped at parse time.
  const activeFlows = new Map<string, RpivFlow>();
  // Per-flow TTL timers (FLOW_TTL_MS). rpiv disposes questionnaires on
  // session_shutdown WITHOUT emitting `blocked: false`, so without this the
  // `activeFlows` map would leak one entry per abandoned flow. Bounded,
  // defensive — mirrors the pi-ask bridge.
  const flowTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let answerCounter = 0;

  function clearFlowTtl(toolCallId: string): void {
    const t = flowTimers.get(toolCallId);
    if (t !== undefined) {
      clearTimeout(t);
      flowTimers.delete(toolCallId);
    }
  }
  function armFlowTtl(toolCallId: string): void {
    clearFlowTtl(toolCallId);
    flowTimers.set(
      toolCallId,
      setTimeout(() => {
        if (!activeFlows.delete(toolCallId)) return; // already resolved
        flowTimers.delete(toolCallId);
        // Tell the app the bridge forgot this flow instead of stranding its
        // modal silently: a matching WARNING notify keeps the modal open with
        // a retry hint (same pattern as the pi-ask bridge).
        broadcast({
          type: "extension_ui_request",
          id: toolCallId,
          method: "notify",
          message:
            "Clarification expired on the bridge — retry or answer on desktop.",
          notify_type: "warning",
        });
      }, FLOW_TTL_MS),
    );
  }

  const unsubPrompt = events.on(RPIV_PROMPT_EVENT, (raw: unknown) => {
    const event = parseRpivPromptEvent(raw);
    if (!event) return;
    const flow: RpivFlow = {
      toolCallId: event.toolCallId,
      questions: event.questions,
    };
    activeFlows.set(flow.toolCallId, flow);
    armFlowTtl(flow.toolCallId);
    broadcast(requestForRpivFlow(flow));
  });

  const unsubBlocked = events.on(RPIV_BLOCKED_EVENT, (raw: unknown) => {
    // Only the wait ENDING matters (active: false): answered on desktop,
    // cancelled, or errored. `active: true` is redundant with the prompt.
    if (!isRecord(raw) || raw.active !== false) return;
    if (typeof raw.toolCallId !== "string" || !raw.toolCallId) return;
    const toolCallId = raw.toolCallId;
    clearFlowTtl(toolCallId);
    if (!activeFlows.delete(toolCallId)) return;
    // Same id as the originating request: the app treats a `notify` whose id
    // matches an open interactive request as "that flow resolved — dismiss it".
    broadcast({
      type: "extension_ui_request",
      id: toolCallId,
      method: "notify",
      message: "Clarification resolved.",
    });
  });

  // answer-result is per-answer feedback. rpiv emits ok:true on acceptance and
  // a reject code on refusal; only failures need surfacing (success is covered
  // by the `blocked: false` dismiss). The notify reuses the toolCallId as its
  // id so the app correlates it to its open modal; notify_type "warning" keeps
  // the modal open with a retry hint.
  const unsubResult = events.on(RPIV_ANSWER_RESULT_EVENT, (raw: unknown) => {
    if (!isRecord(raw) || raw.ok === true) return;
    const message =
      typeof raw.reason === "string" && raw.reason
        ? raw.reason
        : rejectText(raw.code);
    const toolCallId =
      typeof raw.toolCallId === "string" && raw.toolCallId
        ? raw.toolCallId
        : activeFlows.size === 1
          // Defensive: rpiv echoes toolCallId when the request carried one. If
          // it's ever absent, an unambiguous single active flow is a safe
          // attribution; with zero or several, drop it instead of broadcasting
          // a random id no client can act on.
          ? activeFlows.keys().next().value
          : undefined;
    if (!toolCallId) return;
    broadcast({
      type: "extension_ui_request",
      id: toolCallId,
      method: "notify",
      message,
      notify_type: "warning",
    });
  });

  function respond(msg: ExtensionUiResponseWire): boolean {
    const flow = activeFlows.get(msg.id);
    if (!flow) return false;
    const ask = "ask" in msg ? msg.ask : undefined;

    // Explicit cancel — with or without the ask envelope. A strict client
    // (no envelope) only carries the request id, which IS the toolCallId by
    // this bridge's contract; the activeFlows lookup above already confirmed it.
    if (
      ("cancelled" in msg && msg.cancelled === true) ||
      (ask !== undefined && ask.kind === "cancel")
    ) {
      emitAnswer(msg.id, { cancel: true });
      return true;
    }

    // Rich path: the ask envelope carries the structured answer per question.
    if (ask !== undefined && ask.kind === "answer") {
      const entries = mapRichAnswers(flow, ask.answers);
      // Unmappable (or empty) answers still go out: rpiv refuses them whole and
      // the answer-result verdict comes back as a warning the app can show.
      emitAnswer(msg.id, { answers: entries ?? [] });
      return true;
    }

    // Degraded path: a response without the ask envelope (e.g. a generic client
    // that rendered only the SDK `select`). Map the chosen label back to the
    // first question's option index. Multi-question questionnaires are refused
    // by rpiv (all questions must be answered) — the verdict warns the app.
    const label = "value" in msg ? String(msg.value) : "";
    const first = flow.questions[0];
    if (!first) return true;
    const idx = first.options.findIndex(
      (o) => o.label === label || o.value === label,
    );
    const trimmed = label.trim();
    const entry: RpivAnswerEntry =
      idx >= 0
        ? { questionIndex: 0, optionIndexes: [idx] }
        : trimmed
          ? { questionIndex: 0, text: trimmed }
          : { questionIndex: 0 }; // neither — rpiv's verdict will explain
    emitAnswer(msg.id, { answers: [entry] });
    return true;
  }

  function emitAnswer(
    toolCallId: string,
    payload: { cancel?: boolean; answers?: RpivAnswerEntry[] },
  ): void {
    try {
      events.emit(RPIV_ANSWER_EVENT, {
        toolCallId,
        requestId: `rpiv-bridge-${++answerCounter}-${Date.now()}`,
        ...(payload.cancel ? { cancel: true } : { answers: payload.answers }),
      });
    } catch {
      // rpiv package gone or bus dead — nothing useful to do; the flow either
      // resolves locally (desktop TUI) or times out on its own.
    }
  }

  return {
    respond,
    // Insertion order = the order the questionnaires opened, so a client
    // replaying more than one renders them oldest-first. Defensive detail:
    // rpiv questionnaires are answered one flow at a time in practice.
    pendingRequests: () => [...activeFlows.values()].map(requestForRpivFlow),
    rearmPendingTtl() {
      for (const id of activeFlows.keys()) armFlowTtl(id);
    },
    dispose() {
      unsubPrompt();
      unsubBlocked();
      unsubResult();
      for (const t of flowTimers.values()) clearTimeout(t);
      flowTimers.clear();
      activeFlows.clear();
    },
  };
}

/** Build the single extension_ui_request that represents a whole questionnaire. */
export function requestForRpivFlow(flow: RpivFlow): ServerMessage {
  const first = flow.questions[0];
  // rpiv carries no flow-level title; the first question's text is the useful
  // one for the app header AND the relay's push body extraction.
  const title = first?.prompt?.trim() ? first.prompt : "Question";
  const options = first ? first.options.map((o) => o.label) : [];
  const ask: AskEnrichmentWire = {
    flow_id: flow.toolCallId,
    tool_call_id: flow.toolCallId,
    source: "tool",
    title: null,
    questions: flow.questions,
  };
  // A pure-text question (empty options) degrades to `input` — a strict client
  // renders a text field instead of an empty select (same as the pi-ask bridge).
  if (options.length === 0) {
    return {
      type: "extension_ui_request",
      id: flow.toolCallId,
      method: "input",
      title,
      placeholder: first?.prompt,
      ask,
    };
  }
  return {
    type: "extension_ui_request",
    id: flow.toolCallId,
    method: "select",
    title,
    options,
    ask,
  };
}

// ── rpiv event parsing (defensive — shapes come from a third-party package) ──

interface RpivPromptEvent {
  toolCallId: string;
  questions: AskQuestionWire[];
}

/** Parse an `rpiv:ask-user:prompt` payload into wire questions; null when
 *  unusable. rpiv's AskUserPromptQuestion: {question, header, multiSelect,
 *  options: [{label, description, hasPreview}]}. Question ids are synthesized
 *  (`q0..qN`) — the app echoes them back in ask.answers and mapRichAnswers
 *  recovers rpiv's questionIndex from the suffix. */
export function parseRpivPromptEvent(raw: unknown): RpivPromptEvent | null {
  if (!isRecord(raw)) return null;
  // Without a toolCallId the questionnaire could never be answered from the
  // app (the answer event is keyed by it), so skip rather than strand a modal.
  if (typeof raw.toolCallId !== "string" || !raw.toolCallId) return null;
  if (!Array.isArray(raw.questions)) return null;
  const questions: AskQuestionWire[] = [];
  for (let i = 0; i < raw.questions.length; i++) {
    const q = parseRpivQuestion(raw.questions[i], i);
    if (!q) return null;
    questions.push(q);
  }
  if (questions.length === 0) return null;
  return { toolCallId: raw.toolCallId, questions };
}

function parseRpivQuestion(value: unknown, index: number): AskQuestionWire | null {
  if (!isRecord(value)) return null;
  if (typeof value.question !== "string") return null;
  const header = typeof value.header === "string" ? value.header.trim() : "";
  const options: AskOptionWire[] = [];
  if (Array.isArray(value.options)) {
    for (const o of value.options) {
      if (!isRecord(o)) continue;
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) continue; // unusable option — the app could neither render nor answer it
      options.push({
        // value === label: rpiv answers by index, and the degraded path maps a
        // returned label back to an index. Keeping both identical removes a
        // whole class of mismatch.
        value: label,
        label,
        description:
          typeof o.description === "string" && o.description ? o.description : undefined,
      });
    }
  }
  return {
    id: `q${index}`,
    label: header || value.question,
    prompt: value.question,
    type: value.multiSelect === true ? "multi" : "single",
    // rpiv validates all-or-nothing: every question must be answered or the
    // whole answer is refused. Mark every question required so the app never
    // offers a partial submit rpiv would reject.
    required: true,
    options,
  };
}

/** Map the app's rich answers (keyed by the synthesized qids) to rpiv's
 *  index-based entries. Null when nothing mapped (the caller still emits —
 *  rpiv's verdict turns a bad answer into a visible warning). */
function mapRichAnswers(
  flow: RpivFlow,
  answers: Record<string, AskAnswerWire>,
): RpivAnswerEntry[] | null {
  const entries: RpivAnswerEntry[] = [];
  for (let i = 0; i < flow.questions.length; i++) {
    const q = flow.questions[i];
    const a = answers[`q${i}`];
    if (!q || !a) continue;
    const entry: RpivAnswerEntry = { questionIndex: i };
    const idxs: number[] = [];
    for (const v of a.values ?? []) {
      const idx = q.options.findIndex((o) => o.label === v || o.value === v);
      if (idx >= 0 && !idxs.includes(idx)) idxs.push(idx);
    }
    const text = typeof a.customText === "string" ? a.customText.trim() : "";
    if (q.type === "single") {
      // rpiv: single-select takes exactly one of optionIndexes (one index) or
      // text — prefer the picked option, fall back to custom text.
      const firstIdx = idxs[0];
      if (firstIdx !== undefined) entry.optionIndexes = [firstIdx];
      else if (text) entry.text = text;
    } else {
      // multi-select takes either or both, like the TUI's checked options plus
      // its "Type something." row.
      if (idxs.length > 0) entry.optionIndexes = idxs;
      if (text) entry.text = text;
    }
    if (typeof a.note === "string" && a.note.trim()) entry.notes = a.note.trim();
    entries.push(entry);
  }
  return entries.length > 0 ? entries : null;
}

function rejectText(code: unknown): string {
  switch (code) {
    case "not_found":
      return "Question no longer open on desktop.";
    case "invalid_payload":
      return "Answer was not accepted (bad payload).";
    case "invalid_answer":
      return "Answer was not accepted (answer does not fit the questions).";
    case "unsupported_host":
      return "This question runs in an RPC dialog — answer on desktop.";
    default:
      return "Answer was not accepted.";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
