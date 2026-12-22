import { expect, test } from "@playwright/test";
import { bootChat, sendChat } from "./helpers.ts";
import { getMockState } from "./seed.ts";

test("stop control during a delayed stream sends cancel", async ({ page }) => {
  await bootChat(page);
  await sendChat(page, '@delayed_stream {"delay_ms":1500}');
  await page.waitForTimeout(400); // stream started, composer action = stop
  await page.mouse.click(1246, 851); // composer action button (stop while streaming)
  await expect
    .poll(async () => (await getMockState()).cancels.length, { timeout: 5_000 })
    .toBeGreaterThan(0);
});