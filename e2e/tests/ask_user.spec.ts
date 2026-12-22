import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, sendChat, semanticsText } from "./helpers.ts";
import { getMockState } from "./seed.ts";

test("extension_ui_request select renders options; picking sends the response", async ({ page }) => {
  await bootChat(page);
  await sendChat(page, "@ask_user_select");
  await expect
    .poll(async () => (await semanticsText(page)).includes("Pick one"), { timeout: 10_000 })
    .toBeTruthy();
  await clickSemantics(page, "alpha");
  await page.waitForTimeout(400); // Submit enables on radio setState
  await clickSemantics(page, "Submit");
  await expect
    .poll(async () => {
      const s = await getMockState();
      return s.uiResponses.some((r) => r["value"] === "alpha");
    }, { timeout: 5_000 })
    .toBeTruthy();
});