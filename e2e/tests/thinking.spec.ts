import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, sendChat, semanticsText } from "./helpers.ts";
import { resetMock } from "./seed.ts";

const ECHO_THINKING =
  '@echo_stream {"chunks":["T1 ","T2"],"thinking":["deep thought"],"with_done":true}';

test("thinking chunks render in the thinking box; toggle off stops them", async ({ page }) => {
  await bootChat(page);

  // Thinking on (default mock level 'low'): box renders.
  await sendChat(page, ECHO_THINKING);
  await expect
    .poll(async () => (await semanticsText(page)).includes("deep thought"), { timeout: 10_000 })
    .toBeTruthy();

  // Quick actions → thinking level off. The level is a SERVER-side setting
  // (thinking_set forwarded to the extension); the mock gates thinking
  // chunks on it, mirroring the real Pi.
  await clickSemantics(page, "Quick actions");
  await clickSemantics(page, "off");
  await page.mouse.click(640, 120); // dismiss sheet via barrier
  await page.waitForTimeout(300);

  const before = (await semanticsText(page)).split("deep thought").length - 1;
  expect(before).toBeGreaterThan(0);

  await sendChat(page, ECHO_THINKING);
  await page.waitForTimeout(2000);
  const after = (await semanticsText(page)).split("deep thought").length - 1;
  // Level off → the extension (mock) sends no thinking chunks → no new box.
  expect(after).toBe(before);
});

// BUG A regression: the app flaps mid-turn (page reload) while a slow
// thinking stream is running. After reopening the chat, the remaining live
// thinking deltas must still render — the stream is turn-agnostic on the
// app side, and the extension keeps the turn id across a last-owner flap
// (pi-extension _onPeerDisconnect) so it never suppresses the rest of the
// turn's thinking_chunk frames.
test("live thinking survives a mid-turn app flap (reload) and keeps rendering", async ({ page }) => {
  // The previous test leaves the mock's thinking level OFF — reset so the
  // level gate mirrors a fresh boot.
  await resetMock();
  await bootChat(page);

  // ~10s stream: "slow " lands on tick 0, later words at ticks 14/18/22.
  await sendChat(page, '@slow_thinking {"delay_ms": 400}');
  await expect
    .poll(async () => (await semanticsText(page)).includes("slow"), { timeout: 10_000 })
    .toBeTruthy();

  // Mid-stream flap: reload (same origin → the localStorage seed persists).
  await page.reload();

  // Reopen the chat (bootChat-style: seed + goto + session tile + semantics).
  await bootChat(page);

  // Deltas emitted while/after the app reconnected must render LIVE.
  await expect
    .poll(
      async () => {
        const t = await semanticsText(page);
        return t.includes("reasoning") && t.includes("drip");
      },
      { timeout: 15_000 },
    )
    .toBeTruthy();
});