import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import { looksLikeSecretSentinel } from "../sentinel.js";
import { SecretEgressSubstitutionError } from "./stream-substitution.js";

export const WEBSOCKET_AUTH_HEADER = "openclaw-websocket-auth";
export const MAX_AUTH_BYTES = 16 * 1024;
const MAX_AUTH_FRAMES = 64;

export function acceptsWebSocketAuth(request: IncomingHttpHeaders, response: IncomingHttpHeaders) {
  const key = request["sec-websocket-key"];
  const protocol = response["sec-websocket-protocol"];
  if (
    typeof key !== "string" ||
    !/^[+/0-9A-Za-z]{22}==$/u.test(key) ||
    response["sec-websocket-extensions"] !== undefined ||
    (protocol !== undefined &&
      !request["sec-websocket-protocol"]?.split(",").some((item) => item.trim() === protocol))
  ) {
    return false;
  }
  const accept = createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  return response["sec-websocket-accept"] === accept;
}

function invalid(): never {
  throw new SecretEgressSubstitutionError("invalid-websocket-auth");
}

function mask(payload: Buffer, key: Buffer) {
  for (let i = 0; i < payload.length; i++) {
    payload[i] = payload[i]! ^ key[i % 4]!;
  }
}

function textFrame(payload: Buffer): Buffer {
  if (payload.length > MAX_AUTH_BYTES) {
    invalid();
  }
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = 0x81;
  header[1] = 0x80 | Math.min(126, payload.length);
  if (header.length === 4) {
    header.writeUInt16BE(payload.length, 2);
  }
  const key = randomBytes(4);
  mask(payload, key);
  return Buffer.concat([header, key, payload]);
}

function authenticate(
  payload: Buffer,
  field: string,
  resolve: (sentinel: string) => string | undefined,
): Buffer {
  if (!isUtf8(payload)) {
    invalid();
  }
  const auth: unknown = JSON.parse(payload.toString());
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    invalid();
  }
  const entries = Object.entries(auth);
  const sentinel: unknown = entries.find(([key]) => key === field)?.[1];
  if (
    typeof sentinel !== "string" ||
    !looksLikeSecretSentinel(sentinel) ||
    entries.some(([, value]) => typeof value !== "string")
  ) {
    invalid();
  }
  const secret = resolve(sentinel);
  if (secret === undefined) {
    throw new SecretEgressSubstitutionError("unresolved-sentinel");
  }
  return textFrame(Buffer.from(JSON.stringify({ ...auth, [field]: secret })));
}

function readFrame(wire: Buffer, offset: number, continuation: boolean) {
  if (wire.length - offset < 2) {
    return;
  }
  const first = wire[offset]!;
  const second = wire[offset + 1]!;
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const size = second & 0x7f;
  if ((first & 0x70) !== 0 || !(second & 0x80) || size === 127) {
    invalid();
  }
  if (opcode >= 8) {
    if (!fin || size > 125 || opcode > 10 || (opcode === 8 && size === 1)) {
      invalid();
    }
  } else if (opcode !== (continuation ? 0 : 1)) {
    invalid();
  }
  if (size === 126 && wire.length - offset < 4) {
    return;
  }
  const bytes = size === 126 ? wire.readUInt16BE(offset + 2) : size;
  const start = offset + (size === 126 ? 8 : 6);
  const end = start + bytes;
  if ((size === 126 && bytes < 126) || end > MAX_AUTH_BYTES) {
    invalid();
  }
  return end <= wire.length ? { fin, opcode, start, end } : undefined;
}

export function createWebSocketAuthWriter(params: {
  upstream: Writable;
  field: string;
  isActive: () => boolean;
  resolveSentinel: (sentinel: string) => string | undefined;
  onForwarded: () => void;
  release: () => void;
}) {
  const { upstream } = params;
  let wire: Buffer | undefined = Buffer.alloc(MAX_AUTH_BYTES);
  const fragments: Buffer[] = [];
  let length = 0;
  let offset = 0;
  let frames = 0;
  let closing = false;
  const finish = () => {
    if (wire) {
      clearTimeout(timer);
      wire = undefined;
      fragments.length = 0;
      params.release();
    }
  };
  const writer = new Writable({
    final(callback) {
      upstream.end(callback);
    },
    write(chunk: Buffer, _encoding, callback) {
      if (closing) {
        callback();
        return;
      }
      if (!wire) {
        upstream.write(chunk, callback);
        return;
      }
      try {
        const chunkStart = length;
        length += chunk.copy(wire, length);
        const received = wire.subarray(0, length);
        for (;;) {
          const frame = readFrame(received, offset, fragments.length > 0);
          if (!frame) {
            break;
          }
          frames++;
          if (frames > MAX_AUTH_FRAMES) {
            invalid();
          }
          const { fin, opcode, start, end } = frame;
          if (opcode >= 8) {
            upstream.write(received.subarray(offset, end));
            offset = end;
            if (opcode === 8) {
              closing = true;
              finish();
              callback();
              return;
            }
            continue;
          }
          const part = received.subarray(start, end);
          mask(part, received.subarray(start - 4, start));
          fragments.push(part);
          offset = end;
          if (fin) {
            const output = authenticate(
              Buffer.concat(fragments),
              params.field,
              params.resolveSentinel,
            );
            if (!params.isActive()) {
              invalid();
            }
            upstream.write(output, (error) => {
              if (error || writer.destroyed || !params.isActive()) {
                callback(new SecretEgressSubstitutionError("upstream-error"));
                return;
              }
              params.onForwarded();
              finish();
              const tail = chunk.subarray(end - chunkStart);
              if (tail.length) {
                upstream.write(tail, callback);
              } else {
                callback();
              }
            });
            return;
          }
        }
        if (length === MAX_AUTH_BYTES || frames >= MAX_AUTH_FRAMES) {
          invalid();
        }
        callback();
      } catch (error) {
        callback(
          error instanceof SecretEgressSubstitutionError
            ? error
            : new SecretEgressSubstitutionError("invalid-websocket-auth"),
        );
      }
    },
  });
  const timer = setTimeout(
    () => writer.destroy(new SecretEgressSubstitutionError("request-timeout")),
    30_000,
  );
  timer.unref();
  writer.once("close", finish);
  return writer;
}
