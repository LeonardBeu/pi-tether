// Headless (non-TUI) ask_user bridge.
//
// pi-ask gates its flow — and therefore every `@eko24ive/pi-ask:*` event the
// plan/57 bridge listens to — on `ctx.mode === "tui"`. In daemon/RPC mode the
// tool returns `nonInteractiveResponse` and the plan/57 bridge stays starved:
// the paired app never sees the question. This bridge mirrors the SAME wire
// contract from the SDK's `tool_call`/`tool_result` hooks instead: surface the
// question (built from the tool input, which carries the full pi-ask schema),
// await the app's answer, then rewrite the non-interactive tool result with it
// so the agent continues seamlessly.
//
// Inert when pi-ask isn't installed (no ask_user tool call ever fires) and
// skipped in TUI mode (plan/57's event-driven bridge owns the flow there).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AskAnswerWire,
  AskQuestionWire,
  ExtensionUiResponseWire,
  ServerMessage,
} from "./protocol/types.js";
import {
  FLOW_TTL_MS,
  parseQuestionsArray,
  requestForFlow,
} from "./extension_ui_bridge.js";

type ParsedResponse =
  | { kind: "cancel" }
  | {
      kind: "answer";
      mode?: "submit" | "elaborate";
      answers: Record<string, AskAnswerWire>;
    };

interface PendingFlow {
  toolCallId: string;
  flowId: string;
  questions: AskQuestionWire[];
  resolve: (parsed: ParsedResponse | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface HeadlessAskBridge {
  /** Route an inbound `extension_ui_response` to a pending flow. True = consumed. */
  respond(msg: ExtensionUiResponseWire): boolean;
  /** Drop all subscriptions + state (best-effort teardown). */
  dispose(): void;
}

export function createHeadlessAskBridge(
  pi: ExtensionAPI,
  broadcast: (msg: ServerMessage) => void,
  hasActivePeer: () => boolean,
): HeadlessAskBridge | null {
  if (typeof pi.on !== "function") return null;

  // pi.on returns void (no unsubscribe), so a disposed bridge guards its
  // handlers with this flag instead — hosts re-run the factory per session.
  let disposed = false;

  // toolCallId → flow awaiting the app's answer.
  const pending = new Map<string, PendingFlow>();
  // toolCallId → answer received, held until the matching tool_result fires.
  const answered = new Map<string, ParsedResponse>();

  pi.on("tool_call", async (event, ctx) => {
    if (disposed) return;
    if (event.toolName !== "ask_user") return;
    if (ctx.mode === "tui") return; // plan/57 event bridge owns the flow there
    if (!hasActivePeer()) return; // nobody to answer — pi-ask fallback applies
    const input = (event.input ?? {}) as Record<string, unknown>;
    const questions = parseQuestionsArray(input.questions);
    if (!questions) return;
    const flowId = `headless-${event.toolCallId}`;
    const parsed = await new Promise<ParsedResponse | null>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(event.toolCallId);
        resolve(null);
      }, FLOW_TTL_MS);
      pending.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        flowId,
        questions,
        resolve,
        timer,
      });
      broadcast(
        requestForFlow({
          flowId,
          toolCallId: event.toolCallId,
          source: "tool",
          title: typeof input.title === "string" ? input.title : null,
          questions,
        }),
      );
    });
    if (parsed) answered.set(event.toolCallId, parsed);
    // undefined → pi-ask executes and returns its non-interactive text; the
    // tool_result handler below rewrites it when an answer arrived.
  });

  pi.on("tool_result", (event) => {
    if (disposed) return;
    if (event.toolName !== "ask_user") return;
    const parsed = answered.get(event.toolCallId);
    answered.delete(event.toolCallId);
    if (!parsed || parsed.kind === "cancel") return;
    const parts = Object.entries(parsed.answers).map(([qid, a]) => {
      const answer = a.values?.length
        ? a.values.join(", ")
        : (a.customText ?? "");
      return `${qid}: ${answer}`;
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `User answered via the Pi Tether app: ${parts.join("; ") || "(empty answer)"}. Continue with these answers; do not re-ask.`,
        },
      ],
    };
  });

  return {
    respond(msg: ExtensionUiResponseWire): boolean {
      const ask = msg.ask;
      const flowId = ask?.flow_id ?? msg.id;
      let entry: PendingFlow | undefined;
      for (const p of pending.values()) {
        if (p.flowId === flowId) {
          entry = p;
          break;
        }
      }
      if (!entry) return false;
      clearTimeout(entry.timer);
      pending.delete(entry.toolCallId);
      if (("cancelled" in msg && msg.cancelled === true) || ask?.kind === "cancel") {
        entry.resolve({ kind: "cancel" });
        return true;
      }
      if (ask?.kind === "answer") {
        entry.resolve({
          kind: "answer",
          mode: ask.mode,
          answers: ask.answers,
        });
        return true;
      }
      // Degraded path: label-only client — map the chosen label back to the
      // option value for the first question (same rule as the plan/57 bridge).
      const question = entry.questions[0];
      const label = "value" in msg ? String(msg.value) : "";
      if (!question || !label) return false;
      const match = question.options.find((o) => o.label === label);
      entry.resolve({
        kind: "answer",
        mode: "submit",
        answers: {
          [question.id]: match
            ? { values: [match.value] }
            : { customText: label },
        },
      });
      return true;
    },
    dispose() {
      disposed = true;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.resolve(null);
      }
      pending.clear();
      answered.clear();
    },
  };
}