import { createHash } from "node:crypto";
import type { Static } from "typebox";
import type { ChatRecordingRecoverParamsSchema } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { parseRawTranscriptCursor } from "./session-transcript-raw-cursor.js";

type RecordingRequest = Static<typeof ChatRecordingRecoverParamsSchema>;
export type RecordingScope = { sessionKey: string; sessionId: string };

function digest(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("base64url");
}

export function recordingPosition(
  scope: RecordingScope,
  leaf: string | null,
  lifecycle: string | null,
) {
  return digest([scope.sessionKey, scope.sessionId, leaf, lifecycle]);
}

export function recordingRunId(
  request: Omit<RecordingRequest, "idempotencyKey">,
  profileId: string,
) {
  const { recordingAttempt: binding, agentId, expectedLeafEntryId } = request;
  const cursor = binding.cursor === null ? null : parseRawTranscriptCursor(binding.cursor);
  if (
    cursor
      ? cursor.sessionId !== request.sessionId ||
        cursor.agentId !== agentId ||
        !/^[a-f0-9]{32}$/.test(cursor.generation)
      : binding.cursor !== null || expectedLeafEntryId !== null || !binding.lifecycleRevision
  ) {
    return undefined;
  }
  const position = recordingPosition(request, expectedLeafEntryId, binding.lifecycleRevision);
  const owner = digest([profileId, agentId, binding.destination, binding.originalId]);
  return [
    "rc1",
    owner,
    cursor?.generation ?? "empty",
    cursor?.lastSeq ?? -1,
    position,
    binding.attempt,
  ].join(".");
}

export function recordingRevisionTag(runId: string, destination: string) {
  const original = runId.slice(0, runId.lastIndexOf("."));
  return ["rc1", digest([original]), destination].join(".");
}

export function parseRecordingKey(key: string) {
  if (!key.startsWith("rc1.")) {
    return undefined;
  }
  const match =
    /^(rc1\.[A-Za-z0-9_-]{43}\.([a-f0-9]{32}|empty)\.(-?\d{1,16})\.([A-Za-z0-9_-]{43}))\.(\d{1,4}):user$/.exec(
      key,
    );
  if (!match) {
    return undefined;
  }
  const attempt = Number(match[5]);
  return {
    generation: match[2] === "empty" ? null : match[2],
    seq: Number(match[3]),
    position: match[4],
    previous: attempt ? match[1] + "." + (attempt - 1) + ":user" : undefined,
  };
}
