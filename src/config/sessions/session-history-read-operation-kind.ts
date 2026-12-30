import type { SessionTranscriptWorkerInput } from "./session-transcript-worker.types.js";

const historyReadKinds = [
  "transcript-facts-discover",
  "transcript-facts-probe",
  "agent-tool-usage",
  "agent-tool-usage-import",
  "trajectory-log-source",
  "trajectory-events",
  "board-snapshot",
  "board-widget-document",
  "transcript-match",
  "branch-summaries",
  "session-title-fields",
  "session-search-titles",
  "session-preview",
  "model-context",
  "context-messages",
  "transcript-watermark",
  "transcript-stats",
  "transcript-message-presence",
  "transcript-anchors",
  "transcript-raw-delta",
  "transcript-visible-delta",
  "transcript-replay-groups",
  "transcript-latest-assistant",
  "session-memory-capture",
  "session-pending-input-receipts",
  "session-pending-input-orphans",
  "session-pending-input-source",
  "session-row-availability",
  "continuation-route-block",
] as const;
const historyReadKindSet: ReadonlySet<string> = new Set(historyReadKinds);

export type SessionHistoryReadOperationRequest = Extract<
  SessionTranscriptWorkerInput,
  { kind: (typeof historyReadKinds)[number] }
>;

export function isSessionHistoryReadOperation(
  request: SessionTranscriptWorkerInput,
): request is SessionHistoryReadOperationRequest {
  return historyReadKindSet.has(request.kind);
}
