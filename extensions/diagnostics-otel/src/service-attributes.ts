import type { LogRecord } from "@opentelemetry/api-logs";
import { normalizeDiagnosticValue } from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventPayload,
  DiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { SECURITY_TARGET_NAME_VALUE_RE } from "./service-constants.js";
import { normalizeOtelLogString } from "./service-content-normalization.js";
import type { OtelDiagnosticEventPrivateData } from "./service-events.js";
import type { SecuritySeverityText } from "./service-types.js";

const DROPPED_OTEL_ATTRIBUTE_KEYS = new Set([
  "openclaw.callId",
  "openclaw.call_id",
  "openclaw.chatId",
  "openclaw.chat_id",
  "openclaw.messageId",
  "openclaw.message_id",
  "openclaw.parentSpanId",
  "openclaw.parent_span_id",
  "openclaw.runId",
  "openclaw.run_id",
  "openclaw.sessionId",
  "openclaw.session_id",
  "openclaw.sessionKey",
  "openclaw.session_key",
  "openclaw.spanId",
  "openclaw.span_id",
  "openclaw.toolCallId",
  "openclaw.tool_call_id",
  "openclaw.traceId",
  "openclaw.trace_id",
]);
const OTEL_LOG_IDENTITY_KEY_RE = /(?:sender[_.:-]?id|session[_.:-]?key)$/iu;
const IDENTITY_DETAIL_KEYS = new Set(
  [...DROPPED_OTEL_ATTRIBUTE_KEYS].map((key) => key.slice("openclaw.".length)),
);
const MAX_OTEL_LOG_ATTRIBUTE_COUNT = 64;
const MAX_OTEL_LOG_ATTRIBUTE_VALUE_CHARS = 4 * 1024;
const OTEL_LOG_RAW_ATTRIBUTE_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/u;
const OTEL_LOG_ATTRIBUTE_KEY_RE = /^[A-Za-z0-9_.:-]{1,96}$/u;
const BLOCKED_OTEL_LOG_ATTRIBUTE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function cronJobSpanAttributes(job: OtelDiagnosticEventPrivateData["cronJob"]) {
  if (!job) {
    return {};
  }
  return {
    "openclaw.cron.job_id": normalizeDiagnosticValue(job.id),
    ...(job.name && job.name.length <= 200 ? { "openclaw.cron.job_name": job.name } : {}),
  };
}

export function assignOptionalNumberAttrs(
  attributes: Record<string, string | number | boolean>,
  prefix: string,
  values: Record<string, number | undefined>,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) {
      attributes[`${prefix}${key}`] = value;
    }
  }
}

export function isOtelIdentityDetailKey(key: string): boolean {
  return IDENTITY_DETAIL_KEYS.has(key);
}

export function redactOtelAttributes(
  attributes: Record<string, string | number | boolean>,
  omitLogIdentities = false,
) {
  const redactedAttributes: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (
      DROPPED_OTEL_ATTRIBUTE_KEYS.has(key) ||
      (omitLogIdentities && OTEL_LOG_IDENTITY_KEY_RE.test(key))
    ) {
      continue;
    }
    redactedAttributes[key] = typeof value === "string" ? redactSensitiveText(value) : value;
  }
  return redactedAttributes;
}

function securityTargetNameAttr(value: string): string {
  const redacted = redactSensitiveText(value.trim());
  const redactedLower = redacted.toLowerCase();
  if (redactedLower.startsWith("agent:") || redactedLower.includes(":agent:")) {
    return "unknown";
  }
  return SECURITY_TARGET_NAME_VALUE_RE.test(redacted) ? redacted : "unknown";
}

function otelLogTimestampIso(timestamp: LogRecord["timestamp"]): string {
  if (timestamp instanceof Date) {
    return timestamp.toISOString();
  }
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return new Date(timestamp).toISOString();
  }
  if (Array.isArray(timestamp)) {
    const [seconds, nanoseconds] = timestamp;
    if (Number.isFinite(seconds) && Number.isFinite(nanoseconds)) {
      return new Date(seconds * 1000 + Math.trunc(nanoseconds / 1_000_000)).toISOString();
    }
  }
  return new Date().toISOString();
}

export function writeStdoutDiagnosticLogRecord(params: {
  logRecord: LogRecord;
  serviceName: string;
  traceContext?: DiagnosticTraceContext;
}): void {
  const { logRecord, serviceName, traceContext } = params;
  const line = {
    ts: otelLogTimestampIso(logRecord.timestamp),
    signal: "openclaw.diagnostic.log",
    "service.name": serviceName,
    severityText: logRecord.severityText,
    severityNumber: logRecord.severityNumber,
    body: logRecord.body,
    attributes: logRecord.attributes ?? {},
    ...(traceContext?.traceId ? { trace_id: traceContext.traceId } : {}),
    ...(traceContext?.spanId ? { span_id: traceContext.spanId } : {}),
    ...(traceContext?.traceFlags ? { trace_flags: traceContext.traceFlags } : {}),
  };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

export function assignOtelLogAttribute(
  attributes: Record<string, string | number | boolean>,
  key: string,
  value: string | number | boolean,
): void {
  if (Object.keys(attributes).length >= MAX_OTEL_LOG_ATTRIBUTE_COUNT) {
    return;
  }
  if (BLOCKED_OTEL_LOG_ATTRIBUTE_KEYS.has(key)) {
    return;
  }
  if (redactSensitiveText(key) !== key) {
    return;
  }
  if (!OTEL_LOG_ATTRIBUTE_KEY_RE.test(key)) {
    return;
  }
  if (typeof value === "string") {
    attributes[key] = normalizeOtelLogString(value, MAX_OTEL_LOG_ATTRIBUTE_VALUE_CHARS);
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    attributes[key] = value;
    return;
  }
  if (typeof value === "boolean") {
    attributes[key] = value;
  }
}

function assignOtelEventAttributes(
  attributes: Record<string, string | number | boolean>,
  eventAttributes: Record<string, string | number | boolean> | undefined,
  keyPrefix: string,
  normalizeString?: (value: string) => string,
): void {
  if (!eventAttributes) {
    return;
  }
  for (const [rawKey, value] of Object.entries(eventAttributes)) {
    if (Object.keys(attributes).length >= MAX_OTEL_LOG_ATTRIBUTE_COUNT) {
      break;
    }
    const key = rawKey.trim();
    if (
      BLOCKED_OTEL_LOG_ATTRIBUTE_KEYS.has(key) ||
      redactSensitiveText(key) !== key ||
      !OTEL_LOG_RAW_ATTRIBUTE_KEY_RE.test(key)
    ) {
      continue;
    }
    const normalized =
      typeof value === "string" && normalizeString ? normalizeString(value) : value;
    assignOtelLogAttribute(attributes, `${keyPrefix}${key}`, normalized);
  }
}

export function assignOtelLogEventAttributes(
  attributes: Record<string, string | number | boolean>,
  eventAttributes: Record<string, string | number | boolean> | undefined,
): void {
  assignOtelEventAttributes(attributes, eventAttributes, "openclaw.");
}

export function securitySeverityText(
  severity: Extract<DiagnosticEventPayload, { type: "security.event" }>["severity"],
): SecuritySeverityText {
  switch (severity) {
    case "critical":
      return "FATAL";
    case "high":
      return "ERROR";
    case "medium":
      return "WARN";
    case "info":
    case "low":
      return "INFO";
  }
  const unreachable: never = severity;
  return unreachable;
}

export function assignOtelSecurityAttributes(
  attributes: Record<string, string | number | boolean>,
  evt: Extract<DiagnosticEventPayload, { type: "security.event" }>,
): void {
  const assignOptionalNormalized = (key: string, value: string | undefined) => {
    if (value) {
      assignOtelLogAttribute(attributes, key, normalizeDiagnosticValue(value));
    }
  };
  assignOtelLogAttribute(attributes, "openclaw.security.event_id", evt.eventId);
  assignOtelLogAttribute(attributes, "openclaw.security.category", evt.category);
  assignOtelLogAttribute(
    attributes,
    "openclaw.security.action",
    normalizeDiagnosticValue(evt.action),
  );
  assignOtelLogAttribute(attributes, "openclaw.security.outcome", evt.outcome);
  assignOtelLogAttribute(attributes, "openclaw.security.severity", evt.severity);
  assignOptionalNormalized("openclaw.security.reason", evt.reason);
  if (evt.actor) {
    assignOtelLogAttribute(attributes, "openclaw.security.actor.kind", evt.actor.kind);
    assignOptionalNormalized("openclaw.security.actor.id_hash", evt.actor.idHash);
    assignOptionalNormalized("openclaw.security.actor.device_id_hash", evt.actor.deviceIdHash);
    assignOptionalNormalized("openclaw.security.actor.channel", evt.actor.channel);
    assignOptionalNormalized("openclaw.security.actor.role", evt.actor.role);
    if (evt.actor.scopes?.length) {
      assignOtelLogAttribute(
        attributes,
        "openclaw.security.actor.scopes",
        evt.actor.scopes.map((scope) => normalizeDiagnosticValue(scope)).join(","),
      );
    }
  }
  if (evt.target) {
    assignOtelLogAttribute(attributes, "openclaw.security.target.kind", evt.target.kind);
    assignOptionalNormalized("openclaw.security.target.id_hash", evt.target.idHash);
    if (evt.target.name) {
      assignOtelLogAttribute(
        attributes,
        "openclaw.security.target.name",
        securityTargetNameAttr(evt.target.name),
      );
    }
    assignOptionalNormalized("openclaw.security.target.owner", evt.target.owner);
  }
  if (evt.policy) {
    assignOptionalNormalized("openclaw.security.policy.id", evt.policy.id);
    if (evt.policy.decision) {
      assignOtelLogAttribute(attributes, "openclaw.security.policy.decision", evt.policy.decision);
    }
    assignOptionalNormalized("openclaw.security.policy.reason", evt.policy.reason);
  }
  if (evt.control) {
    assignOptionalNormalized("openclaw.security.control.id", evt.control.id);
    if (evt.control.family) {
      assignOtelLogAttribute(attributes, "openclaw.security.control.family", evt.control.family);
    }
  }
  assignOtelEventAttributes(
    attributes,
    evt.attributes,
    "openclaw.security.attribute.",
    normalizeDiagnosticValue,
  );
}
