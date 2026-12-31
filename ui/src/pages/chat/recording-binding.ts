import { sha256 } from "@noble/hashes/sha2.js";
import type { RecordingBinding } from "../../lib/chat/chat-types.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { readChatHistoryCursor } from "./session-message-cache.ts";

function digest(...values: unknown[]) {
  return btoa(String.fromCharCode(...sha256(new TextEncoder().encode(JSON.stringify(values)))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function recordingKey(binding: RecordingBinding, attempt = 0) {
  const {
    profileId,
    agentId,
    destination,
    originalId,
    sessionKey,
    sessionId,
    expectedLeafEntryId,
    lifecycleRevision,
    cursor,
  } = binding;
  let generation = "empty",
    seq = -1;
  if (cursor) {
    try {
      const parsed = JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), (x) =>
            x.charCodeAt(0),
          ),
        ),
      );
      if (
        parsed.version !== 1 ||
        parsed.sessionId !== sessionId ||
        parsed.agentId !== agentId ||
        !Number.isSafeInteger(parsed.lastSeq) ||
        !/^[a-f0-9]{32}$/.test(parsed.generation)
      ) {
        return undefined;
      }
      generation = parsed.generation;
      seq = parsed.lastSeq;
    } catch {
      return undefined;
    }
  } else if (expectedLeafEntryId !== null || !lifecycleRevision) {
    return undefined;
  }
  const base = [
    "rc1",
    digest(profileId, agentId, destination, originalId),
    generation,
    seq,
    digest(sessionKey, sessionId, expectedLeafEntryId, lifecycleRevision),
  ].join(".");
  return { tag: "rc1." + digest(base) + "." + destination, idempotencyKey: base + "." + attempt };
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
