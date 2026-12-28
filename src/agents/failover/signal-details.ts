import { extractBalancedJsonFragments } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { FailoverSignal } from "./signal.js";

const NAMED_VALUE =
  /\b(?:invalid (?:choice|value)|unsupported value)\s+for\s+["'`]?[\w.[\]-]+["'`]?\s*:?\s*$/iu;
const REJECTED_INPUT =
  /\b(?:invalid (?:request|choice|value)|unsupported value|param(?:eter)? incorrect)\s*:?\s*$/iu;

function withoutNamedScalars(prose: string): string {
  return prose.replace(
    /(\b(?:invalid (?:choice|value)|unsupported value)\s+for\s+["'`]?[\w.[\]-]+["'`]?\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/giu,
    "$1(omitted)",
  );
}

function isFailureEnvelope(value: unknown): boolean {
  const record = asOptionalRecord(value);
  return Boolean(
    record?.error || (record?.attempts != null && typeof record.attempts !== "number"),
  );
}

function cleanDiagnostic(json: string, depth: number): string {
  const envelope = safeParseJsonRecord(json);
  if (!envelope) {
    return json;
  }
  let changed = false;
  try {
    const cleaned = JSON.stringify(envelope, function (this: unknown, key, field: unknown) {
      if (key === "received") {
        const parent = asOptionalRecord(this);
        const label = parent?.error ?? parent?.message;
        if (
          typeof label === "string" &&
          /^(?:input )?validation (?:failed|error)[.!:]?$/iu.test(label.trim())
        ) {
          changed = true;
          return "(omitted)";
        }
      }
      if (
        typeof field !== "string" ||
        !["message", "details", "detail", "body", "error"].includes(key)
      ) {
        return field;
      }
      const prose = withoutRejectedInput(field, depth + 1);
      changed ||= prose !== field;
      return prose;
    });
    return changed ? cleaned : json;
  } catch {
    return json;
  }
}

// Only complete values named by a validator or followed by its list of
// alternatives are input. Leave ambiguous diagnostics and service errors intact.
export function withoutRejectedInput(raw: string, depth = 0): string {
  if (
    depth > 4 ||
    (!raw.includes('"') && !raw.includes("'")) ||
    !/\b(?:invalid|unsupported|incorrect|validation)\b/iu.test(raw)
  ) {
    return raw;
  }
  let text = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of extractBalancedJsonFragments(raw, {
    skipQuotedOpeners: true,
  })) {
    if (!json.includes('"')) {
      continue;
    }
    const prefix = raw.slice(offset, startIndex);
    const echoed =
      NAMED_VALUE.test(prefix) ||
      (REJECTED_INPUT.test(prefix) &&
        /^\s*[.,;]?\s*supported values(?: are)?:/iu.test(raw.slice(endIndex + 1)));
    let value = json;
    if (echoed) {
      const data = safeParseJson(json);
      if (
        Array.isArray(data)
          ? !data.some(isFailureEnvelope)
          : asOptionalRecord(data) && !isFailureEnvelope(data)
      ) {
        value = "(omitted)";
      }
    } else {
      value = cleanDiagnostic(json, depth);
    }
    text += withoutNamedScalars(prefix) + value;
    offset = endIndex + 1;
  }
  return text + withoutNamedScalars(raw.slice(offset));
}

// Scope the filtered text to classification. Preserve the original signal
// for display, effort negotiation and retry timing.
export function classificationSignal(input: FailoverSignal): FailoverSignal {
  const message = input.message && withoutRejectedInput(input.message);
  const details = input.details?.map((detail) => withoutRejectedInput(detail));
  return message === input.message && !details ? input : { ...input, message, details };
}

const MAX_FAILOVER_DETAIL_CANDIDATES = 12;
const MAX_FAILOVER_DETAIL_CHARS = 1_000;

function collectFailoverDetailCandidates(
  value: unknown,
  candidates: string[],
  seen: Set<object>,
): void {
  if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
    return;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const normalized = truncateUtf16Safe(String(value).trim(), MAX_FAILOVER_DETAIL_CHARS);
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          collectFailoverDetailCandidates(JSON.parse(trimmed) as unknown, candidates, seen);
        } catch {}
      }
    }
    return;
  }
  const record = asOptionalRecord(value);
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);
  for (const key of ["message", "param", "code", "type", "error", "detail", "body"]) {
    collectFailoverDetailCandidates(record[key], candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      return;
    }
  }
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  const candidates: string[] = [];
  const seen = new Set<object>();
  for (const value of values) {
    collectFailoverDetailCandidates(value, candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      break;
    }
  }
  return candidates.length > 0 ? candidates : undefined;
}
