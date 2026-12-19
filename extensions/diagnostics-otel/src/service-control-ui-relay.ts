import { ROOT_CONTEXT, SpanKind, TraceFlags, trace, type HrTime } from "@opentelemetry/api";
import type { LogRecord, SeverityNumber } from "@opentelemetry/api-logs";
import type { Resource } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { redactOtelAttributes } from "./service-attributes.js";

/** Gateway method the Control UI's Faro transport calls with one Faro payload batch. */
export const CONTROL_UI_TELEMETRY_EXPORT_METHOD = "diagnostics.otel.controlUi.export";

const MAX_SPANS = 512;
const MAX_LOG_ITEMS = 200;
/** Batches a starting Gateway holds for the exporter; the oldest go first past this. */
const MAX_HELD_BATCHES = 16;
const MAX_ATTRIBUTES = 64;
const MAX_SPAN_EVENTS = 16;
const MAX_STRING_CHARS = 1024;
const MAX_STACK_FRAMES = 32;
const HEX_TRACE_ID_RE = /^(?!0{32})[0-9a-f]{32}$/u;
const HEX_SPAN_ID_RE = /^(?!0{16})[0-9a-f]{16}$/u;
const ATTRIBUTE_KEY_RE = /^[A-Za-z0-9_.:-]{1,96}$/u;
const NANOS_RE = /^\d{1,20}$/u;
// A path segment that reads like a route word; anything else (ids, session keys) becomes ":id".
const ROUTE_WORD_RE = /^[A-Za-z_.-]{1,48}$/u;
const SEVERITY = { INFO: 9 as SeverityNumber, ERROR: 17 as SeverityNumber };
// Attributes that can quote user text (OTel recordException copies Error.message here).
const CONTENT_KEYS = new Set(["exception.message"]);

type Attributes = Record<string, string | number | boolean>;

export type ControlUiTelemetrySink = {
  resource: Resource;
  /** Same opt-in as Gateway log bodies: exception messages can quote user text. */
  captureContent: boolean;
  exportSpan: (span: ReadableSpan) => void;
  emitLog?: (record: LogRecord) => void;
};

export class ControlUiTelemetryInputError extends Error {}

/**
 * Browser telemetry is untrusted. Keep identifiers and secrets out of URLs before export:
 * drop query and fragment, keep only the first two path segments when they are route words
 * (`/chat/main`, `/api/sessions`), and reduce every other segment to ":id". Later segments are
 * route parameters such as readable session names (`/chat/main/standup`).
 */
function templateTelemetryUrl(value: string): string {
  const withoutQuery = value.split(/[?#]/u, 1)[0] ?? "";
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu.exec(withoutQuery)?.[0] ?? "";
  const path = withoutQuery.slice(scheme.length);
  let kept = 0;
  return (
    scheme +
    path
      .split("/")
      .map((segment) => {
        if (segment === "") {
          return segment;
        }
        kept += 1;
        return kept <= 2 && ROUTE_WORD_RE.test(segment) ? segment : ":id";
      })
      .join("/")
  );
}

function clip(value: string): string {
  return value.length > MAX_STRING_CHARS ? value.slice(0, MAX_STRING_CHARS) : value;
}

function sanitizeString(value: string): string {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|\/)/iu.test(value) ? templateTelemetryUrl(value) : clip(value);
}

function sanitizeAttributes(attributes: Attributes, captureContent: boolean): Attributes {
  const sanitized: Attributes = {};
  for (const [key, value] of Object.entries(attributes).slice(0, MAX_ATTRIBUTES)) {
    if (ATTRIBUTE_KEY_RE.test(key) && (captureContent || !CONTENT_KEYS.has(key))) {
      sanitized[key] = typeof value === "string" ? sanitizeString(value) : value;
    }
  }
  return redactOtelAttributes(sanitized);
}

/** OTLP JSON `[{key, value: {stringValue|intValue|doubleValue|boolValue}}]`; other value types drop. */
function readOtlpAttributes(raw: unknown): Attributes {
  const attributes: Attributes = {};
  if (!Array.isArray(raw)) {
    return attributes;
  }
  for (const entry of raw.slice(0, MAX_ATTRIBUTES)) {
    if (!isRecord(entry) || typeof entry.key !== "string" || !isRecord(entry.value)) {
      continue;
    }
    const { stringValue, intValue, doubleValue, boolValue } = entry.value;
    const numeric = typeof intValue === "string" ? Number(intValue) : (intValue ?? doubleValue);
    if (typeof stringValue === "string") {
      attributes[entry.key] = stringValue;
    } else if (typeof numeric === "number" && Number.isFinite(numeric)) {
      attributes[entry.key] = numeric;
    } else if (typeof boolValue === "boolean") {
      attributes[entry.key] = boolValue;
    }
  }
  return attributes;
}

function readHrTime(raw: unknown): HrTime | undefined {
  const nanos = typeof raw === "number" ? String(Math.trunc(raw)) : raw;
  if (typeof nanos !== "string" || !NANOS_RE.test(nanos)) {
    return undefined;
  }
  const value = BigInt(nanos);
  return [Number(value / 1_000_000_000n), Number(value % 1_000_000_000n)];
}

function hrTimeDiff(start: HrTime, end: HrTime): HrTime {
  const nanos = Math.max(0, (end[0] - start[0]) * 1e9 + (end[1] - start[1]));
  return [Math.floor(nanos / 1e9), nanos % 1e9];
}

function readSpan(
  raw: unknown,
  scopeName: string,
  sink: ControlUiTelemetrySink,
): ReadableSpan | undefined {
  if (!isRecord(raw) || typeof raw.name !== "string") {
    return undefined;
  }
  const { traceId, spanId, parentSpanId } = raw;
  if (
    typeof traceId !== "string" ||
    typeof spanId !== "string" ||
    !HEX_TRACE_ID_RE.test(traceId) ||
    !HEX_SPAN_ID_RE.test(spanId)
  ) {
    return undefined;
  }
  const startTime = readHrTime(raw.startTimeUnixNano);
  const endTime = readHrTime(raw.endTimeUnixNano);
  if (!startTime || !endTime) {
    return undefined;
  }
  const kind =
    typeof raw.kind === "number" && raw.kind >= 1 && raw.kind <= 5
      ? ((raw.kind - 1) as SpanKind)
      : SpanKind.INTERNAL;
  const statusCode = isRecord(raw.status) ? raw.status.code : undefined;
  const events = (Array.isArray(raw.events) ? raw.events : [])
    .slice(0, MAX_SPAN_EVENTS)
    .flatMap((event: unknown) => {
      const time = isRecord(event) ? readHrTime(event.timeUnixNano) : undefined;
      return isRecord(event) && typeof event.name === "string" && time
        ? [
            {
              name: clip(event.name),
              time,
              attributes: sanitizeAttributes(
                readOtlpAttributes(event.attributes),
                sink.captureContent,
              ),
            },
          ]
        : [];
    });
  const spanContext = { traceId, spanId, traceFlags: TraceFlags.SAMPLED };
  return {
    name: sanitizeString(raw.name),
    kind,
    spanContext: () => spanContext,
    ...(typeof parentSpanId === "string" && HEX_SPAN_ID_RE.test(parentSpanId)
      ? {
          parentSpanContext: {
            traceId,
            spanId: parentSpanId,
            traceFlags: TraceFlags.SAMPLED,
            isRemote: true,
          },
        }
      : {}),
    startTime,
    endTime,
    duration: hrTimeDiff(startTime, endTime),
    // OTLP status codes match the API enum: 0 unset, 1 ok, 2 error.
    status: { code: statusCode === 1 || statusCode === 2 ? statusCode : 0 },
    attributes: sanitizeAttributes(readOtlpAttributes(raw.attributes), sink.captureContent),
    links: [],
    events,
    ended: true,
    resource: sink.resource,
    instrumentationScope: { name: scopeName },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

function* readSpans(traces: unknown, sink: ControlUiTelemetrySink): Generator<ReadableSpan> {
  const resourceSpans =
    isRecord(traces) && Array.isArray(traces.resourceSpans) ? traces.resourceSpans : [];
  for (const entry of resourceSpans) {
    const scopeSpans = isRecord(entry) && Array.isArray(entry.scopeSpans) ? entry.scopeSpans : [];
    for (const scope of scopeSpans) {
      if (!isRecord(scope) || !Array.isArray(scope.spans)) {
        continue;
      }
      const scopeName =
        isRecord(scope.scope) && typeof scope.scope.name === "string"
          ? clip(scope.scope.name)
          : "control-ui";
      for (const raw of scope.spans) {
        const span = readSpan(raw, scopeName, sink);
        if (span) {
          yield span;
        }
      }
    }
  }
}

function readMetaAttributes(meta: unknown): Attributes {
  const attributes: Attributes = { "openclaw.source": "control-ui" };
  if (!isRecord(meta)) {
    return attributes;
  }
  const read = (group: unknown, field: string) =>
    isRecord(group) && typeof group[field] === "string" ? group[field] : undefined;
  const entries: Array<[string, string | undefined]> = [
    ["session.id", read(meta.session, "id")],
    ["app.version", read(meta.app, "version")],
    ["browser.name", read(meta.browser, "name")],
    ["browser.version", read(meta.browser, "version")],
    ["page.url", read(meta.page, "url")],
    ["view.name", read(meta.view, "name")],
  ];
  for (const [key, value] of entries) {
    if (value) {
      attributes[key] = value;
    }
  }
  return attributes;
}

function readTimestamp(raw: unknown): Date | undefined {
  const time = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(time) ? new Date(time) : undefined;
}

function readLogItem(
  kind: "exception" | "measurement" | "event",
  raw: Record<string, unknown>,
  captureContent: boolean,
): { body: string; severity: "INFO" | "ERROR"; attributes: Attributes } | undefined {
  const attributes: Attributes = {};
  if (kind === "exception") {
    const type = typeof raw.type === "string" ? raw.type : "Error";
    const message = captureContent && typeof raw.value === "string" ? raw.value : undefined;
    attributes["exception.type"] = type;
    if (message !== undefined) {
      attributes["exception.message"] = message;
    }
    const frames =
      isRecord(raw.stacktrace) && Array.isArray(raw.stacktrace.frames) ? raw.stacktrace.frames : [];
    const stack = frames
      .slice(0, MAX_STACK_FRAMES)
      .flatMap((frame: unknown) =>
        isRecord(frame)
          ? [
              `at ${typeof frame.function === "string" ? frame.function : "?"} (${
                typeof frame.filename === "string" ? templateTelemetryUrl(frame.filename) : "?"
              }:${typeof frame.lineno === "number" ? frame.lineno : "?"}:${
                typeof frame.colno === "number" ? frame.colno : "?"
              })`,
            ]
          : [],
      )
      .join("\n");
    if (stack) {
      attributes["exception.stacktrace"] = stack;
    }
    return {
      body: message === undefined ? type : `${type}: ${message}`,
      severity: "ERROR",
      attributes,
    };
  }
  if (kind === "measurement") {
    const type = typeof raw.type === "string" ? raw.type : "measurement";
    for (const [name, value] of Object.entries(isRecord(raw.values) ? raw.values : {})) {
      if (typeof value === "number" && Number.isFinite(value)) {
        attributes[`${type}.${name}`] = value;
      }
    }
    attributes["measurement.type"] = type;
    return { body: `measurement ${type}`, severity: "INFO", attributes };
  }
  if (typeof raw.name !== "string") {
    return undefined;
  }
  attributes["event.name"] = raw.name;
  if (typeof raw.domain === "string") {
    attributes["event.domain"] = raw.domain;
  }
  for (const [name, value] of Object.entries(isRecord(raw.attributes) ? raw.attributes : {})) {
    if (typeof value === "string") {
      attributes[`event.${name}`] = value;
    }
  }
  return { body: `event ${raw.name}`, severity: "INFO", attributes };
}

function logContextFor(item: Record<string, unknown>) {
  const traceContext = isRecord(item.trace) ? item.trace : undefined;
  const traceId = traceContext?.trace_id;
  const spanId = traceContext?.span_id;
  if (
    typeof traceId !== "string" ||
    typeof spanId !== "string" ||
    !HEX_TRACE_ID_RE.test(traceId) ||
    !HEX_SPAN_ID_RE.test(spanId)
  ) {
    return undefined;
  }
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

/**
 * The diagnostics service binds a sink while Control UI tracing is effective. A restarting Gateway
 * advertises the relay before its service starts, so until a start settles the relay holds a few
 * batches and exports them once the sink binds; a start that leaves tracing off drops them.
 */
export function createControlUiTelemetryRelay() {
  let sink: ControlUiTelemetrySink | undefined;
  let starting = true;
  let held: Record<string, unknown>[] = [];
  let dropped = 0;
  const relay = (body: unknown): { spans: number; logs: number } => {
    if (!isRecord(body)) {
      throw new ControlUiTelemetryInputError("Expected a Faro payload object.");
    }
    const current = sink;
    if (!current) {
      if (starting) {
        held.push(body);
        if (held.length > MAX_HELD_BATCHES) {
          held.shift();
          dropped += 1;
        }
      }
      return { spans: 0, logs: 0 };
    }
    return exportBatch(body, current);
  };
  return {
    bind(next: ControlUiTelemetrySink | undefined) {
      sink = next;
      if (!next) {
        return;
      }
      const queued = held;
      held = [];
      for (const body of queued) {
        try {
          exportBatch(body, next);
        } catch (error) {
          if (!(error instanceof ControlUiTelemetryInputError)) {
            throw error;
          }
          dropped += 1;
        }
      }
    },
    /** Runs one service start; returns how many held batches overflowed or failed to export. */
    async starting(start: () => Promise<void>): Promise<number> {
      starting = true;
      try {
        await start();
      } finally {
        starting = false;
        held = [];
      }
      const lost = dropped;
      dropped = 0;
      return lost;
    },
    /** Whether the relay accepts batches: tracing is on, or a start has not settled yet. */
    get accepting() {
      return sink !== undefined || starting;
    },
    /** Exports one Faro payload; returns how many spans and log records were accepted. */
    relay,
  };
}

function exportBatch(
  body: Record<string, unknown>,
  current: ControlUiTelemetrySink,
): { spans: number; logs: number } {
  const spans = [...readSpans(body.traces, current)];
  const logItems = (["exception", "measurement", "event"] as const).flatMap((kind) => {
    const list = body[`${kind}s`];
    return Array.isArray(list) ? list.filter(isRecord).map((raw) => ({ kind, raw })) : [];
  });
  if (spans.length > MAX_SPANS || logItems.length > MAX_LOG_ITEMS) {
    throw new ControlUiTelemetryInputError(
      `Send at most ${MAX_SPANS} spans and ${MAX_LOG_ITEMS} log items per batch.`,
    );
  }
  for (const span of spans) {
    current.exportSpan(span);
  }
  let logs = 0;
  if (current.emitLog) {
    const metaAttributes = readMetaAttributes(body.meta);
    for (const { kind, raw } of logItems) {
      const parsed = readLogItem(kind, raw, current.captureContent);
      if (!parsed) {
        continue;
      }
      const attributes = sanitizeAttributes(
        { ...metaAttributes, ...parsed.attributes },
        current.captureContent,
      );
      const context = logContextFor(raw);
      const timestamp = readTimestamp(raw.timestamp);
      current.emitLog({
        body: clip(redactSensitiveText(parsed.body)),
        severityText: parsed.severity,
        severityNumber: SEVERITY[parsed.severity],
        attributes,
        ...(timestamp ? { timestamp } : {}),
        ...(context ? { context } : {}),
      });
      logs += 1;
    }
  }
  return { spans: spans.length, logs };
}

export type ControlUiTelemetryRelay = ReturnType<typeof createControlUiTelemetryRelay>;
