import { projectProviderError } from "@openclaw/ai/internal/shared";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  FAILOVER_DETAIL_KEYS,
  providerErrorParts,
  retryDetailKeys,
} from "../../shared/assistant-error-format.js";
import { withoutRejectedInput } from "../embedded-agent-helpers/thinking-rejection.js";

const MAX_FAILOVER_DETAIL_CANDIDATES = 12;
const MAX_FAILOVER_DETAIL_CHARS = 1_000;

function sdkField(record: Record<string, unknown>, key: string) {
  return record[key];
}

function collectFailoverDetailCandidates(
  value: unknown,
  candidates: string[],
  seen: Set<object>,
  read: typeof sdkField,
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
        collectFailoverDetailCandidates(JSON.parse(trimmed) as unknown, candidates, seen, read);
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
    collectFailoverDetailCandidates(read(record, key), candidates, seen, read);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      return;
    }
  }
}

function ownValue(record: object, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

// Walk only diagnostic fields in the bounded preview. A key budget can
// shorten any nested list while leaving valid JSON and a plausible last item.
function retainCompleteAttempts(source: unknown, preview: unknown, response = false): boolean {
  if (!source || typeof source !== "object") {
    return true;
  }
  if (Array.isArray(source) && Array.isArray(preview)) {
    // A shortened proxy history invalidates only its own diagnostic.
    // Keep independent waits in the list and on the enclosing attempt.
    for (const [index, entry] of preview.entries()) {
      if (!retainCompleteAttempts(ownValue(source, index), entry)) {
        preview[index] = null;
      }
    }
    return true;
  }
  const record = asOptionalRecord(preview);
  if (!record) {
    return false;
  }
  const attempts = ownValue(source, "attempts");
  if (Array.isArray(attempts)) {
    const entries = record.attempts;
    const last = asOptionalRecord(ownValue(attempts, attempts.length - 1));
    if (
      !last ||
      !Array.isArray(entries) ||
      entries.length !== attempts.length ||
      !retainCompleteAttempts(last, entries.at(-1))
    ) {
      return false;
    }
  }
  for (const key of retryDetailKeys(response)) {
    if (!retainCompleteAttempts(ownValue(source, key), record[key], key === "response")) {
      return false;
    }
  }
  return true;
}

// Thrown errors can keep the attempts in the response body and expose only
// a headline as the message. Reuse the SDK's bounded, redacted projection.
function projectedAttemptBody(source: unknown): string | undefined {
  const record = asOptionalObjectRecord(source);
  if (!record) {
    return undefined;
  }
  for (const body of [asOptionalRecord(ownValue(record, "error")), record]) {
    if (body && Array.isArray(ownValue(body, "attempts"))) {
      const text = projectProviderError({ error: body }).errorBody;
      const preview = text && safeParseJsonRecord(text);
      return preview && retainCompleteAttempts(body, preview) ? JSON.stringify(preview) : undefined;
    }
  }
  return undefined;
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  return extractDetails(sdkField, values);
}

function extractDetails(read: typeof sdkField, values: unknown[]): string[] | undefined {
  const candidates: string[] = [];
  const seen = new Set<object>();
  for (const value of values) {
    const body = projectedAttemptBody(value);
    if (body) {
      collectFailoverDetailCandidates(body, candidates, seen, read);
    }
    collectFailoverDetailCandidates(value, candidates, seen, read);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      break;
    }
  }
  return candidates.length > 0 ? candidates : undefined;
}

// Classification reads the SDK's exposed properties, including inherited
// accessors. Timing is a separate probe and must not invoke getters again.
export function readDirectErrorDetails(error: unknown, purpose: "classification" | "timing") {
  const record = asOptionalObjectRecord(error);
  if (!record) {
    return undefined;
  }
  const read = purpose === "classification" ? sdkField : ownValue;
  const param = read(record, "param");
  const { response, bodyValue } = providerErrorParts(record);
  const bodies =
    purpose === "timing" ? [bodyValue] : [read(record, "errorBody"), read(record, "body")];
  // A thrown SDK error can expose just the wrapper status. Use the same
  // response as timing, but only admit its bounded attempt diagnostic.
  if (purpose === "classification" && response && bodies.every((body): boolean => body == null)) {
    bodies.push(
      projectedAttemptBody(
        typeof bodyValue === "string" ? safeParseJsonRecord(bodyValue) : bodyValue,
      ),
    );
  }
  return extractDetails(read, [
    param,
    ...bodies,
    read(record, "detail"),
    read(record, "error"),
    Array.isArray(ownValue(record, "attempts")) ? projectedAttemptBody(record) : undefined,
  ]);
}
