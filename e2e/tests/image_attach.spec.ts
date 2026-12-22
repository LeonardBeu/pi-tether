import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, sendChat } from "./helpers.ts";
import { getMockState } from "./seed.ts";

/** 1x1 red PNG — tiny payload; the app re-encodes it to JPEG before send. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("image attach: pick via Photo Library, attach, send carries the image inline", async ({ page }) => {
  await bootChat(page);

  // Paperclip opens the Camera / Photo Library sheet.
  await clickSemantics(page, "Attach image");

  // image_picker web creates a hidden <input type=file> inside
  // #__image_picker_web-file-input and clicks it programmatically —
  // intercept the resulting file chooser (the input is removed right after).
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
  await clickSemantics(page, "Photo Library");
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "shot.png",
    mimeType: "image/png",
    buffer: Buffer.from(PNG_BASE64, "base64"),
  });

  // Let the composer settle (attach → preview repaint) before typing; the
  // first keystroke otherwise races the rebuild and gets dropped.
  await page.waitForTimeout(500);

  // Send with the image attached (the preview thumbnail carries no semantics
  // label, so the wire is the assertion surface).
  await sendChat(page, "look at this");

  // The wire carries it inline: exactly one base64 image on the user_message.
  await expect
    .poll(
      async () => {
        const s = await getMockState();
        return s.received.some(
          (r) =>
            r.type === "user_message" &&
            Array.isArray(r.inner["images"]) &&
            (r.inner["images"] as { data: string }[]).length === 1 &&
            Buffer.from(
              (r.inner["images"] as { data: string }[])[0]!.data,
              "base64",
            ).length > 0,
        );
      },
      { timeout: 10_000, message: "user_message with inline image never arrived" },
    )
    .toBeTruthy();

  // Mock recorded the image metadata + echo (ordering + integrity).
  const s = await getMockState();
  expect(s.images).toHaveLength(1);
  // compressWithList re-encodes to JPEG (mime from the app's PickedImage).
  expect(s.images[0]!.mime).toBe("image/jpeg");
  expect(s.images[0]!.dataLen).toBeGreaterThan(0);
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]!.role).toBe("user");
  expect(s.messages[0]!.text).toContain("this");
});