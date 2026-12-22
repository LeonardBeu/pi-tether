import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Mock Pi-extension Ed25519 identity. Persisted in e2e/.tmp so manual runs
 * and Playwright runs share the same pubkey (tests read it via GET /state,
 * so the file is an optimisation, not a contract).
 */

const FILE = path.resolve(import.meta.dirname, "../.tmp/mock-identity.json");

export interface MockIdentity {
  /** 32 raw bytes. */
  pub: Buffer;
  /** 32 raw bytes (ed25519 seed). */
  seed: Buffer;
}

export function loadOrCreateIdentity(): MockIdentity {
  if (fs.existsSync(FILE)) {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8")) as { pub: string; seed: string };
    return { pub: Buffer.from(j.pub, "base64"), seed: Buffer.from(j.seed, "base64") };
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub = (publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32);
  const seed = (privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).subarray(-32);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ pub: pub.toString("base64"), seed: seed.toString("base64") }));
  return { pub, seed };
}

/** Wrap a raw 32-byte ed25519 seed into a PKCS#8 DER KeyObject (Node has no
 *  raw-seed import for ed25519). */
export function privateKeyFromSeed(seed: Buffer): crypto.KeyObject {
  const der = Buffer.concat([
    Buffer.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]),
    seed,
  ]);
  return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}
