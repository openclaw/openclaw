import type {
  AssistantMessage,
  Model,
  ModelRequestHeaders,
  ProviderResponse,
  StreamOptions,
  Usage,
} from "@openclaw/llm-core";
import { asNonArrayRecord, asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../../../retry/src/index.js";
import { getAiTransportHost } from "../host.js";
import {
  appendAssistantMessageDiagnostic,
  createAssistantMessageDiagnostic,
  projectDiagnosticValue,
} from "../utils/diagnostics.js";
import { createAssistantMessageEventStream } from "../utils/event-stream.js";
import { shortHash } from "../utils/hash.js";
import { headersToRecord } from "../utils/headers.js";
import { repairJson } from "../utils/json-parse.js";
import {
  LOCAL_SERVICE_ERROR_CODE,
  projectProviderError,
  readTransportDiagnosticLabel,
  type ProviderErrorProjection,
} from "../utils/provider-error.js";
import { isTransientNetworkError } from "../utils/retryable-network-errors.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import { createZeroUsage } from "../utils/usage.js";
import { parseJsonObjectPreservingUnsafeIntegers } from "./json-unsafe-integers.js";

/** A single synchronous scanner per stream; undefined requests the next reader result. */
export function* decodeSseFrames(limit?: {
  max: number;
  unit: "characters" | "bytes";
  message: string;
}): Generator<
  { frame: string; terminated: boolean } | undefined,
  void,
  ReadableStreamReadResult<Uint8Array>
> {
  const decoder = new TextDecoder();
  const streaming = { stream: true };
  const parts: string[] = [];
  let partsLength = 0;
  let tail = "";
  const lengthOf =
    limit?.unit === "bytes"
      ? (text: string) => Buffer.byteLength(text, "utf8")
      : (text: string) => text.length;
  const assertWithinLimit = (length: number) => {
    if (limit && length > limit.max) {
      throw new Error(limit.message);
    }
  };
  for (;;) {
    const { done, value } = yield undefined;
    const buffer = tail + decoder.decode(value, done ? undefined : streaming);
    let start = 0;
    let cr = buffer.indexOf("\r");
    let lf = buffer.indexOf("\n");
    for (;;) {
      let frameEnd = buffer.length;
      let boundaryEnd = -1;
      let previousStart = -1;
      let previousEnd = -1;
      while (cr >= 0 || lf >= 0) {
        const next = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
        // Consume CRLF together, including its LF in the cached search cursor.
        const end = next + (buffer[next] === "\r" && buffer[next + 1] === "\n" ? 2 : 1);
        if (cr >= 0 && cr < end) {
          cr = buffer.indexOf("\r", end);
        }
        if (lf >= 0 && lf < end) {
          lf = buffer.indexOf("\n", end);
        }
        if (previousEnd === next) {
          frameEnd = previousStart;
          boundaryEnd = end;
          break;
        }
        previousStart = next;
        previousEnd = end;
      }
      if (boundaryEnd < 0 && (!done || (!parts.length && start === buffer.length))) {
        break;
      }
      let frame = buffer.slice(start, frameEnd);
      if (limit) {
        assertWithinLimit(partsLength + lengthOf(frame));
      }
      if (parts.length) {
        parts.push(frame);
        frame = parts.join("");
        parts.length = 0;
        partsLength = 0;
      }
      start = boundaryEnd < 0 ? buffer.length : boundaryEnd;
      yield { frame, terminated: boundaryEnd >= 0 };
      if (boundaryEnd < 0) {
        break;
      }
    }
    // Scan only new text plus the maximum delimiter overlap; scanning an ever-growing
    // concatenated string would flatten/copy the entire pending frame on every read.
    // Keep only trailing newline characters, so UTF-8 length accounting never
    // splits a surrogate pair between a retained fragment and the overlap.
    let split = buffer.length;
    while (split > start && buffer.length - split < 3) {
      const last = buffer.charCodeAt(split - 1);
      if (last !== 10 && last !== 13) {
        break;
      }
      split--;
    }
    if (split > start) {
      const part = buffer.slice(start, split);
      parts.push(part);
      if (limit) {
        partsLength += lengthOf(part);
      }
    }
    tail = buffer.slice(split);
    if (limit) {
      assertWithinLimit(partsLength + lengthOf(tail));
    }
    if (done) {
      return;
    }
  }
}

/** Decodes frame boundaries; callers retain reader lifetime and protocol admission. */
export async function* iterateSseFrames(
  read: () => Promise<ReadableStreamReadResult<Uint8Array>>,
  limit?: Parameters<typeof decodeSseFrames>[0],
): AsyncGenerator<{ frame: string; terminated: boolean }> {
  const decoder = decodeSseFrames(limit);
  for (let next = decoder.next(); !next.done;) {
    if (next.value === undefined) {
      next = decoder.next(await read());
    } else {
      yield next.value;
      next = decoder.next();
    }
  }
}

export type WritableTransportStream = Pick<
  ReturnType<typeof createAssistantMessageEventStream>,
  "push" | "end"
>;

const EMPTY_TOOL_RESULT_TEXT = "(no output)";
const MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE =
  "Provider completed tool call with malformed JSON arguments";
export function sanitizeTransportPayloadText(text: string): string {
  if (typeof text !== "string") {
    return "";
  }
  return sanitizeSurrogates(text);
}

export function sanitizeNonEmptyTransportPayloadText(
  text: string,
  fallback = EMPTY_TOOL_RESULT_TEXT,
): string {
  const sanitized = sanitizeTransportPayloadText(text);
  return sanitized.trim().length > 0 ? sanitized : fallback;
}

export function coerceTransportToolCallArguments(argumentsValue: unknown): Record<string, unknown> {
  const argumentsRecord = asOptionalRecord(argumentsValue);
  if (argumentsRecord) {
    return argumentsRecord;
  }
  if (typeof argumentsValue === "string") {
    try {
      return asNonArrayRecord(JSON.parse(argumentsValue));
    } catch {
      // Preserve malformed strings in stored history, but send object-shaped payloads to
      // providers that require structured tool-call arguments.
    }
  }
  return {};
}

/** Stable terminal fact: presentation must not infer unfinished calls from provider prose. */
export class IncompleteToolCallError extends Error {
  readonly code = "incomplete_tool_call";
}

const MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE = "malformed_tool_call_arguments";

/**
 * Repair a complete-but-invalid terminal argument buffer. Anthropic fine-grained tool
 * streaming skips server-side JSON validation, so a finished tool_use block can carry raw
 * control characters or invalid escapes inside string values. Only string-literal repairs
 * are applied and every valid escape is preserved as written; truncated or non-object
 * buffers stay rejected so a cut-off write never executes with partial arguments.
 */
function repairTerminalToolCallArguments(value: string): Record<string, unknown> | null {
  const repaired = repairJson(value, { preserveValidControlEscapes: true });
  if (repaired === value) {
    return null;
  }
  return parseJsonObjectPreservingUnsafeIntegers(repaired);
}

/**
 * Admit only complete object-shaped terminal tool arguments; partial parsing is preview-only.
 * `repairStringLiterals` opts a stream whose provider may deliver unvalidated tool input into
 * string-literal repair before rejection.
 */
export function parseTerminalToolCallArguments(
  value: unknown,
  errorMessage = MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE,
  options?: { repairStringLiterals?: boolean },
): Record<string, unknown> {
  const parsed = parseJsonObjectPreservingUnsafeIntegers(value);
  if (parsed) {
    return parsed;
  }
  const repairStringLiterals = options?.repairStringLiterals === true && typeof value === "string";
  if (repairStringLiterals) {
    const repaired = repairTerminalToolCallArguments(value);
    if (repaired) {
      return repaired;
    }
  }
  const text = typeof value === "string" ? value : undefined;
  /**
   * Bounded, content-free diagnostics for a rejected terminal argument buffer. Carried as the
   * error `cause` and mirrored onto the error's `errorCode` / `errorBody` fields so
   * `projectProviderError` surfaces them on the terminal assistant message.
   */
  const diagnostics: {
    code: typeof MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE;
    argumentChars: number;
    argumentHash: string;
    repairAttempted: boolean;
  } = {
    code: MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE,
    argumentChars: text?.length ?? 0,
    argumentHash: text === undefined ? "" : shortHash(text),
    repairAttempted: repairStringLiterals,
  };
  const error = new Error(errorMessage, { cause: diagnostics });
  Object.assign(error, {
    errorCode: MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE,
    errorBody: JSON.stringify(diagnostics),
  });
  throw error;
}

/** Validate a complete sibling set before mutating any call into executable state. */
export function finalizeTerminalToolCallArguments<T extends { arguments: Record<string, unknown> }>(
  calls: readonly T[],
  readArguments: (call: T) => unknown,
  errorMessage?: string,
  options?: { repairStringLiterals?: boolean },
): void {
  const validated = calls.map(
    (call) =>
      [call, parseTerminalToolCallArguments(readArguments(call), errorMessage, options)] as const,
  );
  for (const [call, argumentsValue] of validated) {
    call.arguments = argumentsValue;
  }
}

export function mergeTransportHeaders(
  ...headerSources: Array<ModelRequestHeaders | undefined>
): ModelRequestHeaders | undefined {
  const merged: ModelRequestHeaders = {};
  const namesByLowercase = new Map<string, string>();
  for (const headers of headerSources) {
    for (const [name, value] of Object.entries(headers ?? {})) {
      // HTTP header names are case-insensitive. Remove the earlier spelling so
      // fetch cannot combine a protected replacement with its stale value.
      const lowercaseName = name.toLowerCase();
      const previousName = namesByLowercase.get(lowercaseName);
      if (previousName && previousName !== name) {
        delete merged[previousName];
      }
      merged[name] = value;
      namesByLowercase.set(lowercaseName, name);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function createEmptyTransportUsage(): Pick<
  Usage,
  "input" | "output" | "cacheRead" | "cacheWrite" | "contextUsage" | "totalTokens"
> & {
  cost: Pick<Usage["cost"], "input" | "output" | "cacheRead" | "cacheWrite" | "total">;
} {
  return createZeroUsage();
}

export function createWritableTransportEventStream() {
  const eventStream = createAssistantMessageEventStream();
  return {
    eventStream,
    stream: eventStream,
  };
}

/**
 * Abort error to surface for an aborted `signal`.
 *
 * Rethrows the caller's abort reason only when it carries a `code`, so that code
 * survives into `errorCode` on the persisted assistant message and consumers can
 * recognize an abort's origin without matching error text. A default
 * `abort()` reason is an uncoded DOMException that carries nothing the synthetic
 * error does not, so it keeps the "Request was aborted" text every transport
 * already emits rather than churning it.
 */
export function transportAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error && typeof (reason as { code?: unknown }).code === "string"
    ? reason
    : new Error("Request was aborted");
}

const MODEL_STREAM_COOPERATIVE_YIELD_INTERVAL_MS = 6;
const MODEL_STREAM_COOPERATIVE_YIELD_BUDGET = 64;
// Readiness fans out lifecycle state; body events can share a larger batch.
const MODEL_STREAM_START_WORK = 8;
let streamWorkThisTurn = 0;
let streamTurnStartedAt = 0;
let nextStreamTurn: Promise<void> | undefined;

export function throwIfModelStreamAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw transportAbortError(signal);
  }
}

function waitForModelStreamTurn(signal?: AbortSignal, work = 1): Promise<void> | undefined {
  throwIfModelStreamAborted(signal);
  // Callers recheck admission after this shared wakeup so a swarm cannot
  // spend a fresh per-stream budget in the same microtask burst.
  if (
    nextStreamTurn &&
    (streamWorkThisTurn + work > MODEL_STREAM_COOPERATIVE_YIELD_BUDGET ||
      Date.now() - streamTurnStartedAt >= MODEL_STREAM_COOPERATIVE_YIELD_INTERVAL_MS)
  ) {
    return nextStreamTurn;
  }
  if (!nextStreamTurn) {
    streamTurnStartedAt = Date.now();
    nextStreamTurn = new Promise<void>((resolve) => {
      setTimeout(() => {
        streamWorkThisTurn = 0;
        nextStreamTurn = undefined;
        resolve();
      }, 0);
    });
  }
  streamWorkThisTurn += work;
  return undefined;
}

/** Keep ready provider events from monopolizing the main loop, including ignored events. */
export async function* iterateModelStream<T>(
  events: AsyncIterable<T> | Iterable<T>,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  for await (const event of events) {
    for (let wait; (wait = waitForModelStreamTurn(signal));) {
      await wait;
    }
    yield event;
    throwIfModelStreamAborted(signal);
  }
}

export type ProviderAcceptance =
  | {
      kind: "http_response";
      status: number;
      headers: Record<string, string>;
    }
  | { kind: "provider_stream_opened" };

type ProviderAcceptanceObserver = (acceptance: ProviderAcceptance) => void;
type ProviderAcceptanceOptions = Pick<StreamOptions, "onResponse" | "signal">;
type ProviderStreamCancel = (reason: Error) => void | Promise<void>;

const providerAcceptanceObserver: unique symbol = Symbol("openclaw.providerAcceptanceObserver");

function readProviderAcceptanceObserver(options: unknown): ProviderAcceptanceObserver | undefined {
  if (options === null || typeof options !== "object") {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(options, providerAcceptanceObserver);
  const value: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
  return isProviderAcceptanceObserver(value) ? value : undefined;
}

function isProviderAcceptanceObserver(value: unknown): value is ProviderAcceptanceObserver {
  return typeof value === "function";
}

function writeProviderAcceptanceObserver<T extends object>(
  options: T,
  observer: ProviderAcceptanceObserver,
): T {
  // Keep this enumerable so normal option spreads preserve the private per-call observer.
  Object.defineProperty(options, providerAcceptanceObserver, {
    configurable: true,
    enumerable: true,
    value: observer,
  });
  return options;
}

/** Attach an OpenClaw-internal provider acceptance observer to one model call. */
export function withProviderAcceptanceObserver<T extends object>(
  options: T,
  observer: ProviderAcceptanceObserver,
): T {
  const existing = readProviderAcceptanceObserver(options);
  return writeProviderAcceptanceObserver(
    options,
    existing
      ? (acceptance) => {
          observer(acceptance);
          existing(acceptance);
        }
      : observer,
  );
}

/** Preserve the private provider acceptance observer when a built-in wrapper rebuilds options. */
export function copyProviderAcceptanceObserver<T extends object>(source: unknown, target: T): T {
  const observer = readProviderAcceptanceObserver(source);
  return observer ? writeProviderAcceptanceObserver(target, observer) : target;
}

export async function awaitProviderLifecycleCallback<T>(
  callback: (() => T | Promise<T>) | undefined,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) {
    throw transportAbortError(signal);
  }
  if (!callback) {
    return undefined;
  }
  const callbackPromise = Promise.resolve().then(callback);
  getAiTransportHost().observePendingProviderWork?.(callbackPromise);
  const result = await racePromiseWithAbortSignal(callbackPromise, signal, transportAbortError);
  if (signal?.aborted) {
    throw transportAbortError(signal);
  }
  return result;
}

function startProviderStreamCancellation(cancelStream: ProviderStreamCancel, error: unknown): void {
  const reason = error instanceof Error ? error : new Error(String(error));
  try {
    // The lifecycle failure remains authoritative. Cleanup must not delay or replace it.
    const pending = Promise.resolve(cancelStream(reason));
    void pending.catch(() => undefined);
    getAiTransportHost().observePendingProviderWork?.(pending);
  } catch {
    // A synchronous cleanup failure cannot replace the lifecycle failure either.
  }
}

async function awaitProviderLifecycleWithCleanup(params: {
  run: () => Promise<void>;
  cancelStream: ProviderStreamCancel;
}): Promise<void> {
  try {
    await params.run();
  } catch (error) {
    startProviderStreamCancellation(params.cancelStream, error);
    throw error;
  }
}

/** Report observed HTTP metadata; rejected responses use only onResponse. */
export async function notifyProviderHttpMetadata(params: {
  options?: ProviderAcceptanceOptions;
  response: ProviderResponse;
  model: Model;
  cancelStream: ProviderStreamCancel;
  signal?: AbortSignal;
}): Promise<void> {
  const observer = readProviderAcceptanceObserver(params.options);
  if (!observer && !params.options?.onResponse) {
    return;
  }
  const { status, headers } = params.response;
  const signal = params.signal ?? params.options?.signal;
  const accepted = status >= 200 && status < 300;
  await awaitProviderLifecycleWithCleanup({
    cancelStream: params.cancelStream,
    run: async () => {
      await awaitProviderLifecycleCallback(
        accepted && observer
          ? () => observer({ kind: "http_response", status, headers })
          : undefined,
        signal,
      );
      await awaitProviderLifecycleCallback(
        params.options?.onResponse
          ? () => params.options?.onResponse?.({ status, headers }, params.model)
          : undefined,
        signal,
      );
    },
  });
}

/** Report a real HTTP response before body consumption. */
export async function notifyProviderHttpResponse(params: {
  options?: ProviderAcceptanceOptions;
  response: Response;
  model: Model;
  cancelStream?: ProviderStreamCancel;
  signal?: AbortSignal;
}): Promise<void> {
  await notifyProviderHttpMetadata({
    options: params.options,
    response: {
      status: params.response.status,
      headers: headersToRecord(params.response.headers),
    },
    model: params.model,
    signal: params.signal,
    cancelStream: (reason) => {
      if (params.cancelStream) {
        startProviderStreamCancellation(params.cancelStream, reason);
      }
      return params.response.body?.cancel(reason);
    },
  });
}

/** Report an accepted SDK stream when the SDK does not expose HTTP metadata. */
export async function notifyProviderStreamOpened(params: {
  options?: Pick<StreamOptions, "signal">;
  cancelStream: ProviderStreamCancel;
  signal?: AbortSignal;
}): Promise<void> {
  const observer = readProviderAcceptanceObserver(params.options);
  if (!observer) {
    return;
  }
  await awaitProviderLifecycleWithCleanup({
    cancelStream: params.cancelStream,
    run: () =>
      awaitProviderLifecycleCallback(
        () => observer({ kind: "provider_stream_opened" }),
        params.signal ?? params.options?.signal,
      ),
  });
}

/** Run the hook and signal readiness before reading any provider events. */
export async function prepareProviderResponseStream(params: {
  signal: AbortSignal;
  abort: (reason: Error) => void;
  hook?: () => void | Promise<void>;
  onReady?: () => void;
}): Promise<void> {
  try {
    await awaitProviderLifecycleCallback(params.hook, params.signal);
    // Hooks may finish together after waiting through earlier work budgets.
    for (let wait; (wait = waitForModelStreamTurn(params.signal, MODEL_STREAM_START_WORK));) {
      await wait;
    }
  } catch (error) {
    params.abort(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  if (params.signal.aborted) {
    throw transportAbortError(params.signal);
  }
  params.onReady?.();
}

export function withProviderResponseHook<T = never>(
  params: {
    stream?: AsyncIterable<T>;
  } & Parameters<typeof prepareProviderResponseStream>[0],
): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      await prepareProviderResponseStream(params);
      if (params.stream) {
        yield* params.stream;
      }
    },
  };
}

export function finalizeTransportStream(params: {
  stream: WritableTransportStream;
  output: AssistantMessage;
  signal?: AbortSignal;
}): void {
  const { stream, output, signal } = params;
  if (signal?.aborted) {
    throw transportAbortError(signal);
  }
  if (output.stopReason === "aborted" || output.stopReason === "error") {
    throw new Error(output.errorMessage ?? "An unknown error occurred");
  }
  // A turn that recorded no provider measurement completes as explicitly unmeasured, so context
  // pressure never reads a silently absent size.
  output.usage.contextUsage ??= { state: "unavailable" };
  stream.push({ type: "done", reason: output.stopReason, message: output });
  stream.end();
}

type TransportFailureDiagnostic = {
  abortReason?: string;
  incompleteReason?: string;
};

/** Argument hashes are base-36 digests; anything else is not an OpenClaw digest. */
const TOOL_CALL_ARGUMENT_HASH_PATTERN = /^[0-9a-z]{1,14}$/u;

/**
 * Bounded, content-free diagnostics for a rejected terminal tool-call argument buffer.
 * `parseTerminalToolCallArguments` attaches them to the error `cause` and mirrors them
 * onto `errorBody`. Only the typed fields are surfaced, and only for the malformed
 * tool-call code, so argument text and provider prose never reach the log here.
 */
function readToolCallArgumentDiagnostics(
  cause: Record<string, unknown> | undefined,
  errorBody: unknown,
): { argumentChars?: number; argumentHash?: string; repairAttempted?: boolean } {
  const diagnostics =
    cause?.code === MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE
      ? cause
      : readToolCallArgumentDiagnosticsBody(errorBody);
  if (!diagnostics) {
    return {};
  }
  const argumentChars = diagnostics.argumentChars;
  const argumentHash = diagnostics.argumentHash;
  const repairAttempted = diagnostics.repairAttempted;
  const bounded: { argumentChars?: number; argumentHash?: string; repairAttempted?: boolean } = {};
  if (typeof argumentChars === "number" && Number.isFinite(argumentChars) && argumentChars >= 0) {
    bounded.argumentChars = Math.trunc(argumentChars);
  }
  if (typeof argumentHash === "string" && TOOL_CALL_ARGUMENT_HASH_PATTERN.test(argumentHash)) {
    bounded.argumentHash = argumentHash;
  }
  if (typeof repairAttempted === "boolean") {
    bounded.repairAttempted = repairAttempted;
  }
  return bounded;
}

/** Read the mirrored diagnostics copy when the error `cause` did not survive the throw. */
function readToolCallArgumentDiagnosticsBody(
  errorBody: unknown,
): Record<string, unknown> | undefined {
  if (
    typeof errorBody !== "string" ||
    !errorBody.includes(MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE)
  ) {
    return undefined;
  }
  try {
    const parsed = asOptionalRecord(JSON.parse(errorBody));
    return parsed?.code === MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Assign terminal fields and record silent transport failures before partial-call cleanup. */
export function assignTransportErrorDetails(
  output: AssistantMessage,
  error: unknown,
  signal?: AbortSignal,
  diagnostic?: TransportFailureDiagnostic,
): ProviderErrorProjection {
  try {
    const host = getAiTransportHost();
    if (!signal?.aborted && host.isLogEnabled?.("provider-error", "warn") !== false) {
      // Provider prose and response bodies can echo prompts and tool results.
      const record = asOptionalRecord(error);
      const response = asOptionalRecord(record?.response);
      const cause = asOptionalRecord(record?.cause);
      const detail =
        asOptionalRecord(record?.error) ??
        asOptionalRecord(response?.error) ??
        asOptionalRecord(asOptionalRecord(record?.payload)?.error);
      const metadata: Record<string, string | number | boolean | undefined> = {
        provider: output.provider,
        model: output.model,
        name: readTransportDiagnosticLabel(record?.name),
        ...diagnostic,
        status: readTransportDiagnosticLabel(
          record?.status ?? record?.statusCode ?? response?.status,
        ),
        code: readTransportDiagnosticLabel(record?.errorCode ?? record?.code ?? detail?.code),
        type: readTransportDiagnosticLabel(record?.errorType ?? detail?.type ?? record?.type),
        causeName: readTransportDiagnosticLabel(cause?.name),
        causeCode: readTransportDiagnosticLabel(cause?.code),
        requestId: readTransportDiagnosticLabel(record?.request_id ?? record?.requestId),
        responseId: readTransportDiagnosticLabel(
          record?.responseId ?? response?.id ?? output.responseId,
        ),
        ...readToolCallArgumentDiagnostics(cause, record?.errorBody),
      };
      for (const key in metadata) {
        if (metadata[key] === undefined) {
          delete metadata[key];
        }
      }
      host.logWarn("provider-error", "Model request failed", metadata);
    }
  } catch {
    // Diagnostic accessors and log sinks cannot replace the original failure.
  }
  const projection = projectProviderError(error, signal);
  Object.assign(output, projection);
  if (projection.stopReason === "error" && projection.errorCode === LOCAL_SERVICE_ERROR_CODE) {
    appendAssistantMessageDiagnostic(
      output,
      createAssistantMessageDiagnostic(LOCAL_SERVICE_ERROR_CODE, projection.errorMessage),
    );
  }
  // A failure after terminal accounting cannot erase it. Earlier cumulative
  // snapshots and initial zeros never establish a complete response total.
  if (output.usage.usageReport?.state !== "available") {
    output.usage.usageReport = { state: "unavailable" };
    output.usage.contextUsage = { state: "unavailable" };
  }
  if (
    projection.stopReason === "error" &&
    output.content.length === 0 &&
    isTransientNetworkError(projectDiagnosticValue(error)) &&
    !output.diagnostics?.some((entry) => entry.type === "provider_transport_failure")
  ) {
    // Recovery consumes this fact, not error-text guesses. Reuse the bounded,
    // redacted terminal message so diagnostics cannot expose the original throw.
    appendAssistantMessageDiagnostic(
      output,
      createAssistantMessageDiagnostic("provider_transport_failure", projection.errorMessage, {
        eventsEmitted: false,
        phase: "before_message_stream_start",
      }),
    );
  }
  return projection;
}

export function failTransportStream(params: {
  stream: WritableTransportStream;
  output: AssistantMessage;
  signal?: AbortSignal;
  error: unknown;
  diagnostic?: TransportFailureDiagnostic;
  cleanup?: () => void;
}): void {
  const { stream, output, signal, error, cleanup } = params;
  const projection = assignTransportErrorDetails(output, error, signal, params.diagnostic);
  cleanup?.();
  stream.push({ type: "error", reason: projection.stopReason, error: output });
  stream.end();
}
