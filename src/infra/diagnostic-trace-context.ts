import { randomBytes } from "node:crypto";
import { asOptionalRecord, expectDefined } from "@openclaw/normalization-core";
import { AsyncContext } from "../shared/async-context.js";
import { runWithAsyncStore } from "../shared/async-store.js";
import { isLocalDiagnosticSpan, withSpanOrigin } from "./diagnostic-trace-origin.js";

const TRACEPARENT_VERSION = "00";
const DEFAULT_TRACE_FLAGS = "01";
const MAX_TRACEPARENT_LENGTH = 128;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/;
const TRACEPARENT_VERSION_RE = /^[0-9a-f]{2}$/;
export const DIAGNOSTIC_TRACEPARENT_PATTERN = "^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$";
const DIAGNOSTIC_TRACEPARENT_RE = new RegExp(DIAGNOSTIC_TRACEPARENT_PATTERN);
const DIAGNOSTIC_TRACE_SCOPE_STATE_KEY = Symbol.for("openclaw.diagnosticTraceScope.state.v1");

export type DiagnosticTraceContext = {
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly parentKind?: "local" | "http";
  readonly httpRequest?: true;
  readonly traceFlags?: string;
  /** Marks a current span id parsed from a remote W3C traceparent. */
  readonly spanIdSource?: "remote";
  /** Marks a parent span id inherited from a remote W3C traceparent. */
  readonly parentSpanIdSource?: "remote";
};

type DiagnosticTraceContextInput = Partial<DiagnosticTraceContext> & {
  traceparent?: string;
};

function isNonZeroHex(value: string): boolean {
  return !/^0+$/.test(value);
}

function randomNonZeroHex(bytes: number, initial = randomBytes(bytes).toString("hex")): string {
  let value = initial;
  while (!isNonZeroHex(value)) {
    value = randomBytes(bytes).toString("hex");
  }
  return value;
}

const traceContext = new AsyncContext<DiagnosticTraceContext>(DIAGNOSTIC_TRACE_SCOPE_STATE_KEY);

export function isValidDiagnosticTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_RE.test(value) && isNonZeroHex(value);
}

export function isValidDiagnosticSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_RE.test(value) && isNonZeroHex(value);
}

export function isValidDiagnosticTraceFlags(value: unknown): value is string {
  return typeof value === "string" && TRACE_FLAGS_RE.test(value);
}

export function normalizeDiagnosticTraceContext(
  value: unknown,
): DiagnosticTraceContext | undefined {
  const candidate = asOptionalRecord(value);
  if (!candidate || !isValidDiagnosticTraceId(candidate.traceId)) {
    return undefined;
  }
  if (candidate.spanId !== undefined && !isValidDiagnosticSpanId(candidate.spanId)) {
    return undefined;
  }
  if (candidate.parentSpanId !== undefined && !isValidDiagnosticSpanId(candidate.parentSpanId)) {
    return undefined;
  }
  if (candidate.traceFlags !== undefined && !isValidDiagnosticTraceFlags(candidate.traceFlags)) {
    return undefined;
  }
  return withSpanOrigin(
    {
      traceId: candidate.traceId,
      ...(candidate.spanId ? { spanId: candidate.spanId } : {}),
      ...(candidate.parentSpanId ? { parentSpanId: candidate.parentSpanId } : {}),
      ...(candidate.parentKind === "local" || candidate.parentKind === "http"
        ? { parentKind: candidate.parentKind }
        : {}),
      ...(candidate.httpRequest === true ? { httpRequest: true } : {}),
      ...(candidate.traceFlags ? { traceFlags: candidate.traceFlags } : {}),
      // Preserve remote-source markers so trace stitching can distinguish a
      // carried W3C parent from a logical local parent on the same trace id.
      ...(candidate.parentSpanIdSource === "remote"
        ? { parentSpanIdSource: "remote" as const }
        : {}),
      ...(candidate.spanIdSource === "remote" ? { spanIdSource: "remote" as const } : {}),
    },
    isLocalDiagnosticSpan(candidate),
  );
}

function normalizeTraceField(
  value: unknown,
  isValid: (value: unknown) => boolean,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.toLowerCase();
  return isValid(normalized) ? normalized : undefined;
}

export function parseDiagnosticTraceparent(
  traceparent: string | undefined,
): DiagnosticTraceContext | undefined {
  if (typeof traceparent !== "string" || traceparent.length > MAX_TRACEPARENT_LENGTH) {
    return undefined;
  }
  const parts = traceparent.trim().toLowerCase().split("-");
  if (parts.length < 4) {
    return undefined;
  }
  const [version, traceId, spanId, traceFlags] = parts;
  if (
    !TRACEPARENT_VERSION_RE.test(expectDefined(version, "diagnostic trace context version")) ||
    version === "ff" ||
    (version === TRACEPARENT_VERSION && parts.length !== 4)
  ) {
    return undefined;
  }
  if (
    !isValidDiagnosticTraceId(traceId) ||
    !isValidDiagnosticSpanId(spanId) ||
    !isValidDiagnosticTraceFlags(traceFlags)
  ) {
    return undefined;
  }
  return { traceId, spanId, traceFlags };
}

export function normalizeDiagnosticTraceparent(
  traceparent: string | undefined,
): string | undefined {
  if (typeof traceparent !== "string") {
    return undefined;
  }
  const normalized = traceparent.trim().toLowerCase();
  if (!DIAGNOSTIC_TRACEPARENT_RE.test(normalized)) {
    return undefined;
  }
  return parseDiagnosticTraceparent(normalized) ? normalized : undefined;
}

export function formatDiagnosticTraceparent(
  context: DiagnosticTraceContext | undefined,
): string | undefined {
  if (!context?.spanId) {
    return undefined;
  }
  const traceId = normalizeTraceField(context.traceId, isValidDiagnosticTraceId);
  const spanId = normalizeTraceField(context.spanId, isValidDiagnosticSpanId);
  const traceFlags =
    normalizeTraceField(context.traceFlags, isValidDiagnosticTraceFlags) ?? DEFAULT_TRACE_FLAGS;
  if (!traceId || !spanId) {
    return undefined;
  }
  return `${TRACEPARENT_VERSION}-${traceId}-${spanId}-${traceFlags}`;
}

export function createDiagnosticTraceContext(
  input: DiagnosticTraceContextInput = {},
): DiagnosticTraceContext {
  const parsed = parseDiagnosticTraceparent(input.traceparent);
  const explicitSpanId = normalizeTraceField(input.spanId, isValidDiagnosticSpanId);
  let traceId = normalizeTraceField(input.traceId, isValidDiagnosticTraceId) ?? parsed?.traceId;
  let spanId = explicitSpanId ?? parsed?.spanId;
  const localSpan = !spanId || isLocalDiagnosticSpan(input);
  const bytes = !traceId && !spanId ? randomBytes(24) : undefined;
  traceId ??= randomNonZeroHex(16, bytes?.toString("hex", 0, 16));
  spanId ??= randomNonZeroHex(8, bytes?.toString("hex", 16));
  const parentSpanId = normalizeTraceField(input.parentSpanId, isValidDiagnosticSpanId);
  const spanIdSource =
    input.spanIdSource === "remote" || (!explicitSpanId && parsed?.spanId) ? "remote" : undefined;
  const parentSpanIdSource = input.parentSpanIdSource === "remote" ? "remote" : undefined;
  return withSpanOrigin(
    {
      traceId,
      spanId,
      ...(input.httpRequest ? { httpRequest: true } : {}),
      ...(input.parentKind && parentSpanId && parentSpanId !== spanId
        ? { parentKind: input.parentKind }
        : {}),
      ...(parentSpanId && parentSpanId !== spanId ? { parentSpanId } : {}),
      traceFlags:
        normalizeTraceField(input.traceFlags, isValidDiagnosticTraceFlags) ??
        parsed?.traceFlags ??
        DEFAULT_TRACE_FLAGS,
      ...(spanIdSource ? { spanIdSource } : {}),
      ...(parentSpanIdSource && parentSpanId && parentSpanId !== spanId
        ? { parentSpanIdSource }
        : {}),
    },
    localSpan,
  );
}

export function createChildDiagnosticTraceContext(
  parent: DiagnosticTraceContext,
  input: Omit<DiagnosticTraceContextInput, "traceId" | "traceparent"> = {},
): DiagnosticTraceContext {
  const parentSpanId =
    normalizeTraceField(input.parentSpanId, isValidDiagnosticSpanId) ??
    normalizeTraceField(parent.spanId, isValidDiagnosticSpanId);
  let parentKind = input.parentKind;
  if (parentSpanId === parent.spanId) {
    if (parent.httpRequest) {
      parentKind = "http";
    } else if (isLocalDiagnosticSpan(parent)) {
      parentKind = "local";
    }
  }
  return createDiagnosticTraceContext({
    traceId: parent.traceId,
    spanId: input.spanId,
    parentSpanId,
    httpRequest: input.httpRequest,
    parentKind,
    traceFlags: input.traceFlags ?? parent.traceFlags,
    parentSpanIdSource: input.parentSpanIdSource ?? parent.spanIdSource,
  });
}

export function createDiagnosticTraceContextFromActiveScope(
  input: Omit<DiagnosticTraceContextInput, "traceId" | "traceparent"> = {},
): DiagnosticTraceContext {
  const active = getActiveDiagnosticTraceContext();
  if (!active) {
    return createDiagnosticTraceContext(input);
  }
  return createChildDiagnosticTraceContext(active, input);
}

export function freezeDiagnosticTraceContext(
  context: DiagnosticTraceContext,
): DiagnosticTraceContext {
  return withSpanOrigin(
    Object.freeze({
      traceId: context.traceId,
      ...(context.spanId ? { spanId: context.spanId } : {}),
      ...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
      ...(context.parentKind ? { parentKind: context.parentKind } : {}),
      ...(context.httpRequest ? { httpRequest: true as const } : {}),
      ...(context.traceFlags ? { traceFlags: context.traceFlags } : {}),
      ...(context.spanIdSource ? { spanIdSource: context.spanIdSource } : {}),
      ...(context.parentSpanIdSource ? { parentSpanIdSource: context.parentSpanIdSource } : {}),
    }),
    isLocalDiagnosticSpan(context),
  );
}

export function getActiveDiagnosticTraceContext(): DiagnosticTraceContext | undefined {
  return traceContext.getStore();
}

// Test isolation: clear this owner's field in the current shared async frame. Every owner
// shares one carrier, so it is never disabled; duplicated module copies resolve the same key.
export function resetDiagnosticTraceContextForTest(): void {
  traceContext.enterWith(undefined);
}

export function formatActiveDiagnosticTraceparent(): string | undefined {
  return formatDiagnosticTraceparent(getActiveDiagnosticTraceContext());
}

export function runWithDiagnosticTraceContext<T>(
  trace: DiagnosticTraceContext | undefined,
  callback: () => T,
): T {
  return runWithAsyncStore(
    traceContext,
    trace === undefined ? undefined : freezeDiagnosticTraceContext(trace),
    callback,
  );
}

export function runWithDiagnosticTraceparent<T>(
  traceparent: string | undefined,
  callback: () => T,
): T {
  const parsed = parseDiagnosticTraceparent(traceparent);
  if (!parsed?.spanId) {
    return callback();
  }
  return runWithDiagnosticTraceContext(createDiagnosticTraceContext({ traceparent }), callback);
}
