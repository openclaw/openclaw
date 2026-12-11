// A session snapshot spreads row fields onto the envelope as well as nesting the row.
// Select event-owned fields rather than guessing which row fields a producer may add.
const common = ["sessionKey", "sessionId", "agentId", "runId", "seq", "ts", "spawnedBy"];
const message = [...common, "senderIsOwner", "messageId", "messageSeq", "message", "hasActiveRun"];
const agent = [...common, "stream", "data", "preamble", "isHeartbeat"];
const chat = [
  ...common,
  "state",
  "phase",
  "waitReason",
  "retry",
  "message",
  "deltaText",
  "replace",
  "usage",
  "stopReason",
  "yielded",
  "localModelMayStillBeFinishing",
  "errorMessage",
  "errorKind",
  "suppressErrorNotice",
  "errorDetail",
];

export function compactEventEnvelope(
  event: string,
  source: Record<string, unknown>,
  omitMessage = false,
) {
  const fields = event === "session.message" ? message : event === "chat" ? chat : agent;
  const result: Record<string, unknown> = {};
  for (const key of fields) {
    if ((!omitMessage || key !== "message") && Object.hasOwn(source, key))
      result[key] = source[key];
  }
  return result;
}
