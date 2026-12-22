import { expect, test } from "@playwright/test";
import { bootChat, sendChat, semanticsText } from "./helpers.ts";

test("tool_request renders a card with tool name + args", async ({ page }) => {
  await bootChat(page);
  await sendChat(page, "@tool_cycle do it");
  await expect
    .poll(async () => (await semanticsText(page)).includes("BASH"), { timeout: 10_000 })
    .toBeTruthy();
  await expect
    .poll(async () => (await semanticsText(page)).includes("echo hi"), { timeout: 5_000 })
    .toBeTruthy();
});

// APP GAP (reported, not a test bug): tool_request_card.dart:8-18 documents
// that the Allow/Deny controls were removed — the card is purely
// informational and vm.approveTool (chat_viewmodel.dart:327) has no UI
// trigger, so approve_tool can never leave the app. Fixme until a control
// exists.
test.fixme("clicking allow sends approve_tool and tool_result updates the card", async () => {
  // Would: bootChat → @tool_cycle → click allow control → assert
  // /state approvals non-empty and card status DONE. No such control in UI.
});