import { kMaxLength } from "node:buffer";
import {
  constants as zlibConstants,
  createDeflateRaw,
  createInflateRaw,
  deflateRawSync,
  inflateRawSync,
} from "node:zlib";
import type { WebSocket } from "ws";
import { copyOwnedBuffer } from "../../shared/owned-buffer.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import { SerializedGatewayFrame } from "../serialized-json.js";
import { gatewayReceiver } from "./ws-receiver.js";

/**
 * Peers that negotiate permessage-deflate (browsers, ws, Foundation, OkHttp) get
 * frames from the threshold up compressed; others are unaffected. No context
 * takeover in either direction keeps every message independent, which the
 * shared codec below relies on.
 */
export const GATEWAY_PER_MESSAGE_DEFLATE = {
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  threshold: 1024,
};

type ZlibCallback = (error: Error | null, result?: Buffer) => void;
type PerMessageDeflateCodec = {
  params: Record<string, unknown>;
  compress(data: Buffer | string, fin: boolean, callback: ZlibCallback): void;
  decompress(data: Buffer, fin: boolean, callback: ZlibCallback): void;
};

const TRAILER = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const EMPTY = Buffer.alloc(0);
const Z_SYNC_FLUSH = zlibConstants.Z_SYNC_FLUSH;
const DEFLATE_LEVEL = 1;
const MIN_OUTPUT_CHUNK_BYTES = 1024;
const MAX_OUTPUT_CHUNK_BYTES = 64 * 1024;
const DEFLATE_PAGE_BYTES = 4096;
let unwrittenDeflatePage = EMPTY;
let deflateWorkspace: Buffer<ArrayBuffer> | undefined;

// SAFETY: node:zlib's sync helpers pass ArrayBufferViews to _handle.writeSync
// and read [availOutAfter, availInAfter] from _writeState.
type NativeZlibStream = {
  readonly destroyed: boolean;
  _handle?: {
    writeSync?: (
      flush: number,
      input: Uint8Array,
      inputOffset: number,
      inputLength: number,
      output: Buffer,
      outputOffset: number,
      outputLength: number,
    ) => void;
  } | null;
  _writeState?: Uint32Array;
  reset(): void;
  close(): void;
  on(event: "error", listener: () => void): unknown;
};

/**
 * Share a zlib context per thread and codec options to avoid per-socket native
 * heap fragmentation. No context takeover allows a reset after each message.
 * Return null when Node's synchronous handle is unavailable.
 */
function sharedZlib(open: () => NativeZlibStream, deflating = false) {
  let stream: NativeZlibStream | undefined;
  return (input: Uint8Array, maxOutputLength: number, retained?: "segment"): Buffer[] | null => {
    if (!stream) {
      stream = open();
      // Failures surface through `destroyed`; the deferred error event needs a listener.
      stream.on("error", () => {});
    }
    const handle = stream["_handle"];
    const state = stream["_writeState"];
    if (typeof handle?.writeSync !== "function" || !(state instanceof Uint32Array)) {
      return null;
    }
    const chunkBytes = Math.min(
      MAX_OUTPUT_CHUNK_BYTES,
      Math.max(MIN_OUTPUT_CHUNK_BYTES, input.length * 2),
    );
    const packed = deflating && !retained && chunkBytes <= DEFLATE_PAGE_BYTES;
    const parts: Buffer[] = [];
    let total = 0;
    let offset = 0;
    let pending = input.length;
    try {
      do {
        const output = packed
          ? unwrittenDeflatePage.length >= chunkBytes
            ? unwrittenDeflatePage
            : Buffer.allocUnsafeSlow(DEFLATE_PAGE_BYTES)
          : deflating
            ? (deflateWorkspace ??= Buffer.allocUnsafe(MAX_OUTPUT_CHUNK_BYTES))
            : Buffer.allocUnsafe(chunkBytes);
        handle.writeSync(Z_SYNC_FLUSH, input, offset, pending, output, 0, chunkBytes);
        if (stream.destroyed) {
          throw new Error("zlib stream failed");
        }
        const produced = chunkBytes - state[0]!;
        total += produced;
        if (total > maxOutputLength) {
          throw new RangeError("Max payload size exceeded");
        }
        // Queued frames share disjoint page ranges. Workspace chunks are transferred whole or copied.
        if (packed) {
          unwrittenDeflatePage = output.subarray(produced);
        } else if (output === deflateWorkspace && produced === output.length) {
          deflateWorkspace = undefined;
        }
        const part = output.subarray(0, produced);
        parts.push(output === deflateWorkspace ? copyOwnedBuffer(part) : part);
        offset += pending - state[1]!;
        pending = state[1]!;
      } while (state[0] === 0);
      stream.reset();
    } catch (error) {
      stream.close();
      stream = undefined;
      throw error;
    }
    return parts;
  };
}

const inflateShared = sharedZlib(() => createInflateRaw());
const deflateShared = new Map<string, ReturnType<typeof sharedZlib>>();
type DeflatedPrefix = {
  next?: WeakMap<Uint8Array, DeflatedPrefix>;
  windows?: Map<number, Buffer[]>;
};
const deflatedPrefixes: DeflatedPrefix = {};

function prefixWindows(segments: readonly Uint8Array[]) {
  let prefix = deflatedPrefixes;
  for (const bytes of segments) {
    const next = (prefix.next ??= new WeakMap<Uint8Array, DeflatedPrefix>());
    let child = next.get(bytes);
    if (!child) {
      child = {};
      next.set(bytes, child);
    }
    prefix = child;
  }
  return (prefix.windows ??= new Map<number, Buffer[]>());
}

const deflatedSegments = new WeakMap<Uint8Array, Map<number, Buffer[]>>();
// Immutable frame identity owns the result; negotiated windows cannot share back-references.
const deflatedFrames = new WeakMap<
  SerializedGatewayFrame,
  Map<number, Buffer | SerializedGatewayFrame>
>();

function ownDeflatedSegment(bytes: Buffer): Buffer {
  return bytes.buffer.byteLength === bytes.byteLength ? bytes : copyOwnedBuffer(bytes);
}

/** Register immutable worker output with its sync-flush trailer, reusing exact backing. */
export function registerDeflatedSegment(bytes: Uint8Array, deflated: Uint8Array): void {
  if (bytes.byteLength < GATEWAY_PER_MESSAGE_DEFLATE.threshold) {
    return;
  }
  const windows = getOrCreateWeakOwnerMap(deflatedSegments, bytes);
  const output = Buffer.from(deflated.buffer, deflated.byteOffset, deflated.byteLength);
  windows.set(15, [ownDeflatedSegment(output)]);
}

function isPerMessageDeflateCodec(value: unknown): value is PerMessageDeflateCodec {
  return (
    typeof value === "object" &&
    value !== null &&
    "compress" in value &&
    typeof value.compress === "function" &&
    "decompress" in value &&
    typeof value.decompress === "function" &&
    "params" in value &&
    typeof value.params === "object" &&
    value.params !== null
  );
}

/**
 * Replaces ws's streaming zlib path on a negotiated connection with synchronous
 * compression and shared segment reuse. ws's streams need a threadpool round trip, and so a
 * busy event-loop turn, per call and per 16 KiB of output while the socket
 * stops parsing or sending; inline level-1 zlib costs about 3 ms per MiB
 * deflated and less inflated. Returns undefined when the peer negotiated
 * compression but the ws extension no longer has the expected shape; ws then
 * keeps its slower path.
 */
export function installGatewayDeflateCodec(socket: WebSocket):
  | {
      acceptsDeflatedSegments: boolean;
      compress: (
        frame: Buffer | SerializedGatewayFrame,
      ) => Buffer | SerializedGatewayFrame | undefined;
    }
  | undefined {
  // SAFETY: ws owns the negotiated extension; validate its shape before replacing methods.
  const codec = (socket as WebSocket & { _extensions?: Record<string, unknown> })["_extensions"]?.[
    "permessage-deflate"
  ];
  if (codec === undefined) {
    return {
      acceptsDeflatedSegments: false,
      compress: () => undefined,
    };
  }
  const receiver = gatewayReceiver(socket);
  if (
    !receiver ||
    !isPerMessageDeflateCodec(codec) ||
    codec.params.client_no_context_takeover !== true ||
    codec.params.server_no_context_takeover !== true
  ) {
    return undefined;
  }
  const streamDecompress = codec.decompress.bind(codec);
  // Never call back synchronously: ws would re-enter its frame loop. Admitted
  // operators parse a whole burst in one turn; other receivers yield one turn
  // per message, matching uncompressed delivery.
  const deliver = (callback: ZlibCallback, result: Buffer) => {
    if (receiver["_allowSynchronousEvents"] === true) {
      process.nextTick(callback, null, result);
    } else {
      setImmediate(callback, null, result);
    }
  };

  let inbound: Buffer[] = [];
  codec.decompress = (data, fin, callback) => {
    // Empty continuation frames must not consume memory outside the byte limit.
    if (data.length > 0) {
      inbound.push(data);
    }
    if (!fin) {
      deliver(callback, EMPTY);
      return;
    }
    const input = Buffer.concat([...inbound, TRAILER]);
    inbound = [];
    // ws treats 0 as unlimited; the limit bounds the inflated size.
    const maxOutputLength = receiver["_maxPayload"] || kMaxLength;
    let output: Buffer;
    try {
      const parts = inflateShared(input, maxOutputLength);
      output = parts
        ? parts.length === 1
          ? parts[0]!
          : Buffer.concat(parts)
        : inflateRawSync(input, { finishFlush: Z_SYNC_FLUSH, maxOutputLength });
    } catch {
      // ws's own path reproduces its canonical error and close code (1007/1009).
      streamDecompress(input.subarray(0, -TRAILER.length), true, callback);
      return;
    }
    deliver(callback, output);
  };

  // Peers may cap the server window; farther back-references would break their inflater.
  const windowBits =
    typeof codec.params.server_max_window_bits === "number"
      ? codec.params.server_max_window_bits
      : zlibConstants.Z_DEFAULT_WINDOWBITS;
  const compressorFor = (memLevel: number) => {
    const options = { finishFlush: Z_SYNC_FLUSH, level: DEFLATE_LEVEL, windowBits, memLevel };
    const key = `${windowBits}:${memLevel}`;
    let deflate = deflateShared.get(key);
    if (!deflate) {
      deflate = sharedZlib(() => createDeflateRaw(options), true);
      deflateShared.set(key, deflate);
    }
    return (input: Uint8Array, retained?: "segment"): Buffer[] => {
      const parts = deflate(input, kMaxLength, retained);
      if (parts) {
        return parts;
      }
      const output = deflateRawSync(input, options);
      return [retained ? ownDeflatedSegment(output) : output];
    };
  };
  // Small envelopes need less hash-table clearing; large payloads retain zlib's default tables.
  const compressSmall = compressorFor(5);
  const compressLarge = compressorFor(8);
  const compress = (
    frame: Buffer | SerializedGatewayFrame,
  ): Buffer | SerializedGatewayFrame | undefined => {
    const { threshold } = GATEWAY_PER_MESSAGE_DEFLATE;
    if (frame.byteLength < threshold) {
      return undefined;
    }
    const frames =
      frame instanceof SerializedGatewayFrame
        ? getOrCreateWeakOwnerMap(deflatedFrames, frame)
        : undefined;
    const cached = frames?.get(windowBits);
    if (cached) {
      return cached;
    }
    const segments = frame instanceof SerializedGatewayFrame ? frame.segments : undefined;
    const pieces: Buffer[] = [];
    if (segments?.some((bytes) => bytes.byteLength >= threshold)) {
      let small: Uint8Array[] = [];
      const flushSmall = () => {
        if (small.length > 0) {
          const windows = pieces.length === 0 ? prefixWindows(small) : undefined;
          let output = windows?.get(windowBits);
          if (!output) {
            const input = small.length === 1 ? small[0]! : Buffer.concat(small);
            output = (input.length < threshold ? compressSmall : compressLarge)(input);
            windows?.set(windowBits, output);
          }
          pieces.push(...output);
          small = [];
        }
      };
      for (const bytes of segments) {
        if (bytes.byteLength < threshold) {
          small.push(bytes);
          continue;
        }
        flushSmall();
        const windows = getOrCreateWeakOwnerMap(deflatedSegments, bytes);
        let piece = windows.get(windowBits);
        if (!piece) {
          piece = compressLarge(bytes, "segment");
          windows.set(windowBits, piece);
        }
        pieces.push(...piece);
      }
      flushSmall();
    } else {
      pieces.push(
        ...compressLarge(frame instanceof SerializedGatewayFrame ? frame.toBuffer() : frame),
      );
    }
    // Keep interior flush boundaries; the final trailer can span output chunks.
    let trailer = TRAILER.length;
    while (trailer > 0) {
      const last = pieces.pop()!;
      const retained = Math.max(0, last.length - trailer);
      trailer -= last.length - retained;
      if (retained > 0) {
        pieces.push(last.subarray(0, retained));
      }
    }
    const result = pieces.length === 1 ? pieces[0]! : new SerializedGatewayFrame(pieces);
    frames?.set(windowBits, result);
    return result;
  };
  return {
    acceptsDeflatedSegments: windowBits === zlibConstants.Z_DEFAULT_WINDOWBITS,
    compress,
  };
}
