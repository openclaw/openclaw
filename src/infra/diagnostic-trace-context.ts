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
const DIAGNOSTIC_TRACE_SCOPE_STATE_KEY = Symbol.for("openclaw.diagnosticTraceScope.state.v1");

export type DiagnosticTraceContext = {
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly parentKind?: "local" | "http";
  readonly httpRequest?: true;
  readonly traceFlags?: string;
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
const messageProcessingTrace = new AsyncContext<{
  parent?: DiagnosticTraceContext;
  trace?: DiagnosticTraceContext;
  processed: boolean;
}>(Symbol.for("openclaw.messageProcessingTrace"));
const spanParent = new AsyncContext<{
  caller: DiagnosticTraceContext;
  parent: DiagnosticTraceContext;
}>(Symbol.for("openclaw.diagnosticSpanParent"));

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
  let traceId = normalizeTraceField(input.traceId, isValidDiagnosticTraceId) ?? parsed?.traceId;
  let spanId = normalizeTraceField(input.spanId, isValidDiagnosticSpanId) ?? parsed?.spanId;
  const localSpan = !spanId || isLocalDiagnosticSpan(input);
  const bytes = !traceId && !spanId ? randomBytes(24) : undefined;
  traceId ??= randomNonZeroHex(16, bytes?.toString("hex", 0, 16));
  spanId ??= randomNonZeroHex(8, bytes?.toString("hex", 16));
  const parentSpanId = normalizeTraceField(input.parentSpanId, isValidDiagnosticSpanId);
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
  });
}

export function createDiagnosticTraceContextFromActiveScope(
  input: Omit<DiagnosticTraceContextInput, "traceId" | "traceparent"> = {},
): DiagnosticTraceContext {
  const active = getDiagnosticTraceParent();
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
    }),
    isLocalDiagnosticSpan(context),
  );
}

export function getActiveDiagnosticTraceContext(): DiagnosticTraceContext | undefined {
  return traceContext.getStore();
}

export function getDiagnosticTraceParent(): DiagnosticTraceContext | undefined {
  const active = getActiveDiagnosticTraceContext();
  const scoped = spanParent.getStore();
  return scoped && scoped.caller === active ? scoped.parent : active;
}

export function runWithDiagnosticSpanParent<T>(
  parent: DiagnosticTraceContext,
  traceFlags: string,
  run: () => T,
  logScope: "caller" | "operation" = "caller",
): T {
  const caller = logScope === "caller" ? getActiveDiagnosticTraceContext() : undefined;
  const effective = withSpanOrigin(
    Object.freeze({ ...parent, traceFlags }),
    isLocalDiagnosticSpan(parent),
  );
  return caller
    ? spanParent.run({ caller, parent: effective }, run)
    : runWithAsyncStore(traceContext, effective, run);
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

export function runWithParticipantProcessingTrace<T>(run: () => T): T {
  const parent = getActiveDiagnosticTraceContext();
  return messageProcessingTrace.run(
    {
      parent,
      trace: parent ? createChildDiagnosticTraceContext(parent) : undefined,
      processed: false,
    },
    run,
  );
}

function getParticipantProcessingScope() {
  const scope = messageProcessingTrace.getStore();
  const active = getActiveDiagnosticTraceContext();
  return scope?.parent?.traceId === active?.traceId && scope?.parent?.spanId === active?.spanId
    ? scope
    : undefined;
}

export function getParticipantProcessingTrace(): DiagnosticTraceContext | undefined {
  return getParticipantProcessingScope()?.trace;
}

export function markParticipantProcessingReported(): DiagnosticTraceContext | undefined {
  const scope = getParticipantProcessingScope();
  if (scope) {
    scope.processed = true;
  }
  return scope?.trace;
}

export function hasParticipantProcessingReported(): boolean {
  return getParticipantProcessingScope()?.processed === true;
}
