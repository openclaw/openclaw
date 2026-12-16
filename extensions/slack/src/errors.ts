import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import {
  isRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const NO_ERROR_DETAIL = "no error detail";
const MAX_ERROR_CAUSE_DEPTH = 32;

type SlackWebApiErrorData = {
  error?: unknown;
  needed?: unknown;
  response_metadata?: {
    scopes?: unknown;
    acceptedScopes?: unknown;
  };
};

export function getSlackWebApiErrorData(error: unknown): SlackWebApiErrorData | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  // SAFETY: Slack attaches data to Error; the object check and consumer coercers validate its fields.
  const data = (error as Error & { data?: SlackWebApiErrorData }).data;
  return data && typeof data === "object" ? data : undefined;
}

export function enrichSlackWebApiError(err: unknown): unknown {
  if (!(err instanceof Error)) {
    return err;
  }
  const data = getSlackWebApiErrorData(err);
  const code = normalizeOptionalString(data?.error);
  if (!code) {
    return err;
  }
  const details: string[] = [];
  const needed = normalizeOptionalString(data?.needed);
  if (needed) {
    details.push(`needed: ${needed}`);
  }
  const scopes = normalizeTrimmedStringList(data?.response_metadata?.scopes);
  if (scopes.length) {
    details.push(`granted: ${scopes.join(", ")}`);
  }
  const acceptedScopes = normalizeTrimmedStringList(data?.response_metadata?.acceptedScopes);
  if (acceptedScopes.length) {
    details.push(`accepted: ${acceptedScopes.join(", ")}`);
  }
  const message = `${err.message || `An API error occurred: ${code}`}${
    details.length ? ` (${details.join("; ")})` : ""
  }`;
  return message === err.message ? err : new Error(message, { cause: err });
}

function addStringDetail(details: string[], label: string, value: unknown) {
  if (typeof value !== "string") {
    return;
  }
  const trimmed = redactSensitiveText(value.trim());
  if (trimmed) {
    details.push(label ? `${label}: ${trimmed}` : trimmed);
  }
}

function addScalarDetail(details: string[], label: string, value: unknown) {
  if (typeof value === "string") {
    addStringDetail(details, label, value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    details.push(`${label}: ${String(value)}`);
  }
}

function addStringListDetail(details: string[], label: string, value: unknown) {
  if (!Array.isArray(value)) {
    return;
  }
  const entries: string[] = [];
  for (const entry of value) {
    addStringDetail(entries, "", entry);
  }
  if (entries.length) {
    details.push(`${label}: ${entries.join(", ")}`);
  }
}

function safeStringify(value: unknown): string | undefined {
  const seen = new WeakSet<object>();
  try {
    const result = JSON.stringify(value, (_key, nested) => {
      if (typeof nested !== "object" || nested === null) {
        return nested;
      }
      if (seen.has(nested)) {
        return "[Circular]";
      }
      seen.add(nested);
      return nested;
    });
    return result ? redactSensitiveText(result) : undefined;
  } catch {
    return undefined;
  }
}

function addSlackResponseMetadata(details: string[], value: unknown) {
  if (!isRecord(value)) {
    return;
  }
  addStringListDetail(details, "scopes", value.scopes);
  addStringListDetail(details, "accepted", value.acceptedScopes);
  for (const [key, label] of [
    ["messages", "slack message"],
    ["warnings", "slack warning"],
  ] as const) {
    const entries = value[key];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        addStringDetail(details, label, entry);
      }
    }
  }
}

function addSlackDataDetails(details: string[], value: unknown) {
  if (!isRecord(value)) {
    return;
  }
  addScalarDetail(details, "slack error", value.error);
  addScalarDetail(details, "needed", value.needed);
  addScalarDetail(details, "provided", value.provided);
  addSlackResponseMetadata(details, value.response_metadata);
}

function addRecordDetails(details: string[], value: Record<string, unknown>) {
  addScalarDetail(details, "code", value.code);
  addScalarDetail(details, "status", value.status);
  addScalarDetail(details, "statusCode", value.statusCode);
  addScalarDetail(details, "statusMessage", value.statusMessage);
  addScalarDetail(details, "retryAfter", value.retryAfter);
  addScalarDetail(details, "errno", value.errno);
  addScalarDetail(details, "syscall", value.syscall);
  addScalarDetail(details, "hostname", value.hostname);
  addScalarDetail(details, "type", value.type);
  addStringDetail(details, "statusText", value.statusText);
  addStringDetail(details, "body", value.body);
  addSlackDataDetails(details, value.data);
  if (isRecord(value.response)) {
    addScalarDetail(details, "response status", value.response.status);
    addStringDetail(details, "response statusText", value.response.statusText);
    addSlackDataDetails(details, value.response.data);
  }
}

function collectSlackErrorDetails(error: unknown, seen: Set<Error>): string[] {
  const details: string[] = [];
  if (error === undefined || error === null) {
    return details;
  }
  if (typeof error === "string") {
    addStringDetail(details, "", error);
    return details;
  }
  if (error instanceof Error) {
    addStringDetail(details, "", error.message || error.name);
    if (error.cause !== undefined) {
      const cause = formatSlackErrorWithCauses(error.cause, "", seen);
      if (cause) {
        details.push(`cause: ${cause}`);
      }
    }
  }
  if (isRecord(error)) {
    addRecordDetails(details, error);
  }
  return details;
}

function formatSlackErrorWithCauses(error: unknown, fallback: string, seen: Set<Error>): string {
  if (error instanceof Error) {
    if (seen.has(error)) {
      return "[Circular]";
    }
    // Error.cause can be cyclic or arbitrarily deep; reporting must not overflow the stack.
    if (seen.size >= MAX_ERROR_CAUSE_DEPTH) {
      return "[Cause chain truncated]";
    }
    seen.add(error);
  }
  const details = collectSlackErrorDetails(error, seen);
  if (details.length > 0) {
    return details.join("; ");
  }
  if (error === undefined || error === null) {
    return fallback;
  }
  if (typeof error === "string" && !error.trim()) {
    return fallback;
  }
  return safeStringify(error) ?? fallback;
}

export function formatSlackError(error: unknown, fallback = NO_ERROR_DETAIL): string {
  return formatSlackErrorWithCauses(error, fallback, new Set<Error>());
}
