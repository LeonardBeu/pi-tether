import { expect, test } from "@playwright/test";
import { bootChat, sendChat, semanticsText } from "./helpers.ts";
import { getMockState } from "./seed.ts";

test("chat smoke: seeded peer loads, typed message, streamed reply renders", async ({ page }) => {
  await bootChat(page);
  await sendChat(page, "hello");
  // Mock replies with its canned stream + done; sent echo renders the user msg.
  await expect
    .poll(async () => (await semanticsText(page)).includes("Hi! I am the mock-agent mock."), {
      timeout: 10_000,
    })
    .toBeTruthy();
  // APP GAP (minor a11y): the user bubble is a SelectableText whose text never
  // reaches the semantics tree, so assert the send path via the mock instead.
  await expect
    .poll(
      async () => {
        const s = await getMockState();
        return s.received.some((r) => r.type === "user_message" && r.inner["text"] === "hello");
      },
      { timeout: 5_000 },
    )
    .toBeTruthy();
});