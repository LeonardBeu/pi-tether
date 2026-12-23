import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRpivAskBridge } from "./rpiv_ask_bridge.js";
import { FLOW_TTL_MS } from "./extension_ui_bridge.js";
import type { ExtensionUiResponseWire, ServerMessage } from "./protocol/types.js";

// ── Fake pi.events bus (same pattern as extension_ui_bridge.test.ts) ────────
interface FakeBus {
  on(name: string, cb: (data: unknown) => void): () => void;
  emit(name: string, data: unknown): void;
  emitted: Array<{ name: string; data: unknown }>;
}

function fakeBus(): FakeBus {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ name: string; data: unknown }> = [];
  return {
    on(name, cb) {
      let set = handlers.get(name);
      if (!set) {
        set = new Set();
        handlers.set(name, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
    emit(name, data) {
      emitted.push({ name, data });
      handlers.get(name)?.forEach((cb) => cb(data));
    },
    emitted,
  };
}

function fakePi(bus: FakeBus): ExtensionAPI {
  return { events: bus } as unknown as ExtensionAPI;
}

const PROMPT = "rpiv:ask-user:prompt";
const BLOCKED = "rpiv:ask-user:blocked";
const ANSWER = "rpiv:ask-user:answer";
const ANSWER_RESULT = "rpiv:ask-user:answer-result";

/** One rpiv questionnaire prompt, single-select, two options. */
function rpivPrompt(overrides: Record<string, unknown> = {}) {
  return {
    toolCallId: "tc_1",
    questions: [
      {
        question: "Which library should we use?",
        header: "Library",
        multiSelect: false,
        options: [
          { label: "React", description: "component model", hasPreview: false },
          { label: "Vue", description: "", hasPreview: false },
        ],
      },
    ],
    ...overrides,
  };
}

function setup() {
  const bus = fakeBus();
  const sent: ServerMessage[] = [];
  const bridge = createRpivAskBridge(fakePi(bus), (m) => sent.push(m))!;
  return { bus, sent, bridge };
}

function answers(bus: FakeBus) {
  return bus.emitted.filter((e) => e.name === ANSWER);
}

describe("rpiv_ask_bridge", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null when the SDK exposes no events bus (inert)", () => {
    const pi = {} as unknown as ExtensionAPI;
    expect(createRpivAskBridge(pi, () => {})).toBeNull();
  });

  it("translates an rpiv prompt into one extension_ui_request select", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt());

    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.type).toBe("extension_ui_request");
    if (req.type !== "extension_ui_request") return;
    expect(req.method).toBe("select");
    if (req.method !== "select") return;
    // The toolCallId is the correlation id (the answer event is keyed by it).
    expect(req.id).toBe("tc_1");
    // rpiv carries no flow title — the question text doubles as the header
    // and the relay's push body.
    expect(req.title).toBe("Which library should we use?");
    expect(req.options).toEqual(["React", "Vue"]);
    expect(req.ask?.flow_id).toBe("tc_1");
    expect(req.ask?.tool_call_id).toBe("tc_1");
    expect(req.ask?.source).toBe("tool");
    expect(req.ask?.title).toBeNull();
    const q0 = req.ask?.questions[0];
    expect(q0?.id).toBe("q0");
    expect(q0?.label).toBe("Library"); // header is the short chip
    expect(q0?.prompt).toBe("Which library should we use?");
    expect(q0?.type).toBe("single");
    expect(q0?.required).toBe(true); // rpiv validates all-or-nothing
    // value === label: the degraded path maps a returned label back to an index.
    expect(q0?.options.map((o) => o.value)).toEqual(["React", "Vue"]);
    expect(q0?.options[0]?.description).toBe("component model");
    expect(q0?.options[1]?.description).toBeUndefined(); // empty description dropped
  });

  it("maps multiSelect to a multi question", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt({
      questions: [{
        question: "Pick toppings",
        header: "Toppings",
        multiSelect: true,
        options: [{ label: "Cheese", hasPreview: false }],
      }],
    }));
    const req = sent[0];
    if (req?.type !== "extension_ui_request") return;
    expect(req.ask?.questions[0]?.type).toBe("multi");
  });

  it("degrades a pure-text question (no options) to input", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt({
      questions: [{ question: "Type a name", header: "Name", multiSelect: false, options: [] }],
    }));
    const req = sent[0];
    expect(req?.type).toBe("extension_ui_request");
    if (req?.type !== "extension_ui_request") return;
    expect(req.method).toBe("input");
    if (req.method !== "input") return;
    expect(req.title).toBe("Type a name");
    expect(req.placeholder).toBe("Type a name");
  });

  it("skips a prompt without a toolCallId (unanswerable from the app)", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt({ toolCallId: undefined }));
    bus.emit(PROMPT, { questions: [] , toolCallId: "tc_2" });
    bus.emit(PROMPT, null);
    expect(sent).toHaveLength(0);
  });

  it("dismisses the modal on blocked:false and ignores blocked:true", () => {
    const { bus, sent, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    bus.emit(BLOCKED, { active: true, toolCallId: "tc_1" });
    expect(sent).toHaveLength(1); // only the prompt frame

    bus.emit(BLOCKED, { active: false, toolCallId: "tc_1" });
    expect(sent).toHaveLength(2);
    const dismiss = sent[1];
    expect(dismiss?.type).toBe("extension_ui_request");
    if (dismiss?.type !== "extension_ui_request") return;
    expect(dismiss.method).toBe("notify");
    if (dismiss.method !== "notify") return;
    expect(dismiss.id).toBe("tc_1"); // same id as the request → app dismisses
    expect(bridge.pendingRequests()).toEqual([]);
  });

  it("surfaces a refused answer as a warning notify, keeps it on success", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt());

    bus.emit(ANSWER_RESULT, { ok: true, toolCallId: "tc_1" });
    expect(sent).toHaveLength(1); // success is covered by the blocked dismiss

    bus.emit(ANSWER_RESULT, {
      ok: false,
      code: "invalid_answer",
      reason: "question 0: index 9 out of range",
      toolCallId: "tc_1",
    });
    expect(sent).toHaveLength(2);
    const warn = sent[1];
    expect(warn?.type).toBe("extension_ui_request");
    if (warn?.type !== "extension_ui_request") return;
    expect(warn.method).toBe("notify");
    if (warn.method !== "notify") return;
    expect(warn.id).toBe("tc_1");
    expect(warn.message).toBe("question 0: index 9 out of range");
    expect(warn.notify_type).toBe("warning");
  });

  it("falls back to reject text and single-active attribution", () => {
    const { bus, sent } = setup();
    bus.emit(PROMPT, rpivPrompt());
    bus.emit(ANSWER_RESULT, { ok: false, code: "not_found" });
    const warn = sent[1];
    if (warn?.type !== "extension_ui_request") return;
    expect(warn.message).toBe("Question no longer open on desktop.");

    // Two active flows + no toolCallId → uncorrelatable, dropped.
    const s2 = setup();
    s2.bus.emit(PROMPT, rpivPrompt());
    s2.bus.emit(PROMPT, rpivPrompt({ toolCallId: "tc_2" }));
    s2.bus.emit(ANSWER_RESULT, { ok: false, code: "invalid_payload" });
    expect(s2.sent).toHaveLength(2); // just the two prompts
  });

  it("routes a degraded label answer to rpiv:ask-user:answer by option index", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());

    const msg: ExtensionUiResponseWire = {
      type: "extension_ui_response",
      id: "tc_1",
      value: "Vue",
    };
    expect(bridge.respond(msg)).toBe(true);

    const emitted = answers(bus);
    expect(emitted).toHaveLength(1);
    const data = emitted[0]?.data as {
      toolCallId: string;
      requestId: string;
      answers?: Array<Record<string, unknown>>;
      cancel?: boolean;
    };
    expect(data.toolCallId).toBe("tc_1");
    expect(data.requestId).toMatch(/^rpiv-bridge-1-/);
    expect(data.answers).toEqual([{ questionIndex: 0, optionIndexes: [1] }]);
    expect(data.cancel).toBeUndefined();
  });

  it("routes a degraded custom text (no label match) to text", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    bridge.respond({ type: "extension_ui_response", id: "tc_1", value: "  Svelte  " });
    const data = answers(bus)[0]?.data as { answers?: unknown[] };
    expect(data.answers).toEqual([{ questionIndex: 0, text: "Svelte" }]);
  });

  it("routes cancels (bare and envelope) without answers", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());

    bridge.respond({
      type: "extension_ui_response",
      id: "tc_1",
      ask: { flow_id: "tc_1", kind: "cancel" },
    });
    bridge.respond({ type: "extension_ui_response", id: "tc_1", cancelled: true });

    const emitted = answers(bus);
    expect(emitted).toHaveLength(2);
    for (const e of emitted) {
      const data = e.data as { toolCallId: string; answers?: unknown[]; cancel?: boolean };
      expect(data.toolCallId).toBe("tc_1");
      expect(data.cancel).toBe(true);
      expect(data.answers).toBeUndefined();
    }
  });

  it("maps a rich single-select answer (first value wins, note rides along)", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    bridge.respond({
      type: "extension_ui_response",
      id: "tc_1",
      value: "React",
      ask: {
        flow_id: "tc_1",
        kind: "answer",
        mode: "submit",
        answers: { q0: { values: ["React", "Vue"], note: "either works" } },
      },
    });
    const data = answers(bus)[0]?.data as { answers?: unknown[] };
    // rpiv: single-select takes exactly ONE index — the first picked value.
    expect(data.answers).toEqual([{ questionIndex: 0, optionIndexes: [0], notes: "either works" }]);
  });

  it("maps a rich multi-select answer (indexes + custom text both allowed)", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt({
      questions: [{
        question: "Pick toppings",
        header: "Toppings",
        multiSelect: true,
        options: [
          { label: "Cheese", hasPreview: false },
          { label: "Tomato", hasPreview: false },
        ],
      }],
    }));
    bridge.respond({
      type: "extension_ui_response",
      id: "tc_1",
      value: "Cheese",
      ask: {
        flow_id: "tc_1",
        kind: "answer",
        mode: "submit",
        answers: { q0: { values: ["Tomato", "Cheese"], customText: " and olives" } },
      },
    });
    const data = answers(bus)[0]?.data as { answers?: unknown[] };
    // Deduped and de-duplicated; multi takes indexes AND text.
    expect(data.answers).toEqual([
      { questionIndex: 0, optionIndexes: [1, 0], text: "and olives" },
    ]);
  });

  it("maps a rich multi-question answer by synthesized qid", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt({
      questions: [
        {
          question: "Q1?",
          header: "One",
          multiSelect: false,
          options: [{ label: "A", hasPreview: false }],
        },
        {
          question: "Q2?",
          header: "Two",
          multiSelect: false,
          options: [{ label: "X", hasPreview: false }, { label: "Y", hasPreview: false }],
        },
      ],
    }));
    bridge.respond({
      type: "extension_ui_response",
      id: "tc_1",
      value: "A",
      ask: {
        flow_id: "tc_1",
        kind: "answer",
        mode: "submit",
        answers: { q0: { values: ["A"] }, q1: { values: ["Y"] } },
      },
    });
    const data = answers(bus)[0]?.data as { answers?: unknown[] };
    expect(data.answers).toEqual([
      { questionIndex: 0, optionIndexes: [0] },
      { questionIndex: 1, optionIndexes: [1] },
    ]);
  });

  it("still emits an unmappable rich answer so the verdict warns the app", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    // Answers keyed by an id that maps to no question → empty entries array.
    bridge.respond({
      type: "extension_ui_response",
      id: "tc_1",
      value: "React",
      ask: {
        flow_id: "tc_1",
        kind: "answer",
        mode: "submit",
        answers: { q9: { values: ["React"] } },
      },
    });
    const data = answers(bus)[0]?.data as { answers?: unknown[] };
    expect(data.answers).toEqual([]);
  });

  it("does not consume responses for unknown ids", () => {
    const { bus, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    expect(
      bridge.respond({ type: "extension_ui_response", id: "never-seen", value: "React" }),
    ).toBe(false);
    expect(answers(bus)).toHaveLength(0);
  });

  describe("pendingRequests replay", () => {
    it("replays open questionnaires, oldest first", () => {
      const { bus, bridge } = setup();
      bus.emit(PROMPT, rpivPrompt());
      bus.emit(PROMPT, rpivPrompt({ toolCallId: "tc_2" }));
      const pending = bridge.pendingRequests();
      expect(pending).toHaveLength(2);
      expect(pending[0]?.type).toBe("extension_ui_request");
      if (pending[0]?.type !== "extension_ui_request") return;
      if (pending[0].method !== "select") return;
      expect(pending[0].id).toBe("tc_1");
    });

    it("drops a flow expired by the TTL and warns the app", () => {
      vi.useFakeTimers();
      const { bus, sent, bridge } = setup();
      bus.emit(PROMPT, rpivPrompt());
      vi.advanceTimersByTime(FLOW_TTL_MS + 1);

      expect(bridge.pendingRequests()).toEqual([]);
      // Expiry notify keeps the app's modal open with a retry hint.
      expect(sent).toHaveLength(2);
      const warn = sent[1];
      expect(warn?.type).toBe("extension_ui_request");
      if (warn?.type !== "extension_ui_request") return;
      expect(warn.method).toBe("notify");
      if (warn.method !== "notify") return;
      expect(warn.notify_type).toBe("warning");
    });

    it("does not warn for a flow already resolved by blocked:false", () => {
      vi.useFakeTimers();
      const { bus, sent } = setup();
      bus.emit(PROMPT, rpivPrompt());
      bus.emit(BLOCKED, { active: false, toolCallId: "tc_1" });
      vi.advanceTimersByTime(FLOW_TTL_MS + 1);
      expect(sent).toHaveLength(2); // prompt + dismiss, no expiry warning
    });
  });

  it("dispose unsubscribes everything", () => {
    const { bus, sent, bridge } = setup();
    bus.emit(PROMPT, rpivPrompt());
    bridge.dispose();
    bus.emit(PROMPT, rpivPrompt({ toolCallId: "tc_2" }));
    bus.emit(BLOCKED, { active: false, toolCallId: "tc_1" });
    expect(sent).toHaveLength(1); // only the pre-dispose prompt
    expect(bridge.pendingRequests()).toEqual([]);
  });
});
