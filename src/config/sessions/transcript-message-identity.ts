import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";

export function readMessageIdempotencyKey(message: unknown): string | null {
  return normalizeNullableString(asOptionalRecord(message)?.idempotencyKey);
}

export function readTranscriptRunMetadata(message: object) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
}

export function matchTranscriptRun(
  message: object,
  runId: string | undefined,
): "turn" | "steer" | undefined {
  if (runId === undefined) {
    return undefined;
  }
  const metadata = readTranscriptRunMetadata(message);
  if (metadata?.steerTargetRunId === runId) {
    return "steer";
  }
  return metadata?.runId === runId ? "turn" : undefined;
}
