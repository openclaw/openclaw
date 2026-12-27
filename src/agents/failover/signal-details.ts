import { projectProviderError } from "@openclaw/ai/internal/shared";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { withoutRejectedInput } from "../embedded-agent-helpers/thinking-rejection.js";
import { FAILOVER_DETAIL_KEYS } from "./classification-rules.js";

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
    const trimmed = String(value).trim();
    // Clipping can remove the closing quote and make a confirmed rejected
    // value look like a separate service failure in the detail copy.
    const normalized = truncateUtf16Safe(
      trimmed.length > MAX_FAILOVER_DETAIL_CHARS
        ? withoutRejectedInput(trimmed, "detail")
        : trimmed,
      MAX_FAILOVER_DETAIL_CHARS,
    );
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        collectFailoverDetailCandidates(JSON.parse(trimmed) as unknown, candidates, seen);
      } catch {}
    }
    return;
  }
  const record = asOptionalRecord(value);
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);
  for (const key of FAILOVER_DETAIL_KEYS) {
    collectFailoverDetailCandidates(record[key], candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      return;
    }
  }
}

// Thrown errors can keep the attempts in the response body and expose only
// a headline as the message. Reuse the SDK's bounded, redacted projection.
export function projectedAttemptBody(source: unknown): string | undefined {
  const record = asOptionalObjectRecord(source);
  if (!record) {
    return undefined;
  }
  const nested = asOptionalRecord(Object.getOwnPropertyDescriptor(record, "error")?.value);
  for (const body of [nested, record]) {
    const attempts: unknown = body && Object.getOwnPropertyDescriptor(body, "attempts")?.value;
    if (Array.isArray(attempts)) {
      // A bounded preview can lose the last attempt to the character or
      // key limit. Earlier diagnostics must never stand in for that failure.
      const preview = projectProviderError({ error: body }).errorBody;
      const projected = preview && safeParseJsonRecord(preview)?.attempts;
      return Array.isArray(projected) &&
        projected.length === attempts.length &&
        asOptionalRecord(projected.at(-1))
        ? preview
        : undefined;
    }
  }
  return undefined;
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  const candidates: string[] = [];
  const seen = new Set<object>();
  for (const value of values) {
    const body = projectedAttemptBody(value);
    if (body) {
      collectFailoverDetailCandidates(body, candidates, seen);
    }
    collectFailoverDetailCandidates(value, candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      break;
    }
  }
  return candidates.length > 0 ? candidates : undefined;
}
