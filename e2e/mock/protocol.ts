import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Wire helpers — encodings copied from the ground-truth sources:
 *  - relay hello/auth: STANDARD base64 w/ padding (relay/src/auth/challenge.rs
 *    decodes pubkey+sig+nonce with `general_purpose::STANDARD`).
 *  - outer envelope: {peer, room, ct}; ct = base64 of the inner JSON bytes
 *    (relay/src/protocol/outer.rs, app/lib/data/transport/ws_transport.dart).
 *  - storage epk: base64url WITHOUT padding (pi-extension/src/pairing/qr.ts:81
 *    `Buffer.from(pk).toString("base64url")` → app/lib/pairing/storage.dart key
 *    `dev.pitether.peers:<remoteEpk>`).
 *  - room_id: pi-extension/src/rooms.ts roomIdForCwd =
 *    sha256(realpath(cwd)).base64url.slice(0,12).
 */

/** An inner message as it travels inside `ct` — loose by design; the mock
 *  records and dispatches on `type` without a full schema. */
export interface Inner {
  type: string;
  [key: string]: unknown;
}

export function roomIdForCwd(cwd: string): string {
  let target: string;
  try {
    target = fs.realpathSync(cwd);
  } catch {
    target = cwd;
  }
  return crypto.createHash("sha256").update(target).digest("base64url").slice(0, 12);
}

export function epkUrlSafeNoPad(pub32: Buffer): string {
  return pub32.toString("base64url");
}

export function encodeCt(inner: Inner): string {
  return Buffer.from(JSON.stringify(inner), "utf8").toString("base64");
}

/** Decode `ct` — standard or url-safe, padding defensively (mirrors
 *  ws_transport.dart `_b64Decode`). */
export function decodeCt(s: string): Inner | null {
  const pad = (4 - (s.length % 4)) % 4;
  const padded = s + "=".repeat(pad);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(padded, "base64");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (parsed !== null && typeof parsed === "object" && typeof (parsed as Inner).type === "string") {
      return parsed as Inner;
    }
    return null;
  } catch {
    return null;
  }
}
