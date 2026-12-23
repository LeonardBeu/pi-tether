/**
 * Received-image pipeline — extracted verbatim from index.ts
 * (branch refactor/extract-images-queue, part 1 of 3).
 *
 * Owns the on-disk image cache (_imageCacheDir), the deferred-preview queue,
 * the TUI renderer registration, and the user-message echo/deliver path.
 * Everything index.ts still needs is exported below; index-internal state and
 * helpers (_pi, _currentTurnId, _myRoomMeta.working, broadcast/wake/steer)
 * are injected via initReceivedImages() — this module never imports index.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import { Box, Container, Image, Text } from "@earendil-works/pi-tui";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, ServerMessage } from "./protocol/types.js";
import type { PlainPeerChannel } from "./transport/peer_channel.js";
import { isStrictBase64 } from "./mesh/encoding.js";

type ClientUserMessage = Extract<ClientMessage, { type: "user_message" }>;

type SendUserMessageOptions =
  NonNullable<Parameters<ExtensionAPI["sendUserMessage"]>[1]>;

type WakeAgentResult = { ok: true } | { ok: false; detail: string };

/** index.ts-owned helpers the pipeline calls into. Injected once at wiring. */
export type ReceivedImageDeps = {
  getPi: () => ExtensionAPI | null;
  /** `_currentTurnId !== null || _myRoomMeta?.working` — the shared busy predicate. */
  isBusy: () => boolean;
  getCurrentTurnId: () => string | null;
  setCurrentTurnId: (id: string | null) => void;
  broadcastToActive: (msg: ServerMessage) => void;
  wakeAgent: (
    content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
    label: string,
    steeringBehavior?: SendUserMessageOptions["deliverAs"],
  ) => WakeAgentResult;
  trackPendingSteer: (id: string, text: string) => void;
};

let _deps: ReceivedImageDeps | null = null;

/** Wire the index.ts-owned dependencies. Call once during extension load. */
export function initReceivedImages(deps: ReceivedImageDeps): void {
  _deps = deps;
}

function deps(): ReceivedImageDeps {
  if (!_deps) throw new Error("received_images: initReceivedImages() not called");
  return _deps;
}

/** Teardown helper: drop queued previews without sending them. */
export function clearPendingReceivedImagePreviews(): void {
  _pendingReceivedImagePreviews.length = 0;
}const PI_TETHER_RECEIVED_IMAGE_TYPE = "pi-tether:received-image";
const RECEIVED_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

type ReceivedImageDetails = {
  messageId: string;
  index: number;
  mime: string;
  size?: number;
  path?: string;
  previewPath?: string;
  text?: string;
  error?: string;
  reason?: string;
};

const IMAGE_PREVIEW_MIME = "image/png";
const IMAGE_CACHE_PREFIX = "pi-app-";
type ReceivedImagePreviewDelivery = "immediate" | "defer";
let _imageCacheDir: string | undefined;
const _pendingReceivedImagePreviews: ReceivedImageDetails[] = [];

function _imageCacheRootDir(): string {
  if (_imageCacheDir) {
    try { mkdirSync(_imageCacheDir, { recursive: true, mode: 0o700 }); } catch {}
    try { chmodSync(_imageCacheDir, 0o700); } catch {}
    return _imageCacheDir;
  }
  const dir = mkdtempSync(join(tmpdir(), IMAGE_CACHE_PREFIX));
  try { chmodSync(dir, 0o700); } catch {}
  _imageCacheDir = dir;
  return dir;
}

function _imageExtension(mime: string): string | undefined {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return undefined;
}

function _safeFilenameToken(value: string): string {
  // Single linear pass: dashes (valid or from invalid chars) collapse into runs of one.
  let out = "";
  for (const ch of value) {
    if (/[A-Za-z0-9._]/.test(ch)) {
      out += ch;
    } else if (out.length === 0 || out[out.length - 1] !== "-") {
      out += "-";
    }
  }
  let start = 0;
  let end = out.length;
  while (start < end && out[start] === "-") start++;
  while (end > start && out[end - 1] === "-") end--;
  return out.slice(start, end) || "message";
}

function _safePreviewPath(dir: string, messageId: string, index: number): string {
  return join(dir, `${_safeFilenameToken(messageId)}-${index}.preview.png`);
}

function _cleanupPreviewFile(previewPath: string): void {
  try {
    if (existsSync(previewPath)) unlinkSync(previewPath);
  } catch {
    // best effort
  }
}

async function _renderablePngPathFromImage(
  imageData: string,
  mime: string,
  previewPath: string,
): Promise<string | undefined> {
  if (mime === IMAGE_PREVIEW_MIME) return undefined;

  try {
    const converted = await convertToPng(imageData, mime);
    if (!converted || converted.mimeType !== IMAGE_PREVIEW_MIME || !converted.data) {
      return undefined;
    }

    const previewBytes = Buffer.from(converted.data, "base64");
    if (previewBytes.length === 0 || previewBytes.length > RECEIVED_IMAGE_MAX_BYTES) {
      return undefined;
    }

    try {
      writeFileSync(previewPath, previewBytes, { mode: 0o600 });
      try { chmodSync(previewPath, 0o600); } catch {}
      return previewPath;
    } catch {
      _cleanupPreviewFile(previewPath);
    }
  } catch {
    _cleanupPreviewFile(previewPath);
  }

  return undefined;
}

function _decodeImagePayload(data: string, mime: string): { ok: true; decoded: Buffer; size: number } | { ok: false; reason: string } {
  if (!_imageExtension(mime)) return { ok: false, reason: `unsupported mime: ${mime}` };
  if (data.startsWith("data:")) return { ok: false, reason: "data URI payloads are not supported" };
  if (!isStrictBase64(data)) return { ok: false, reason: "invalid base64 payload" };

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const estimate = (data.length / 4) * 3 - padding;
  if (estimate > RECEIVED_IMAGE_MAX_BYTES) {
    return { ok: false, reason: `image too large (${estimate} bytes)` };
  }

  const decoded = Buffer.from(data, "base64");
  if (decoded.length === 0 || decoded.length > RECEIVED_IMAGE_MAX_BYTES) {
    return { ok: false, reason: `invalid decoded image size (${decoded.length} bytes)` };
  }

  return { ok: true, decoded, size: decoded.length };
}

function _sendReceivedImagePreviewNow(details: ReceivedImageDetails): void {
  const pi = deps().getPi();
  if (!pi) return;
  try {
    pi.sendMessage<ReceivedImageDetails>({
      customType: PI_TETHER_RECEIVED_IMAGE_TYPE,
      content: "",
      display: true,
      details,
    });
  } catch {
    // TUI preview is best-effort; skip on failure.
  }
}

function _shouldDeferReceivedImagePreview(): boolean {
  return deps().isBusy();
}

function _sendReceivedImagePreview(
  details: ReceivedImageDetails,
  delivery: ReceivedImagePreviewDelivery = "immediate",
): void {
  if (delivery === "defer" || _shouldDeferReceivedImagePreview()) {
    _pendingReceivedImagePreviews.push(details);
    return;
  }
  _sendReceivedImagePreviewNow(details);
}

export function _flushPendingReceivedImagePreviews(): void {
  if (_pendingReceivedImagePreviews.length === 0) return;
  const pending = _pendingReceivedImagePreviews.splice(0);
  for (const details of pending) _sendReceivedImagePreviewNow(details);
}

async function _collectReceivedImagePreviews(msg: ClientUserMessage): Promise<ReceivedImageDetails[]> {
  if (!msg.images || msg.images.length === 0) return [];

  const previews: ReceivedImageDetails[] = [];
  const text = typeof msg.text === "string" ? msg.text : "";
  const dir = _imageCacheRootDir();

  for (let i = 0; i < msg.images.length; i += 1) {
    const image = msg.images[i];
    const mime = typeof image?.mime === "string" ? image.mime : "unknown";

    if (!image || typeof image.data !== "string") {
      console.error(`[pi-tether] malformed image in message ${msg.id} index=${i}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime,
        ...(text ? { text } : {}),
        error: "malformed image payload",
        reason: "missing mime/data payload fields",
      });
      continue;
    }

    const decoded = _decodeImagePayload(image.data, image.mime);
    if (!decoded.ok) {
      console.error(`[pi-tether] skipped image id=${msg.id} index=${i}: ${decoded.reason}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        error: "invalid image payload",
        reason: decoded.reason,
      });
      continue;
    }

    const ext = _imageExtension(image.mime);
    if (!ext) {
      console.error(`[pi-tether] unsupported image mime in message ${msg.id} index=${i}: ${image.mime}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        error: "invalid image payload",
        reason: `unsupported mime: ${image.mime}`,
      });
      continue;
    }

    const filename = `${_safeFilenameToken(msg.id)}-${i}.${ext}`;
    const path = join(dir, filename);

    try {
      writeFileSync(path, decoded.decoded, { mode: 0o600 });
      try { chmodSync(path, 0o600); } catch {}

      const previewPath =
        image.mime === IMAGE_PREVIEW_MIME
          ? undefined
          : await _renderablePngPathFromImage(
              image.data,
              image.mime,
              _safePreviewPath(dir, msg.id, i),
            );

      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        size: decoded.size,
        path,
        ...(previewPath ? { previewPath } : {}),
        ...(text ? { text } : {}),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[pi-tether] failed saving image id=${msg.id} index=${i}: ${detail}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        path,
        error: "failed to save image",
        reason: detail,
      });
    }
  }

  return previews;
}

async function _emitReceivedImagePreviews(
  msg: ClientUserMessage,
  delivery: ReceivedImagePreviewDelivery = "immediate",
): Promise<void> {
  const previews = await _collectReceivedImagePreviews(msg);
  for (const preview of previews) _sendReceivedImagePreview(preview, delivery);
}

export function _registerReceivedImageRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<ReceivedImageDetails>(
    PI_TETHER_RECEIVED_IMAGE_TYPE,
    (message, _options, theme) => {
      const details = (message.details ?? {}) as Partial<ReceivedImageDetails>;
      const path = typeof details.path === "string" ? details.path : "";
      const previewPath = typeof details.previewPath === "string" ? details.previewPath : "";
      const mime = typeof details.mime === "string" ? details.mime : "application/octet-stream";
      const inlineImagePath = previewPath.length > 0
        ? previewPath
        : (mime === IMAGE_PREVIEW_MIME ? path : "");
      const size = typeof details.size === "number" ? details.size : undefined;
      const index = typeof details.index === "number" ? details.index : undefined;
      const text = typeof details.text === "string" ? details.text.trim() : "";
      const messageId = typeof details.messageId === "string" ? details.messageId : "unknown";
      const error = typeof details.error === "string" ? details.error : undefined;
      const reason = typeof details.reason === "string" ? details.reason : undefined;

      const label = `📷 Photo from Android (${messageId}${index !== undefined ? ` #${index}` : ""})`;
      const lines = [
        theme.fg("customMessageLabel", label),
        theme.fg("customMessageText", `Saved: ${path || "(not saved)"}`),
      ];
      if (size !== undefined) lines.push(theme.fg("customMessageText", `Size: ${size} bytes`));
      if (mime) lines.push(theme.fg("customMessageText", `MIME: ${mime}`));
      if (error) lines.push(theme.fg("customMessageText", `Error: ${error}`));
      if (reason) lines.push(theme.fg("customMessageText", `Reason: ${reason}`));
      if (text) lines.push(theme.fg("customMessageText", `Text: ${text}`));

      const container = new Container();
      const metadata = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
      metadata.addChild(new Text(lines.join("\n")));
      container.addChild(metadata);

      if (inlineImagePath && !error) {
        try {
          const imageData = readFileSync(inlineImagePath).toString("base64");
          if (imageData.length > 0) {
            const image = new Image(imageData, IMAGE_PREVIEW_MIME, {
              fallbackColor: (str) => theme.fg("customMessageText", str),
            });
            // Keep Kitty image rows out of Box padding/background so pi-tui can
            // preserve the empty reserved rows that make inline images visible.
            container.addChild(image);
          }
        } catch {
          // Keep the metadata-only fallback on any IO/terminal issue.
        }
      }

      return container;
    },
  );
}

function _isReceivedImageContextMessage(message: unknown): boolean {
  return typeof message === "object"
    && message !== null
    && (message as { role?: unknown }).role === "custom"
    && (message as { customType?: unknown }).customType === PI_TETHER_RECEIVED_IMAGE_TYPE;
}

/**
 * Issue #105 — pure-data events must not reach the model.
 *
 * `display: false` only suppresses TUI rendering. Pi still persists the message
 * as a `CustomMessageEntry`, and those DO participate in LLM context, so every
 * relay flap / name collision / pairing was being replayed to the model on
 * every subsequent call ("Relay connected", "Mesh name reassigned: …"). The
 * agent burned tokens on internal telemetry and sometimes reasoned about it as
 * if it were user input.
 *
 * The filter is non-destructive: the entries stay in the session (Cockpit and
 * any other RPC client still read them off the stream), the LLM just never sees
 * them. Keyed on `display === false` rather than a customType allowlist, so any
 * pure-data event we add later is covered by construction. Events meant for the
 * human (`pi-tether:mesh-message`, `pi-tether:mesh-revoked`, …) set
 * `display: true` and pass through untouched.
 */
function _isPureDataContextMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const m = message as { role?: unknown; customType?: unknown; display?: unknown };
  return m.role === "custom"
    && typeof m.customType === "string"
    && m.customType.startsWith("pi-tether:")
    && m.display === false;
}

export function _filterInternalMessagesFromContext<T>(messages: T[] | undefined): T[] {
  return Array.isArray(messages)
    ? messages.filter((message) =>
        !_isReceivedImageContextMessage(message) && !_isPureDataContextMessage(message))
    : [];
}

function _contentFromUserMessage(
  msg: ClientUserMessage,
): Parameters<ExtensionAPI["sendUserMessage"]>[0] {
  return msg.images && msg.images.length > 0
    ? [
        ...msg.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mime })),
        { type: "text" as const, text: msg.text },
      ]
    : msg.text;
}

export function _echoUserMessage(msg: ClientUserMessage, forceSteer = false): void {
  deps().broadcastToActive({
    type: "user_message",
    id: msg.id,
    text: msg.text,
    ...(msg.images && msg.images.length > 0 ? { images: msg.images } : {}),
    ...(forceSteer || msg.streaming_behavior === "steer"
      ? { streaming_behavior: "steer" as const }
      : {}),
  });
}

export async function _deliverImageUserMessage(
  sender: PlainPeerChannel,
  msg: ClientUserMessage,
  shouldSteer: boolean,
): Promise<void> {
  const previewDelivery: ReceivedImagePreviewDelivery =
    shouldSteer || deps().isBusy()
      ? "defer"
      : "immediate";
  const emitPreview = async () => {
    try {
      await _emitReceivedImagePreviews(msg, previewDelivery);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[pi-tether] failed emitting image preview id=${msg.id}: ${detail}`);
    }
  };
  if (previewDelivery === "immediate") {
    await emitPreview();
  } else {
    void emitPreview().finally(() => {
      if (!_shouldDeferReceivedImagePreview()) _flushPendingReceivedImagePreviews();
    });
  }

  const previousTurnId = deps().getCurrentTurnId();
  const seededTurnId = !shouldSteer || deps().getCurrentTurnId() === null;
  if (seededTurnId) deps().setCurrentTurnId(msg.id);

  const wake = deps().wakeAgent(
    _contentFromUserMessage(msg),
    `app user_message id=${msg.id} (+${msg.images?.length ?? 0} image)`,
    "steer",
  );
  if (!wake.ok) {
    if (seededTurnId) deps().setCurrentTurnId(previousTurnId);
    sender.send({
      type: "error",
      code: "internal_error",
      in_reply_to: msg.id,
      message: `Agent rejected incoming message: ${wake.detail}`,
    });
    return;
  }

  if (shouldSteer) deps().trackPendingSteer(msg.id, msg.text);
  _echoUserMessage(msg, shouldSteer);
}
