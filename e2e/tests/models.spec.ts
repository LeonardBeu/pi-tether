import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, semanticsText } from "./helpers.ts";
import { getMockState } from "./seed.ts";

test("model picker lists mock models; picking sends model_set", async ({ page }) => {
  await bootChat(page);
  await clickSemantics(page, "Quick actions");
  // Model row label = current model name ('mock-model' from room meta);
  // sidebar tiles repeat the string, so keep clicks in the right pane.
  await clickSemantics(page, "mock-model", 361);
  await expect
    .poll(async () => (await semanticsText(page)).includes("Mock Two"), { timeout: 10_000 })
    .toBeTruthy();
  await clickSemantics(page, "Mock Two");
  await expect
    .poll(
      async () => {
        const s = await getMockState();
        return s.modelSets.some((m) => m.model_id === "mock-two");
      },
      // 15s: the round-trip (UI→app→WS→mock) routinely exceeds 5s when the
      // full suite runs cold with 3 workers (observed flake under contention).
      { timeout: 15_000 },
    )
    .toBeTruthy();
});