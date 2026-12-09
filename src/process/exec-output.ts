import { isUtf8 } from "node:buffer";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { expectDefined } from "@openclaw/normalization-core";
import {
  asPositiveFiniteNumber,
  resolveIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import { copyOwnedBuffer, encodeOwnedBuffer } from "../shared/owned-buffer.js";
import { truncateUtf8Suffix } from "../utils/utf8-truncate.js";

export type CommandOutputCaptureMode = "head" | "tail" | "discard";
export type CommandOutputStream = "stdout" | "stderr";
export type CommandOutputCaptureOption =
  | CommandOutputCaptureMode
  | { stdout?: CommandOutputCaptureMode; stderr?: CommandOutputCaptureMode };
export type CommandOutputLimitOption =
  | boolean
  | { stdout?: boolean; stderr?: boolean; combined?: boolean };
export type CommandOutputErrorOption = boolean | { stdout?: boolean; stderr?: boolean };
export type PreserveOutputLine = (line: string, stream: CommandOutputStream) => boolean;

export type CapturedOutputBuffers = {
  chunks: Buffer[];
  bytes: number;
  truncatedBytes: number;
  preservedLines: string[];
  decoder: StringDecoder;
  pendingLine: string;
};
export type CapturedBytes = Pick<CapturedOutputBuffers, "chunks" | "bytes" | "truncatedBytes">;

const DEFAULT_COMMAND_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
export function preservedOutputLineLimits(streamMaxBytes: number, maxLines = 16) {
  return {
    maxPendingLineBytes: Math.min(streamMaxBytes, 8 * 1024),
    maxPreservedOutputLines: Math.max(0, Math.floor(maxLines)),
  };
}

export function createCapturedOutputBuffers(): CapturedOutputBuffers {
  return {
    chunks: [],
    bytes: 0,
    truncatedBytes: 0,
    preservedLines: [],
    decoder: new StringDecoder("utf8"),
    pendingLine: "",
  };
}

export function resolveMaxOutputBytes(
  value: number | { stdout?: number; stderr?: number } | undefined,
  stream: CommandOutputStream,
): number {
  return resolveIntegerOption(
    asPositiveFiniteNumber(typeof value === "number" ? value : value?.[stream]),
    DEFAULT_COMMAND_OUTPUT_MAX_BYTES,
    { min: 1 },
  );
}

export function resolveOutputCapture(
  value: CommandOutputCaptureOption | undefined,
  stream: CommandOutputStream,
): CommandOutputCaptureMode {
  return (typeof value === "string" ? value : value?.[stream]) ?? "tail";
}

export function shouldTerminateOnOutput(
  value: CommandOutputLimitOption | undefined,
  limit: CommandOutputStream | "combined",
): boolean {
  return typeof value === "boolean" ? value : value?.[limit] === true;
}

export function appendCapturedOutput(
  capture: CapturedBytes,
  chunk: Buffer | string,
  maxBytes: number,
  mode: CommandOutputCaptureMode,
): void {
  if (mode === "discard") {
    capture.truncatedBytes += Buffer.byteLength(chunk);
    return;
  }
  const buffer = Buffer.isBuffer(chunk) ? chunk : encodeOwnedBuffer(chunk);
  if (mode === "head") {
    const remaining = Math.max(0, maxBytes - capture.bytes);
    if (remaining > 0) {
      // A clipped prefix must not retain the discarded backing bytes.
      const kept =
        buffer.byteLength > remaining ? copyOwnedBuffer(buffer.subarray(0, remaining)) : buffer;
      capture.chunks.push(kept);
      capture.bytes += kept.byteLength;
    }
    capture.truncatedBytes += Math.max(0, buffer.byteLength - remaining);
    return;
  }
  if (buffer.byteLength >= maxBytes) {
    capture.chunks = [copyOwnedBuffer(buffer.subarray(buffer.byteLength - maxBytes))];
    capture.truncatedBytes += capture.bytes + buffer.byteLength - maxBytes;
    capture.bytes = maxBytes;
    return;
  }

  capture.chunks.push(buffer);
  capture.bytes += buffer.byteLength;
  while (capture.bytes > maxBytes && capture.chunks.length > 0) {
    const first = expectDefined(capture.chunks[0], "chunks entry at 0");
    const overflow = capture.bytes - maxBytes;
    if (first.byteLength <= overflow) {
      capture.chunks.shift();
      capture.bytes -= first.byteLength;
      capture.truncatedBytes += first.byteLength;
    } else {
      capture.chunks[0] = copyOwnedBuffer(first.subarray(overflow));
      capture.bytes -= overflow;
      capture.truncatedBytes += overflow;
    }
  }
}

function trimTruncatedUtf8Boundary(
  buffer: Buffer,
  mode: CommandOutputCaptureMode,
  truncatedBytes: number,
  forceUtf8: boolean,
): Buffer {
  if (truncatedBytes === 0 || buffer.length === 0 || (process.platform === "win32" && !forceUtf8)) {
    return buffer;
  }
  if (mode === "tail") {
    let start = 0;
    while (start < buffer.length && (expectDefined(buffer[start], "buffer byte") & 0xc0) === 0x80) {
      start += 1;
    }
    return buffer.subarray(start);
  }
  // A UTF-8 code point is at most four bytes. Keep the original buffer when
  // no boundary yields a valid prefix, including malformed interior output.
  for (let removed = 0; removed <= 3 && removed <= buffer.length; removed += 1) {
    const end = buffer.length - removed;
    if (isUtf8(buffer.subarray(0, end))) {
      return buffer.subarray(0, end);
    }
  }
  return buffer;
}

export function finalizeCapturedOutput(
  capture: CapturedOutputBuffers,
  mode: CommandOutputCaptureMode,
  forceUtf8 = false,
): Buffer {
  const buffered = Buffer.concat(capture.chunks, capture.bytes);
  const trimmed = trimTruncatedUtf8Boundary(buffered, mode, capture.truncatedBytes, forceUtf8);
  capture.truncatedBytes += buffered.byteLength - trimmed.byteLength;
  return trimmed;
}

export function appendPreservedOutputLines(params: {
  capture: CapturedOutputBuffers;
  chunk: Buffer | string;
  stream: CommandOutputStream;
  preserveOutputLine?: PreserveOutputLine;
  maxPreservedOutputLines: number;
  maxPendingLineBytes: number;
}): void {
  const { capture, maxPreservedOutputLines, preserveOutputLine } = params;
  // The command's quota is fixed, so later text cannot reach a full preserved result.
  if (!preserveOutputLine || capture.preservedLines.length >= maxPreservedOutputLines) {
    return;
  }
  const text = Buffer.isBuffer(params.chunk) ? capture.decoder.write(params.chunk) : params.chunk;
  if (!text) {
    return;
  }
  const lines = (capture.pendingLine + text).split(/\r?\n/);
  capture.pendingLine = truncateUtf8Suffix(lines.pop() ?? "", params.maxPendingLineBytes);
  for (const line of lines) {
    if (
      capture.preservedLines.length < maxPreservedOutputLines &&
      preserveOutputLine(line, params.stream)
    ) {
      capture.preservedLines.push(line);
    }
  }
}

export function flushPreservedOutputLine(params: {
  capture: CapturedOutputBuffers;
  stream: CommandOutputStream;
  preserveOutputLine?: PreserveOutputLine;
  maxPreservedOutputLines: number;
  maxPendingLineBytes: number;
}): void {
  const { capture, maxPreservedOutputLines, preserveOutputLine } = params;
  if (!preserveOutputLine || maxPreservedOutputLines <= 0) {
    return;
  }
  const trailing = truncateUtf8Suffix(
    capture.pendingLine + capture.decoder.end(),
    params.maxPendingLineBytes,
  );
  capture.pendingLine = "";
  if (
    trailing &&
    capture.preservedLines.length < maxPreservedOutputLines &&
    preserveOutputLine(trailing, params.stream)
  ) {
    capture.preservedLines.push(trailing);
  }
}
