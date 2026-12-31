import {
  recordingAttemptId,
  recordingRevisionTag,
} from "../../../../packages/gateway-client/src/recording-identity.js";
import type { RecordingBinding } from "../../lib/chat/chat-types.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { readChatHistoryCursor } from "./session-message-cache.ts";

export function recordingKey(binding: RecordingBinding, attempt = 0) {
  let cursor: unknown = null;
  if (binding.cursor !== null) {
    try {
      const bytes = atob(binding.cursor.replaceAll("-", "+").replaceAll("_", "/"));
      cursor = JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, (x) => x.charCodeAt(0))));
    } catch {
      return undefined;
    }
  }
  const idempotencyKey = recordingAttemptId(binding, attempt, cursor);
  return idempotencyKey
    ? { idempotencyKey, tag: recordingRevisionTag(idempotencyKey, binding.destination) }
    : undefined;
}

export function recordingRequest(
  clip: import("../../lib/chat/chat-types.ts").ChatAttachment,
  run: string | undefined,
  host: ChatHost,
) {
  const binding = clip.recordingBinding;
  if (!binding || !run || host.selfUser?.id !== binding.profileId) {
    return undefined;
  }
  const attempt = Number(run.split(".").at(-1));
  const key = recordingKey(binding, attempt);
  if (
    !Number.isInteger(attempt) ||
    attempt < 0 ||
    attempt > 9999 ||
    !key ||
    key.idempotencyKey !== run ||
    key.tag !== clip.recordingRevision
  ) {
    return undefined;
  }
  const {
    sessionKey,
    agentId,
    sessionId,
    expectedLeafEntryId,
    destination,
    cursor,
    lifecycleRevision,
    originalId,
  } = binding;
  return {
    sessionKey,
    agentId,
    sessionId,
    expectedLeafEntryId,
    idempotencyKey: run,
    recordingAttempt: { originalId, attempt, destination, cursor, lifecycleRevision },
  };
}
export function matchesRecording(host: ChatHost, b: RecordingBinding) {
  const row = getAcceptedChatHistorySession(host);
  if (!row) {
    return false;
  }
  return (
    host.connected &&
    !host.chatLoading &&
    host.selfUser?.id === b.profileId &&
    row.key === b.sessionKey &&
    row.agentId === b.agentId &&
    row.sessionId === b.sessionId &&
    (row.lifecycleRevision ?? null) === b.lifecycleRevision &&
    host.chatDisplayedLeafEntryId === b.expectedLeafEntryId &&
    (readChatHistoryCursor(host) ?? null) === b.cursor &&
    (!("chatModelRecording" in host) ||
      (host.chatModelRecording &&
        typeof host.chatModelRecording === "object" &&
        "revision" in host.chatModelRecording &&
        host.chatModelRecording.revision === b.destination))
  );
}
export function prepareRecordingRequest(
  host: ChatHost,
  clip: import("../../lib/chat/chat-types.ts").ChatAttachment,
  run: string,
  key: string,
  sessionId?: string,
) {
  const original = recordingRequest(clip, run, host);
  const check = () => {
    if (
      !original ||
      !clip.recordingBinding ||
      original.sessionKey !== key ||
      original.sessionId !== sessionId ||
      !matchesRecording(host, clip.recordingBinding)
    ) {
      throw new Error("Recording target changed");
    }
  };
  check();
  return { original, check };
}
export function captureRecording(host: ChatHost | undefined, destination: string | undefined) {
  if (!host?.hello?.features?.methods?.includes("chat.recording.recover")) {
    return undefined;
  }
  const row = getAcceptedChatHistorySession(host);
  const profileId = host.selfUser?.id;
  const expectedLeafEntryId = host.chatDisplayedLeafEntryId;
  if (
    !row?.sessionId ||
    !row.agentId ||
    !profileId ||
    !destination ||
    host.chatLoading ||
    expectedLeafEntryId === undefined ||
    row.activeLeafEntryId !== expectedLeafEntryId
  ) {
    return { tag: "rc1.unverified" };
  }
  const binding = {
    sessionKey: row.key,
    agentId: row.agentId,
    sessionId: row.sessionId,
    expectedLeafEntryId,
    profileId,
    originalId: generateUUID().replaceAll("-", ""),
    cursor: readChatHistoryCursor(host) ?? null,
    lifecycleRevision: row.lifecycleRevision ?? null,
    destination,
  };
  const key = recordingKey(binding);
  return key ? { binding, tag: key.tag } : { tag: "rc1.unverified" };
}
