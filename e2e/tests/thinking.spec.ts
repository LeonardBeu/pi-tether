import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, sendChat, semanticsText } from "./helpers.ts";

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