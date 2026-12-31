/**
 * Notify-kind e2e: pure relay→mock, no page. /push-test injects frames
 * through the same notify pipeline the offline drop uses; a fake subscription
 * in the relay store makes spawn_notify deliver via the override sender to
 * the mock's /push recorder. Asserts the notify policy: turn-end and
 * questions push (constant per-chat tag), tool results stay silent.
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

test("notify kinds: turn ended and asked-user push, tool results stay silent", async () => {
  await resetMock();

  // 1. TURN ENDED: agent_done → "Turn complete".
  await inject({ type: "agent_done" });
  const done = await pushWith("Turn complete");
  expect(done, "agent_done push missing").toBeDefined();
  expect(done!["title"]).toBe("Pi Tether");
  // Tag is constant per chat (preview endpoint has no room → peer only).
  expect(done!["tag"]).toBe(`peer:${PEER}`);

  // 2. ASKED-USER: select with title → title as body; same per-chat tag
  //    as the turn-end push, so the newest replaces the previous one.
  await inject({
    type: "extension_ui_request",
    payload: { method: "select", title: "Pick your model", id: "nk_1" },
  });
  const ask = await pushWith("Pick your model");
  expect(ask, "ask push missing").toBeDefined();
  expect(ask!["tag"]).toBe(`peer:${PEER}`);

  // 3. SILENT: tool_result (even an error) must not push — owner-reported
  //    spam. Give the pipeline a beat, then assert no such push ever lands.
  await inject({
    type: "tool_result",
    payload: { is_error: true, name: "bash", tool_call_id: "tc_e1", error: "exit 1: boom" },
  });
  await new Promise((r) => setTimeout(r, 1500));
  const s = await getMockState();
  expect(
    s.pushes.filter((p) => typeof p["body"] === "string" && (p["body"] as string).includes("Tool bash failed")),
    "tool_result must stay silent",
  ).toHaveLength(0);

  // Both pushing kinds share the per-chat tag, so the newest replaces
  // the previous notification instead of stacking.
  expect(done!["tag"]).toBe(ask!["tag"]);
});
