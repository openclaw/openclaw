import { sha256 } from "@noble/hashes/sha2.js";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export type RecordingBinding = {
  sessionKey: string;
  agentId: string;
  sessionId: string;
  expectedLeafEntryId: string | null;
  profileId: string;
  originalId: string;
  cursor: string | null;
  lifecycleRevision: string | null;
  destination: string;
};

function digest(...values: unknown[]) {
  return btoa(String.fromCharCode(...sha256(new TextEncoder().encode(JSON.stringify(values)))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function recordingPosition(
  scope: Pick<RecordingBinding, "sessionKey" | "sessionId">,
  leaf: string | null,
  lifecycle: string | null,
) {
  return digest(scope.sessionKey, scope.sessionId, leaf, lifecycle);
}

export function recordingAttemptId(
  binding: RecordingBinding,
  attempt: number,
  decodedCursor: unknown,
) {
  let generation = "empty";
  let sequence = -1;
  if (binding.cursor === null) {
    if (binding.expectedLeafEntryId !== null || !binding.lifecycleRevision) {
      return undefined;
    }
  } else {
    const cursor = asNullableRecord(decodedCursor);
    if (
      cursor?.version !== 1 ||
      cursor.sessionId !== binding.sessionId ||
      cursor.agentId !== binding.agentId ||
      typeof cursor.lastSeq !== "number" ||
      !Number.isSafeInteger(cursor.lastSeq) ||
      cursor.lastSeq < -1 ||
      typeof cursor.generation !== "string" ||
      !/^[a-f0-9]{32}$/.test(cursor.generation)
    ) {
      return undefined;
    }
    generation = cursor.generation;
    sequence = cursor.lastSeq;
  }
  return [
    "rc1",
    digest(binding.profileId, binding.agentId, binding.destination, binding.originalId),
    generation,
    sequence,
    recordingPosition(binding, binding.expectedLeafEntryId, binding.lifecycleRevision),
    attempt,
  ].join(".");
}

export function recordingRevisionTag(runId: string, destination: string) {
  return ["rc1", digest(runId.slice(0, runId.lastIndexOf("."))), destination].join(".");
}
