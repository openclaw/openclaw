import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";
import { isRecord } from "../utils.js";

export type AcpEventLedgerEntry = {
  seq: number;
  at: number;
  sessionId: string;
  sessionKey: string;
  runId?: string;
  update: SessionUpdate;
};

export type AcpEventLedgerReplay = {
  complete: boolean;
  sessionId?: string;
  sessionKey?: string;
  events: AcpEventLedgerEntry[];
};

export type AcpEventLedger = {
  startSession: (params: {
    sessionId: string;
    sessionKey: string;
    cwd: string;
    complete: boolean;
    reset?: boolean;
  }) => Promise<void>;
  recordUserPrompt: (params: {
    sessionId: string;
    sessionKey: string;
    runId: string;
    prompt: readonly ContentBlock[];
  }) => Promise<void>;
  recordUpdate: (params: {
    sessionId: string;
    sessionKey: string;
    runId?: string;
    update: SessionUpdate;
  }) => Promise<void>;
  markIncomplete: (params: { sessionId: string; sessionKey: string }) => Promise<void>;
  readSessionBinding: (
    lookup: { sessionId: string } | { handle: string },
  ) => Promise<{ sessionId: string; sessionKey: string } | undefined>;
  readReplay: (params: { sessionId: string; sessionKey: string }) => Promise<AcpEventLedgerReplay>;
  readReplayBySessionId: (params: { sessionId: string }) => Promise<AcpEventLedgerReplay>;
  readReplayBySessionKey: (params: { sessionKey: string }) => Promise<AcpEventLedgerReplay>;
};

export function createAcpPromptUpdates(
  prompt: readonly ContentBlock[],
  messageId: string,
): SessionUpdate[] {
  return prompt.map((content) => ({
    sessionUpdate: "user_message_chunk",
    content: structuredClone(content),
    messageId,
  }));
}

const CONTENT_CHUNK_UPDATES = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
]);

export function withAcpLedgerMessageIds(events: AcpEventLedgerEntry[]): AcpEventLedgerEntry[] {
  let previous: { sessionUpdate: string; runId: string; messageId: string } | undefined;
  return events.map((event) => {
    const update = event.update as SessionUpdate & { messageId?: string | null };
    if (!CONTENT_CHUNK_UPDATES.has(update.sessionUpdate)) {
      previous = undefined;
      return event;
    }
    if (update.messageId) {
      previous = event.runId
        ? { sessionUpdate: update.sessionUpdate, runId: event.runId, messageId: update.messageId }
        : undefined;
      return event;
    }
    const role =
      update.sessionUpdate === "user_message_chunk"
        ? "user"
        : update.sessionUpdate === "agent_thought_chunk"
          ? "thought"
          : "agent";
    const messageId =
      previous &&
      event.runId &&
      previous.sessionUpdate === update.sessionUpdate &&
      previous.runId === event.runId
        ? previous.messageId
        : event.runId
          ? role === "user"
            ? `${event.runId}:user`
            : `${event.runId}:${role}:${event.seq}`
          : `ledger-${event.seq}`;
    previous = event.runId
      ? { sessionUpdate: update.sessionUpdate, runId: event.runId, messageId }
      : undefined;
    return { ...event, update: { ...update, messageId } as SessionUpdate };
  });
}

export function normalizeAcpLedgerEvent(raw: unknown): AcpEventLedgerEntry | undefined {
  if (!isRecord(raw) || !isRecord(raw.update)) {
    return undefined;
  }
  const seq = raw.seq;
  const at = raw.at;
  const sessionId = raw.sessionId;
  const sessionKey = raw.sessionKey;
  const runId = raw.runId;
  const sessionUpdate = raw.update.sessionUpdate;
  if (
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 0 ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    typeof sessionId !== "string" ||
    typeof sessionKey !== "string" ||
    typeof sessionUpdate !== "string"
  ) {
    return undefined;
  }
  return {
    seq,
    at,
    sessionId,
    sessionKey,
    ...(typeof runId === "string" && runId ? { runId } : {}),
    update: raw.update as SessionUpdate,
  };
}
