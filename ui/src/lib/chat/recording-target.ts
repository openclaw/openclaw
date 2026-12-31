import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatAttachment, ChatQueueItem, RecordingTarget } from "./chat-types.ts";

export function isRecordingTarget(value: unknown): value is RecordingTarget {
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value.runId) &&
    typeof value.sessionId === "string" &&
    value.sessionId.trim().length > 0 &&
    (value.leaf === null || (typeof value.leaf === "string" && value.leaf.trim().length > 0))
  );
}

export function recordingTarget(attachments?: readonly ChatAttachment[]) {
  return attachments?.find((item) => item.recordedAudio && item.recordingTarget)?.recordingTarget;
}

export function saveRecording(
  item: ChatQueueItem,
  savedRecording: "local" | "send",
): ChatQueueItem {
  return {
    ...item,
    savedRecording,
    sendState: "failed",
    sendError: undefined,
    waitingForInjection: undefined,
    offlineTarget: undefined,
    retryAbortedAttempt: undefined,
    retryLifecycleRevision: undefined,
    guardedSteer: undefined,
    queueMode: undefined,
  };
}

export function currentRecordingTarget(
  host: { currentSessionId?: string | null; chatDisplayedLeafEntryId?: string | null },
  target: RecordingTarget,
) {
  return (
    host.currentSessionId === target.sessionId && host.chatDisplayedLeafEntryId === target.leaf
  );
}
