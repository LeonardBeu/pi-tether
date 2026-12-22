import { expect, test } from "@playwright/test";
import { bootChat, enableSemantics, sendChat, semanticsText } from "./helpers.ts";

test("session_sync after reconnect replays armed history", async ({ page }) => {
  await bootChat(page);
  await sendChat(page, "@history"); // arm the mock's next session_sync
  await page.waitForTimeout(300);
  await page.reload(); // app reconnects → sends session_sync
  await page.waitForTimeout(1500);
  await page.mouse.click(183, 255); // reopen the chat (same tile coords as bootChat)
  await enableSemantics(page);
  await expect
    // The seeded user_input event renders in a SelectableText bubble whose
    // text never reaches semantics; the assistant event (markdown group
    // aria-label) is the visible assertion.
    .poll(async () => (await semanticsText(page)).includes("The sea is blue."), { timeout: 10_000 })
    .toBeTruthy();
});