import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, enableSemantics, sendChat, semanticsText } from "./helpers.ts";
import { getMockState, resetMock, seedApp, waitAppConnected } from "./seed.ts";

test("extension_ui_request select renders options; picking sends the response", async ({ page }) => {
  await resetMock();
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

// BUG B regression: the exact user usecase — the agent asks while the app is
// CLOSED, the app reopens, and the question modal must reappear (before the
// fix only the bare tool-call card was visible, unactionable). The mock's
// session_sync handler mirrors the extension replay (re-emit unanswered
// requests); the double-sync on reconnect must NOT stack two modals (same id
// → the app replaces the open modal), which the single answer + resume below
// verifies.
test("question asked while the app is closed reappears on reopen", async ({ page, context }) => {
  await resetMock();
  await bootChat(page);
  await sendChat(page, "@ask_user_select");
  await expect
    .poll(async () => (await semanticsText(page)).includes("Pick one"), { timeout: 10_000 })
    .toBeTruthy();
  const peerBefore = (await getMockState()).appPeer;
  expect(peerBefore).not.toBeNull();

  // App closed with the question unanswered.
  await page.close();
  await new Promise((r) => setTimeout(r, 1500)); // let the relay drop the app's WS conn

  // Fresh page: seed + goto + connect + open the chat (bootChat's sequence).
  const page2 = await context.newPage();
  await seedApp(page2);
  await waitAppConnected(page2);
  // NB: page2 shares the context (same owner key → appPeer is unchanged), so
  // waitAppConnected can pass on the STALE appPeer. Give the reopened app a
  // beat to reconnect + sync; the modal poll below is the real gate.
  expect(peerBefore).not.toBeNull();
  await new Promise((r) => setTimeout(r, 2000));
  await page2.mouse.click(183, 255); // session tile
  await page2.waitForTimeout(500);
  await enableSemantics(page2);
  await page2.waitForTimeout(500);

  // The QUESTION MODAL is visible again — not just a tool-call card.
  await expect
    .poll(async () => (await semanticsText(page2)).includes("Pick one"), { timeout: 10_000 })
    .toBeTruthy();

  await clickSemantics(page2, "alpha");
  await page2.waitForTimeout(400); // Submit enables on radio setState
  await clickSemantics(page2, "Submit");

  // Answered on the mock + the agent resumes (post-answer stream lands).
  await expect
    .poll(async () => {
      const s = await getMockState();
      return (
        s.uiRequests.length > 0 &&
        s.uiRequests.every((r) => r["answered"] === true) &&
        s.uiResponses.some((r) => r["value"] === "alpha")
      );
    }, { timeout: 5_000 })
    .toBeTruthy();
  await expect
    .poll(async () => (await semanticsText(page2)).includes("Answer received"), { timeout: 10_000 })
    .toBeTruthy();
  await page2.close();
});
