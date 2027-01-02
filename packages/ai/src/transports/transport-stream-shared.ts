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

export function* decodeSseFrames<T>(
  projectFrame: (frame: string, terminated: boolean) => T,
  limit?: { max: number; unit: "characters" | "bytes"; message: string },
): Generator<T | undefined, void, ReadableStreamReadResult<Uint8Array>> {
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
      yield projectFrame(frame, boundaryEnd >= 0);
      if (boundaryEnd < 0) {
        break;
      }
    }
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

export function iterateSseFrames(
  read: () => Promise<ReadableStreamReadResult<Uint8Array>>,
  limit?: Parameters<typeof decodeSseFrames>[1],
): AsyncGenerator<{ frame: string; terminated: boolean }> {
  return iterateSseEvents(
    read,
    decodeSseFrames((frame, terminated) => ({ frame, terminated }), limit),
  );
}

export async function* iterateSseEvents<T>(
  read: () => Promise<ReadableStreamReadResult<Uint8Array>>,
  decoder: Generator<T | undefined, void, ReadableStreamReadResult<Uint8Array>>,
): AsyncGenerator<T> {
  for (let next = decoder.next(); !next.done;) {
    if (next.value === undefined) {
      next = decoder.next(await read());
    } else {
      yield next.value;
      next = decoder.next();
    }
  }
}

export function* coalesceSseReadEvents<T, TDelta extends T>(
  source: Generator<T | undefined, void, ReadableStreamReadResult<Uint8Array>>,
  isTextDelta: (event: T) => event is TDelta,
  merge: (previous: TDelta, current: TDelta) => boolean,
): Generator<T | undefined, void, ReadableStreamReadResult<Uint8Array>> {
  let pending: TDelta | undefined;
  try {
    for (let next = source.next(); !next.done;) {
      const event = next.value;
      const text = event !== undefined && isTextDelta(event) ? event : undefined;
      if (pending !== undefined && (text === undefined || !merge(pending, text))) {
        const previous = pending;
        pending = undefined;
        yield previous;
      }
      if (text !== undefined) {
        pending ??= text;
      } else if (event === undefined) {
        next = source.next(yield undefined);
        continue;
      } else {
        yield event;
      }
      next = source.next();
    }
  } catch (error) {
    if (pending !== undefined) {
      yield pending;
    }
    throw error;
  }
  if (pending !== undefined) {
    yield pending;
  }
}

export type WritableTransportStream = Pick<
  ReturnType<typeof createAssistantMessageEventStream>,
  "push" | "end"
>;

const EMPTY_TOOL_RESULT_TEXT = "(no output)";
export const MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE =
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
    } catch {}
  }
  return {};
}

export class IncompleteToolCallError extends Error {
  readonly code = "incomplete_tool_call";
}

const MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE = "malformed_tool_call_arguments";

/**
 * Tool-call framing tokens observed leaking inside argument string values
 * (issue #238596): some models emit their own delimiter markup mid-argument.
 * Whitespace-tolerant because leaked fragments carry arbitrary interior spaces
 * (e.g. `<  /arg_value>`). Only close-tag and the observed delimiter form are
 * matched: bare open tags like `<arg_key>` occur in legitimate prose, and a
 * broader delimiter match would reject every CDATA opener (`<![`), so the
 * double-equals delimiter seen in the leak is matched exactly.
 */
const TOOL_CALL_FRAMING_FRAGMENT_RE = /<\s*\/\s*(?:arg_key|arg_value|tool_call)\s*\/?>|<!==/;

const TRAILING_ARG_VALUE_SUFFIX_RE = /<\/arg_value>>+$/;

// Document-order scan over open tags, close tags, and the delimiter form.
const FRAMING_TAG_SCAN_RE =
  /<\s*(?:arg_key|arg_value|tool_call)(?:\s|>)|<\s*\/\s*(?:arg_key|arg_value|tool_call)\s*\/?>|<!==/g;

function stringContainsFramingFragment(value: string): boolean {
  // A lone trailing close-tag suffix is the known recoverable corruption
  // shape (stripMalformedXmlArgValueSuffix repairs it at param validation,
  // PR #88347); leave it so a previously self-healing invocation stays
  // self-healing instead of becoming a rejected turn.
  const candidate = value.replace(TRAILING_ARG_VALUE_SUFFIX_RE, "");
  if (!TOOL_CALL_FRAMING_FRAGMENT_RE.test(candidate)) {
    return false;
  }
  // A close tag is paired literal markup only when a matching open tag
  // PRECEDES it in the same value (e.g. a write payload quoting
  // <arg_value>hello</arg_value>); a later opener cannot excuse an
  // earlier close, which is the leak shape. Scan in document order, spending
  // each close against opens seen so far.
  const remaining = new Map<string, number>();
  for (const match of candidate.matchAll(FRAMING_TAG_SCAN_RE)) {
    const fragment = match[0];
    // Whitespace-tolerant classification: "<  /arg_value>" is a close tag even
    // with interior spaces before the slash; "<!==" is the delimiter form.
    const afterOpen = fragment.slice(1).replace(/\s/g, "");
    if (afterOpen.startsWith("/")) {
      const name = afterOpen.slice(1).replace(/\s|>/g, "");
      if ((remaining.get(name) ?? 0) <= 0) {
        return true; // unpaired close tag: leaked framing
      }
      remaining.set(name, (remaining.get(name) ?? 0) - 1);
      continue;
    }
    if (fragment.startsWith("<!")) {
      return true; // bare delimiter form (e.g. the observed double-equals)
    }
    const name = fragment.slice(1).replace(/\s|>/g, "");
    remaining.set(name, (remaining.get(name) ?? 0) + 1);
  }
  return false;
}

function argumentValueContainsFramingFragment(value: unknown): boolean {
  if (typeof value === "string") {
    return stringContainsFramingFragment(value);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => argumentValueContainsFramingFragment(entry));
  }
  if (value && typeof value === "object") {
    return Object.values(value).some((entry) => argumentValueContainsFramingFragment(entry));
  }
  return false;
}

/**
 * Bounded, content-free diagnostics for a rejected terminal argument buffer. Carried as the
 * error `cause` and mirrored onto the error's `errorCode` / `errorBody` fields so
 * `projectProviderError` surfaces them on the terminal assistant message.
 */
function malformedTerminalArgumentsError(
  text: string | undefined,
  repairAttempted: boolean,
  errorMessage: string,
): Error {
  const diagnostics: {
    code: typeof MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE;
    argumentChars: number;
    argumentHash: string;
    repairAttempted: boolean;
  } = {
    code: MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE,
    argumentChars: text?.length ?? 0,
    argumentHash: text === undefined ? "" : shortHash(text),
    repairAttempted,
  };
  const error = new Error(errorMessage, { cause: diagnostics });
  Object.assign(error, {
    errorCode: MALFORMED_TOOL_CALL_TERMINAL_ERROR_CODE,
    errorBody: JSON.stringify(diagnostics),
  });
  return error;
}

/** Fail fast when a parsed argument value embeds leaked tool-call framing markup. */
export function assertNoLeakedFramingFragments(
  argumentsValue: Record<string, unknown>,
  diagnosticsSource: string | undefined,
  repairAttempted: boolean,
): void {
  for (const value of Object.values(argumentsValue)) {
    if (argumentValueContainsFramingFragment(value)) {
      throw malformedTerminalArgumentsError(
        diagnosticsSource,
        repairAttempted,
        "Provider completed tool call with leaked tool-call framing markup in arguments",
      );
    }
  }
}

function repairTerminalToolCallArguments(value: string): Record<string, unknown> | null {
  const repaired = repairJson(value, { preserveValidControlEscapes: true });
  if (repaired === value) {
    return null;
  }
  return parseJsonObjectPreservingUnsafeIntegers(repaired);
}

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
  throw malformedTerminalArgumentsError(text, repairStringLiterals, errorMessage);
}

/**
 * Chat-completions-only framing guard (issue #238596). Route-internal: bundled
 * providers keep the generic JSON validation API; these wrappers are re-exported
 * only through the route-internal entry module, never from the package surface.
 */
export function parseTerminalToolCallArgumentsWithFramingGuard(
  value: unknown,
  errorMessage = MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE,
): Record<string, unknown> {
  const parsed = parseTerminalToolCallArguments(value, errorMessage);
  assertNoLeakedFramingFragments(parsed, typeof value === "string" ? value : undefined, false);
  return parsed;
}

/**
 * Guarded batch finalizer: the single implementation of the shared
 * parse-all-then-assign contract, parameterized by the per-call validator.
 * The generic finalizer delegates here with the plain validator; the
 * chat-completions route delegates with the framing-guard validator, so the
 * check runs inside the same sibling-atomic pass before any completion event.
 */
export function finalizeTerminalToolCallArguments<T extends { arguments: Record<string, unknown> }>(
  calls: readonly T[],
  readArguments: (call: T) => unknown,
  errorMessage?: string,
  options?: { repairStringLiterals?: boolean },
  validateParsedArguments?: (parsed: Record<string, unknown>) => void,
): void {
  const validated = calls.map(
    (call) =>
      [call, parseTerminalToolCallArguments(readArguments(call), errorMessage, options)] as const,
  );
  // Sibling-atomic: every parsed value is validated before any assignment, and
  // a validator throw leaves all calls untouched (parse-all-then-assign).
  if (validateParsedArguments) {
    for (const [, argumentsValue] of validated) {
      validateParsedArguments(argumentsValue);
    }
  }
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

export function transportAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error && typeof (reason as { code?: unknown }).code === "string"
    ? reason
    : new Error("Request was aborted");
}

const MODEL_STREAM_COOPERATIVE_YIELD_INTERVAL_MS = 6;
const MODEL_STREAM_COOPERATIVE_YIELD_BUDGET = 64;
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

type ProviderAcceptanceObserver = (acceptance: ProviderAcceptance) => unknown;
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
  Object.defineProperty(options, providerAcceptanceObserver, {
    configurable: true,
    enumerable: true,
    value: observer,
  });
  return options;
}

export function withProviderAcceptanceObserver<T extends object>(
  options: T,
  observer: ProviderAcceptanceObserver,
): T {
  const existing = readProviderAcceptanceObserver(options);
  return writeProviderAcceptanceObserver(
    options,
    existing
      ? (acceptance) => {
          const pending = observer(acceptance);
          return pending instanceof Promise
            ? pending.then(() => existing(acceptance))
            : existing(acceptance);
        }
      : observer,
  );
}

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
    const pending = Promise.resolve(cancelStream(reason));
    void pending.catch(() => undefined);
    getAiTransportHost().observePendingProviderWork?.(pending);
  } catch {}
}

async function awaitProviderLifecycleWithCleanup(params: {
  run: () => Promise<unknown>;
  cancelStream: ProviderStreamCancel;
}): Promise<void> {
  try {
    await params.run();
  } catch (error) {
    startProviderStreamCancellation(params.cancelStream, error);
    throw error;
  }
}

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

export async function prepareProviderResponseStream(params: {
  signal: AbortSignal;
  abort: (reason: Error) => void;
  hook?: () => void | Promise<void>;
  onReady?: () => void;
}): Promise<void> {
  try {
    await awaitProviderLifecycleCallback(params.hook, params.signal);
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
  terminalAt?: number;
}): void {
  const { stream, output, signal } = params;
  if (signal?.aborted) {
    throw transportAbortError(signal);
  }
  if (output.stopReason === "aborted" || output.stopReason === "error") {
    throw new Error(output.errorMessage ?? "An unknown error occurred");
  }
  output.usage.contextUsage ??= { state: "unavailable" };
  stream.push({ type: "done", reason: output.stopReason, message: output }, params.terminalAt);
  stream.end();
}

type TransportFailureDiagnostic = {
  abortReason?: string;
  incompleteReason?: string;
};

export function assignTransportErrorDetails(
  output: AssistantMessage,
  error: unknown,
  signal?: AbortSignal,
  diagnostic?: TransportFailureDiagnostic,
  retryAfterMs?: number,
): ProviderErrorProjection {
  try {
    const host = getAiTransportHost();
    if (!signal?.aborted && host.isLogEnabled?.("provider-error", "warn") !== false) {
      const record = asOptionalRecord(error);
      const response = asOptionalRecord(record?.response);
      const cause = asOptionalRecord(record?.cause);
      const detail =
        asOptionalRecord(record?.error) ??
        asOptionalRecord(response?.error) ??
        asOptionalRecord(asOptionalRecord(record?.payload)?.error);
      const metadata: Record<string, string | number | undefined> = {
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
      };
      for (const key in metadata) {
        if (metadata[key] === undefined) {
          delete metadata[key];
        }
      }
      host.logWarn("provider-error", "Model request failed", metadata);
    }
  } catch {}
  const projection = projectProviderError(error, signal, retryAfterMs);
  Object.assign(output, projection);
  if (projection.stopReason === "error" && projection.errorCode === LOCAL_SERVICE_ERROR_CODE) {
    appendAssistantMessageDiagnostic(
      output,
      createAssistantMessageDiagnostic(LOCAL_SERVICE_ERROR_CODE, projection.errorMessage),
    );
  }
  if (
    output.usage.usageReport?.state !== "available" &&
    (output.responseId || output.content.length > 0)
  ) {
    output.usage.usageReport = { state: "unavailable" };
    output.usage.contextUsage = { state: "unavailable" };
  }
  if (
    projection.stopReason === "error" &&
    output.content.length === 0 &&
    isTransientNetworkError(projectDiagnosticValue(error)) &&
    !output.diagnostics?.some((entry) => entry.type === "provider_transport_failure")
  ) {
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
  retryAfterMs?: number;
  stream: WritableTransportStream;
  output: AssistantMessage;
  signal?: AbortSignal;
  error: unknown;
  diagnostic?: TransportFailureDiagnostic;
  cleanup?: () => void;
}): void {
  const { stream, output, signal, error, cleanup } = params;
  const projection = assignTransportErrorDetails(
    output,
    error,
    signal,
    params.diagnostic,
    params.retryAfterMs,
  );
  cleanup?.();
  stream.push({ type: "error", reason: projection.stopReason, error: output });
  stream.end();
}
