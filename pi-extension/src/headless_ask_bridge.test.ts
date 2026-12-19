import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createHeadlessAskBridge } from "./headless_ask_bridge.js";
import type { ServerMessage } from "./protocol/types.js";

// ── Fakes ───────────────────────────────────────────────────────────────────
type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(name: string, cb: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(cb);
      handlers.set(name, list);
      return () => {
        const l = handlers.get(name);
        if (l) l.splice(l.indexOf(cb), 1);
      };
    },
    fire(name: string, event: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
      let out: unknown;
      for (const cb of handlers.get(name) ?? []) out = cb(event, ctx);
      return out;
    },
    async fireAwait(name: string, event: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
      for (const cb of handlers.get(name) ?? []) await cb(event, ctx);
    },
  };
}

const QUESTIONS = [
  {
    id: "color",
    label: "Color",
    prompt: "Which color?",
    type: "single",
    options: [
      { value: "red", label: "Red" },
      { value: "blue", label: "Blue" },
    ],
  },
];

function askEvent(overrides: Record<string, unknown> = {}) {
  return { toolName: "ask_user", toolCallId: "tc_1", input: { questions: QUESTIONS }, ...overrides };
}

function setup(opts: { peer?: boolean } = {}) {
  const pi = fakePi();
  const sent: ServerMessage[] = [];
  const bridge = createHeadlessAskBridge(
    pi as unknown as ExtensionAPI,
    (m) => sent.push(m),
    () => opts.peer !== false,
  );
  return { pi, sent, bridge };
}

describe("headless ask bridge", () => {
  it("surfaces ask_user in non-TUI mode and rewrites the result with the app answer", async () => {
    const { pi, sent, bridge } = setup();
    const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    await Promise.resolve();
    expect(sent.length).toBe(1);
    const req = sent[0] as { id: string; method: string; ask?: { questions: unknown[]; flow_id: string } };
    expect(req.method).toBe("select");
    // parseQuestion normalizes (fills optional keys); compare the meaningful fields.
    const q = req.ask?.questions[0] as { id: string; prompt: string; options: { value: string }[] };
    expect(q.id).toBe("color");
    expect(q.options.map((o) => o.value)).toEqual(["red", "blue"]);
    expect(
      bridge?.respond({
        id: req.id,
        ask: { flow_id: req.ask!.flow_id, kind: "answer", mode: "submit", answers: { color: { values: ["red"] } } },
      } as never),
    ).toBe(true);
    await call;
    const result = pi.fire("tool_result", askEvent()) as { content: { type: string; text: string }[] } | undefined;
    expect(result?.content[0].text).toContain("color: red");
  });

  it("stays inert in TUI mode and without a paired peer", async () => {
    const tui = setup();
    await tui.pi.fireAwait("tool_call", askEvent(), { mode: "tui" });
    expect(tui.sent.length).toBe(0);
    const noPeer = setup({ peer: false });
    await noPeer.pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    expect(noPeer.sent.length).toBe(0);
  });

  it("cancel resolves without rewriting the result", async () => {
    const { pi, sent, bridge } = setup();
    const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    await Promise.resolve();
    const id = (sent[0] as { id: string }).id;
    expect(bridge?.respond({ id, cancelled: true } as never)).toBe(true);
    await call;
    expect(pi.fire("tool_result", askEvent())).toBeUndefined();
  });

  it("respond returns false for unknown ids", () => {
    const { bridge } = setup();
    expect(bridge?.respond({ id: "nope" } as never)).toBe(false);
  });
});