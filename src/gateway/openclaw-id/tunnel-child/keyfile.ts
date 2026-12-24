import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../../../infra/errno.js";
import { KeyedAsyncQueue } from "../../../plugin-sdk/keyed-async-queue.js";

const KEY_BYTES = 32;
const keyFiles = new KeyedAsyncQueue();
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class KeyFileRefusedError extends Error {
  constructor(
    message: string,
    /** What to do about it, without the file's path. */
    readonly guidance: string,
  ) {
    super(message);
  }
}

export type BoundKeyRefusal = "keys_missing" | "key_mismatch";

export function stagedKeyPath(file: string): string {
  return `${file}.next`;
}

export async function loadKeyFile(file: string): Promise<Buffer | undefined> {
  const stat = await fs.stat(file).catch(ignoreMissingPath);
  if (!stat) {
    return undefined;
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new KeyFileRefusedError(
      `${file} must not be group- or world-accessible`,
      "Other users on the Gateway computer can access the OpenClaw ID connection key. Let only the Gateway's user read it, then restart the Gateway.",
    );
  }
  const key = await fs.readFile(file);
  if (key.length !== KEY_BYTES) {
    throw new KeyFileRefusedError(
      `${file} is not a ${KEY_BYTES}-byte key`,
      "The OpenClaw ID connection key is damaged. Restore it from a backup, then restart the Gateway.",
    );
  }
  return key;
}

async function createKeyFile(file: string): Promise<Buffer> {
  const key = randomBytes(KEY_BYTES);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, key, { mode: 0o600, flag: "wx" });
  await fs.rename(tmp, file);
  return key;
}

export function loadOrCreateEndpointKey(file: string): Promise<{ key: Buffer; created: boolean }> {
  return keyFiles.enqueue(path.resolve(path.dirname(file)), async () => {
    const key = await loadKeyFile(file);
    return key ? { key, created: false } : { key: await createKeyFile(file), created: true };
  });
}

export function ed25519PublicKeyHex(seed: Buffer): string {
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  try {
    const jwk = createPublicKey(
      createPrivateKey({ key: der, format: "der", type: "pkcs8" }),
    ).export({ format: "jwk" });
    return Buffer.from(jwk.x ?? "", "base64url").toString("hex");
  } finally {
    der.fill(0);
  }
}

export function loadBoundKey(
  file: string,
  expectedHex: string,
  promote = true,
): Promise<{ key: Buffer; promoted: boolean } | { refused: BoundKeyRefusal }> {
  return keyFiles.enqueue(path.resolve(path.dirname(file)), async () => {
    const staged = stagedKeyPath(file);
    const current = await loadKeyFile(file);
    if (current && ed25519PublicKeyHex(current) === expectedHex) {
      return { key: current, promoted: false };
    }
    current?.fill(0);
    const next = await loadKeyFile(staged);
    if (next && ed25519PublicKeyHex(next) === expectedHex) {
      if (promote) {
        await fs.rename(staged, file);
      }
      return { key: next, promoted: promote };
    }
    next?.fill(0);
    return { refused: current ? "key_mismatch" : "keys_missing" };
  });
}

export function logFingerprint(hexId: string): string {
  const raw = /^[0-9a-f]{64}$/.test(hexId) ? Buffer.from(hexId, "hex") : Buffer.from(hexId);
  return `fp:${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}
