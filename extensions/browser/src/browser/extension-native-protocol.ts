import os from "node:os";
import { hasExactKeys, parseStrictJsonObject } from "../../chrome-extension/modules/strict-json.js";

const BROWSER_NATIVE_REQUEST_MAX_BYTES = 4 * 1024;
const BROWSER_NATIVE_RESPONSE_MAX_BYTES = 1024 * 1024;
const NONCE_PATTERN = /^[A-Za-z0-9_-]+$/;

type BrowserNativeFailureCode =
  | "invalid_frame"
  | "invalid_utf8"
  | "invalid_request"
  | "origin_forbidden"
  | "manifest_invalid"
  | "manual_required"
  | "pairing_unavailable"
  | "relay_unavailable";
export type BrowserNativeRelayEnsureStatus = "spawned" | "running" | "skipped";
type BrowserNativeBootstrapRequest =
  | { v: 1; op: "bootstrap"; nonce: string; authVersion?: 3 }
  | { v: 1; op: "ensure_relay"; nonce: string; relayPort: number };
export type BrowserNativeBootstrapResponse =
  | { v: 1; ok: true; nonce: string; pairingString: string }
  | { v: 1; ok: true; nonce: string; relay: BrowserNativeRelayEnsureStatus }
  | { v: 1; ok: false; code: BrowserNativeFailureCode };

function readNativeUint32(buffer: Buffer): number {
  return os.endianness() === "LE" ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
}

function writeNativeUint32(buffer: Buffer, value: number): void {
  if (os.endianness() === "LE") {
    buffer.writeUInt32LE(value, 0);
  } else {
    buffer.writeUInt32BE(value, 0);
  }
}

function isCanonicalNonce(value: unknown): value is string {
  if (typeof value !== "string" || !NONCE_PATTERN.test(value)) {
    return false;
  }
  const bytes = Buffer.from(value, "base64url");
  return bytes.length >= 16 && bytes.length <= 32 && bytes.toString("base64url") === value;
}

/** Strictly validate one decoded native bootstrap request. */
function parseBrowserNativeRequest(raw: string): BrowserNativeBootstrapRequest | null {
  const record = parseStrictJsonObject(raw);
  if (record?.v !== 1 || !isCanonicalNonce(record.nonce)) {
    return null;
  }
  const expected =
    record.op === "ensure_relay"
      ? ["v", "op", "nonce", "relayPort"]
      : record.authVersion === 3
        ? ["v", "op", "nonce", "authVersion"]
        : ["v", "op", "nonce"];
  if (!hasExactKeys(record, expected)) {
    return null;
  }
  if (record.op === "bootstrap") {
    return {
      v: 1,
      op: "bootstrap",
      nonce: record.nonce,
      ...(record.authVersion === 3 ? { authVersion: 3 as const } : {}),
    };
  }
  return record.op === "ensure_relay" &&
    typeof record.relayPort === "number" &&
    Number.isInteger(record.relayPort) &&
    record.relayPort >= 1 &&
    record.relayPort <= 65_535
    ? { v: 1, op: "ensure_relay", nonce: record.nonce, relayPort: record.relayPort }
    : null;
}

export function decodeBrowserNativeFrame(
  frame: Buffer,
):
  | { ok: true; request: BrowserNativeBootstrapRequest }
  | { ok: false; code: BrowserNativeFailureCode } {
  if (frame.length < 4) {
    return { ok: false, code: "invalid_frame" };
  }
  const length = readNativeUint32(frame);
  if (length === 0 || length > BROWSER_NATIVE_REQUEST_MAX_BYTES || frame.length !== length + 4) {
    return { ok: false, code: "invalid_frame" };
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4));
  } catch {
    return { ok: false, code: "invalid_utf8" };
  }
  const request = parseBrowserNativeRequest(raw);
  return request ? { ok: true, request } : { ok: false, code: "invalid_request" };
}

/** Read exactly one small frame without allocating from an untrusted length. */
export async function readBrowserNativeFrame(input: AsyncIterable<Buffer>): Promise<Buffer> {
  let buffered = Buffer.alloc(0);
  let expected = 4;
  for await (const chunk of input) {
    if (buffered.length + chunk.length > BROWSER_NATIVE_REQUEST_MAX_BYTES + 4) {
      throw new Error("invalid_frame");
    }
    buffered = Buffer.concat([buffered, chunk], buffered.length + chunk.length);
    if (expected === 4 && buffered.length >= 4) {
      const length = readNativeUint32(buffered);
      if (length === 0 || length > BROWSER_NATIVE_REQUEST_MAX_BYTES) {
        throw new Error("invalid_frame");
      }
      expected = length + 4;
    }
    if (buffered.length >= expected) {
      if (buffered.length !== expected) {
        throw new Error("invalid_frame");
      }
      return buffered;
    }
  }
  throw new Error("invalid_frame");
}

export function encodeBrowserNativeResponse(response: BrowserNativeBootstrapResponse): Buffer {
  const payload = Buffer.from(JSON.stringify(response), "utf8");
  if (payload.length >= BROWSER_NATIVE_RESPONSE_MAX_BYTES) {
    throw new Error("native response exceeds Chrome's 1 MiB limit");
  }
  const frame = Buffer.allocUnsafe(payload.length + 4);
  writeNativeUint32(frame, payload.length);
  payload.copy(frame, 4);
  return frame;
}
