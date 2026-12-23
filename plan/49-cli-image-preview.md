# Plan 49 — Received-image preview in the CLI

**Goal**: when Android sends a photo in `user_message.images`, the Pi
CLI/TUI also shows the received photo. Today the model receives the image, and the app
renders the bubble, but the Pi TUI only shows the caption/text.

## Context

Current flow (plan 30):

`Android` → `user_message.images[]` → opaque relay → `pi-extension/src/index.ts`
→ `_contentFromUserMessage()` converts to the SDK's `ImageContent` →
`_wakeAgent()` delivers to the model → `_echoUserMessage()` rebroadcasts to owners.

The main point is the `case "user_message"` in `pi-extension/src/index.ts`, but
there are two delivery paths that need the same preview: direct message and
message queued during compaction, drained by `_drainCompactionQueue()`.
Don't touch the relay: it only forwards `ct`. Don't touch the app: it already sends and
renders.

## Decision

Use **inline preview + fallback path**:

1. On receiving an image from Android, `pi-extension` validates/decodes the base64 and
   saves the bytes in a private temporary cache (`/tmp/pi-app-*` or the
   `os.tmpdir()` equivalent), named `<message-id>-<index>.<ext>`.
2. The temporary directory must be private (`0700` best-effort) and each saved file
   must be private (`0600` best-effort), because photos are user data and must not
   bloat `~/.pi`.
3. For inline preview, JPEG/WebP/GIF can generate a temporary file
   `<message-id>-<index>.preview.png` via Pi's public helper `convertToPng`.
   The converted PNG output also respects the 10 MiB limit. The renderer only
   delivers PNG to the `Image` component; if the conversion fails, it falls back to
   the textual fallback with the saved path.
4. Emits a `pi.sendMessage({ customType: "remote-pi:received-image", content:
   "", details, display: true })` **without** `{ triggerTurn: true }`; on the
   idle path, the preview is attached before `sendUserMessage` so it doesn't become a steer of
   the same turn. If the received message is already steering an active turn, the preview
   is deferred until `agent_end`.
5. `details` carries only small metadata: path, optional `previewPath`,
   mime, size, index, `messageId`, caption/text. Never store `data`,
   base64 or image bytes in `content`/`details` so as not to bloat history.
   Also, the `context` and `session_before_compact` hooks remove
   `remote-pi:received-image` before provider requests and compaction
   summarization to keep these previews out of the model context.
6. Registers a custom renderer for this `customType`.
7. The renderer tries to render inline with `@earendil-works/pi-tui` `Image`
   only from PNG (`path` when the original image is already PNG, or
   the generated `previewPath`). `Image` stays outside `Box`/padding to preserve the
   Kitty reserved lines; terminals without support or unavailable conversion
   fall back to the textual fallback + the saved file's path.

The real image keeps coming from the original `user_message` to the model; the
custom message exists only for local display in the TUI.

## Non-goals

- No protocol change (`WireImage` stays the same).
- No Android/iOS app change.
- No relay change.
- No gallery/zoom/attachment manager on the desktop.
- No attempt to render via `process.stderr`/direct escape outside the TUI.

## Expected structure

```text
pi-extension/
├── package.json                     # declarar @earendil-works/pi-tui direto
└── src/
    └── index.ts                     # hook no user_message + registro renderer
```

## Steps with acceptance criteria

### 1. Persist the received image

- Add a small helper for:
  - accepting only `image/jpeg`, `image/png`, `image/webp`, `image/gif`;
  - mapping mime to a safe extension;
  - rejecting `data:` URIs, whitespace and characters/padding outside standard base64;
  - estimating size before decoding and rejecting payloads that could exceed
    10 MiB;
  - decoding and confirming `buffer.length > 0 && buffer.length <= 10 MiB`;
  - creating a private temporary directory via `mkdtempSync(join(tmpdir(), "pi-app-"))`
    with `mode: 0o700`/`chmodSync(..., 0o700)` best-effort;
  - writing a file named from sanitized `msg.id` + index,
    safe extension, `mode: 0o600` + `chmodSync(..., 0o600)` best-effort;
  - for non-PNG mime, trying to generate `*.preview.png` with `convertToPng`; if
    it fails or the PNG output exceeds 10 MiB, remove the partial and keep only the
    original temporary file.
- On decode/mime error, don't crash the turn: log `console.error`, emit
  a textual failure preview, and keep delivering the image to the model as today.

**Acceptance**: unit test covers name/extension, rejected mime, `data:` URI,
invalid characters/padding, empty payload, payload above 10 MiB and POSIX
permissions when the platform exposes mode bits.

### 2. Surfacing in the TUI

- Create a shared helper, e.g. `_showReceivedImagesInCli(msg)`.
- Call this helper in **two places**:
  1. the direct path of `case "user_message"`: on idle, emit before
     `_wakeAgent()`; on active steering, queue and only emit at `agent_end`;
  2. `_drainCompactionQueue()`, when compaction has already finished, before the
     successful wake of the message that was queued during compaction.
- This helper emits `remote-pi:received-image` with `content: ""`, `display: true`
  and metadata of the saved files in `details`; context/compaction hooks
  filter this `customType` before provider calls or summarization.
- Don't change the path without an image.

**Acceptance**: existing `user_message` test with image passes; new test sees
`pi.sendMessage` called with `customType: "remote-pi:received-image"`,
`display: true`, without `triggerTurn`, and without `data`/base64 in `content` or `details`;
test without image proves nothing new is emitted; test with image during compaction
proves the preview appears after draining; active-steering test proves the
local preview is only emitted after `agent_end`; context test proves the
`customType` doesn't go to provider requests nor compaction summarization.

### 3. Inline renderer + fallback

- Declare `@earendil-works/pi-tui` as a direct dependency of `pi-extension`
  (it is already a transitive dependency of Pi, but the direct import must be explicit).
- Register `pi.registerMessageRenderer("remote-pi:received-image", renderer)`
  in the extension setup.
- The renderer assembles a simple component:
  - short title: `📷 Photo from Android`;
  - caption if present;
  - `Saved: <path>` line always visible;
  - picks a renderable path: `previewPath` when present, otherwise `path`
    only if `mime === "image/png"`;
  - reads that PNG and passes `readFileSync(...).toString("base64")` to
    `new Image(base64Data, "image/png", theme, ...)`, outside any `Box`
    that adds padding/background to the image lines.
- If the file disappeared, the conversion doesn't exist, or the terminal doesn't support images,
  render a textual fallback with mime/size + path, without throwing and without trying to
  render raw JPEG (avoids blank lines on Kitty).

**Acceptance**: typecheck passes; automated test captures the registered renderer,
invokes it with a missing file and/or an image-less terminal and confirms title +
`Saved: <path>` without throwing; manual smoke on a supporting terminal shows the photo;
a non-supporting terminal shows the fallback + path.

### 4. Verification

Run in `pi-extension/`:

```bash
pnpm typecheck
pnpm test
```

Manual smoke:

1. Rebuild/install the local extension if needed.
2. `/remote-pi pair` and send a photo from Android.
3. Confirm that:
   - the TUI shows the preview or fallback + temporary path `/tmp/pi-app-*`;
   - the model keeps receiving the image;
   - Android keeps seeing the bubble with the image;
   - a message without an image stays the same;
   - a photo sent during compaction appears when the queue drains.

## Definition of Done

- [x] Android photo appears in the Pi CLI/TUI with inline preview when supported.
- [x] Fallback shows the saved path when inline is not supported.
- [x] File is saved in a private temporary cache (`/tmp/pi-app-*`/`os.tmpdir()`) with a safe extension and private permissions best-effort.
- [x] No change in relay/protocol/app.
- [x] Preview covers the direct path and the path queued during compaction.
- [x] `remote-pi:received-image` doesn't store base64/bytes in `content` nor `details`, and is filtered from the provider context.
- [x] `pnpm typecheck` green in `pi-extension/`.
- [x] `pnpm test` green in `pi-extension/`.
- [x] Manual smoke Android → Pi done.

## Next plans

If the cache grows too much, add simple age/size-based cleanup in a
future plan. Don't block this plan with a retention policy now.
