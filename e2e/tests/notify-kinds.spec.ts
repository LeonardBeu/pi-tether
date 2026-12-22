/**
 * Notify-kind e2e: pure relay→mock, no page. /push-test injects frames
 * through the same notify pipeline the offline drop uses; a fake subscription
 * in the relay store makes spawn_notify deliver via the override sender to
 * the mock's /push recorder. Asserts per-kind bodies and that tags differ
 * between kinds (peer:<id>:<kind>).
 */
import { expect, test } from "@playwright/test";
import { getMockState, resetMock } from "./seed.ts";
import { RELAY_HTTP } from "../ports.ts";

const PEER = "notify-kinds-e2e";

async function inject(body: object): Promise<void> {
  const res = await fetch(`${RELAY_HTTP}/push-test?peer_id=${encodeURIComponent(PEER)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.ok).toBeTruthy();
}

async function pushWith(substr: string): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const s = await getMockState();
    const hit = s.pushes.find(
      (p) => typeof p["body"] === "string" && (p["body"] as string).includes(substr),
    );
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 200));
  }
  return undefined;
}

test.beforeAll(async () => {
  await resetMock();
  // Fake subscription so spawn_notify has a recipient (override sender
  // ignores the subscription details).
  const res = await fetch(`${RELAY_HTTP}/push/subscribe`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      peer_id: PEER,
      endpoint: "https://push.example/notify-kinds-e2e",
      keys: { p256dh: "BM_test_p256dh", auth: "test_auth_secret_1" },
    }),
  });
  expect(res.ok).toBeTruthy();
});

test("notify kinds: turn ended, tool error, asked-user — bodies and tags", async () => {
  await resetMock();

  // 1. TURN ENDED: agent_done → "Turn complete".
  await inject({ type: "agent_done" });
  const done = await pushWith("Turn complete");
  expect(done, "agent_done push missing").toBeDefined();
  expect(done!["title"]).toBe("Pi Tether");
  expect(done!["tag"]).toBe(`peer:${PEER}:agent_done`);

  // 2. ERROR: tool_result is_error → "Tool <name> failed" + detail.
  await inject({
    type: "tool_result",
    payload: { is_error: true, name: "bash", tool_call_id: "tc_e1", error: "exit 1: boom" },
  });
  const err = await pushWith("Tool bash failed");
  expect(err, "tool error push missing").toBeDefined();
  expect(err!["body"]).toContain("exit 1: boom");
  expect(err!["tag"]).toBe(`peer:${PEER}:tc_e1`);

  // 3. ASKED-USER: select with title → title as body.
  await inject({
    type: "extension_ui_request",
    payload: { method: "select", title: "Pick your model" },
  });
  const ask = await pushWith("Pick your model");
  expect(ask, "ask push missing").toBeDefined();
  expect(ask!["tag"]).toBe(`peer:${PEER}:extension_ui_request`);

  // Tags differ between the three kinds.
  const tags = new Set([done!["tag"], err!["tag"], ask!["tag"]]);
  expect(tags.size).toBe(3);
});
