import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

const MAX_FAILOVER_DETAIL_CANDIDATES = 12;
const MAX_FAILOVER_DETAIL_CHARS = 1_000;

function readProxiedDetail(error: Record<string, unknown> | undefined) {
  if (readStringField(error, "message")?.trim().toLowerCase() !== "provider returned error") {
    return undefined;
  }
  const raw = readStringField(asOptionalRecord(error?.metadata), "raw")?.trim();
  if (!raw) {
    return undefined;
  }
  const body = safeParseJsonRecord(raw);
  const inner = asOptionalRecord(body?.error) ?? body;
  const detail = inner
    ? [inner.message, inner.code, inner.type].filter((part) => typeof part === "string").join(" ")
    : raw;
  return detail || undefined;
}

export function readProxiedErrorMessage(message: string) {
  if (!message.includes("metadata") || !/provider returned error/i.test(message)) {
    return undefined;
  }
  const envelope = extractBalancedJsonPrefix(message, { openers: ["{"] });
  const body = envelope && safeParseJsonRecord(envelope.json);
  return readProxiedDetail(asOptionalRecord(body?.error) ?? body ?? undefined);
}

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
        } catch {
          // Non-JSON detail strings are still useful as direct classifier candidates.
        }
      }
    }
    return;
  }
  const record = asOptionalRecord(value);
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);
  const upstream = readProxiedDetail(record);
  if (upstream) {
    collectFailoverDetailCandidates(upstream, candidates, seen);
  }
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
