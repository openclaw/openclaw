import type { Static } from "typebox";
import { recordingAttemptId } from "../../../packages/gateway-client/src/recording-identity.js";
import type { ChatRecordingRecoverParamsSchema } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { parseRawTranscriptCursor } from "./session-transcript-raw-cursor.js";

type RecordingRequest = Static<typeof ChatRecordingRecoverParamsSchema>;
export type RecordingScope = { sessionKey: string; sessionId: string };

export {
  recordingPosition,
  recordingRevisionTag,
} from "../../../packages/gateway-client/src/recording-identity.js";

export function recordingRunId(
  request: Omit<RecordingRequest, "idempotencyKey">,
  profileId: string,
) {
  const { recordingAttempt } = request;
  return recordingAttemptId(
    { ...request, ...recordingAttempt, profileId },
    recordingAttempt.attempt,
    recordingAttempt.cursor === null ? null : parseRawTranscriptCursor(recordingAttempt.cursor),
  );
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
