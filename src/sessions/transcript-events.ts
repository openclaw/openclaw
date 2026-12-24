import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveGlobalSet, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

type SessionTranscriptUpdateTarget = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath?: string;
};

export type InternalSessionTranscriptUpdate = {
  sessionFile?: string;
  target?: SessionTranscriptUpdateTarget;
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  lifecycleRevision?: string;
  message?: unknown;
  messageId?: string;
  messageSeq?: number;
  /** Commit outcome of the appended `messageId`: placement and display facts stamped by the writer. */
  anchor?: TranscriptEntryAnchor;
  runId?: string;
  assistantItemIds?: readonly string[];
  /** A bare messageId may identify only the last edit in a batch. */
  singleMessageRewrite?: true;
  modelPromptProjectionOnly?: true;
};

export type SessionTranscriptUpdate = Omit<
  InternalSessionTranscriptUpdate,
  | "sessionFile"
  | "lifecycleRevision"
  | "target"
  | "assistantItemIds"
  | "singleMessageRewrite"
  | "anchor"
  | "modelPromptProjectionOnly"
> & {
  target: Omit<SessionTranscriptUpdateTarget, "storePath">;
};

export function attachSessionTranscriptRunId<T>(message: T, runId: string | null | undefined): T {
  const normalizedRunId = normalizeOptionalString(runId);
  if (
    !normalizedRunId ||
    !isRecord(message) ||
    (message.role !== "assistant" && message.role !== "toolResult")
  ) {
    return message;
  }
  const metadata = isRecord(message["__openclaw"]) ? message["__openclaw"] : {};
  if (metadata.runId === normalizedRunId) {
    return message;
  }
  return {
    ...message,
    __openclaw: { ...metadata, runId: normalizedRunId },
  };
}

export function readSessionTranscriptRunId(message: unknown): string | undefined {
  return isRecord(message)
    ? normalizeOptionalString((asOptionalRecord(message["__openclaw"]) ?? {}).runId)
    : undefined;
}

export function readSessionTranscriptFailureRunId(
  entry: unknown,
  options?: { exact?: true },
): string | undefined {
  if (
    !isRecord(entry) ||
    (entry.type !== "custom_message" && entry.role !== "custom") ||
    entry.customType !== "run-failed-before-reply" ||
    !isRecord(entry.details)
  ) {
    return undefined;
  }
  const stored = entry.details.runId;
  const normalized = normalizeOptionalString(stored);
  return options?.exact && normalized && typeof stored === "string" ? stored : normalized;
}

export function resolveTerminalAssistantTranscriptRunId(
  message: unknown,
  runId: string | null | undefined,
): string | undefined {
  const normalizedRunId = normalizeOptionalString(runId);
  if (!normalizedRunId || !isRecord(message) || message.role !== "assistant") {
    return undefined;
  }
  if (
    message.stopReason === "toolUse" ||
    (Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          isRecord(block) &&
          (block.type === "toolCall" || block.type === "toolUse" || block.type === "functionCall"),
      ))
  ) {
    return undefined;
  }
  return normalizedRunId;
}

type SessionTranscriptListener = (update: SessionTranscriptUpdate) => void;
type InternalSessionTranscriptListener = (update: InternalSessionTranscriptUpdate) => void;

const SESSION_TRANSCRIPT_LISTENERS = resolveGlobalSet<SessionTranscriptListener>(
  Symbol.for("openclaw.sessionTranscriptListeners"),
  "close-and-restart",
);
const INTERNAL_SESSION_TRANSCRIPT_LISTENERS = resolveGlobalSet<InternalSessionTranscriptListener>(
  Symbol.for("openclaw.internalSessionTranscriptListeners"),
  "close-and-restart",
);

const SESSION_TRANSCRIPT_UPDATE_STATE = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionTranscriptUpdateState"),
  () => ({ version: 0 }),
);

export function readSessionTranscriptUpdateVersion(): number {
  return SESSION_TRANSCRIPT_UPDATE_STATE.version;
}

export function onSessionTranscriptUpdate(listener: SessionTranscriptListener): () => void {
  return registerListener(SESSION_TRANSCRIPT_LISTENERS, listener);
}

export function onInternalSessionTranscriptUpdate(
  listener: InternalSessionTranscriptListener,
): () => void {
  return registerListener(INTERNAL_SESSION_TRANSCRIPT_LISTENERS, listener);
}

export function advanceSessionTranscriptUpdateVersion(): void {
  SESSION_TRANSCRIPT_UPDATE_STATE.version += 1;
}

export function emitSessionTranscriptUpdate(update: InternalSessionTranscriptUpdate): void {
  const nextUpdate = normalizeSessionTranscriptUpdate(update);
  if (!nextUpdate) {
    return;
  }
  advanceSessionTranscriptUpdateVersion();
  const publicUpdate = projectPublicSessionTranscriptUpdate(nextUpdate);
  if (publicUpdate) {
    notifyListeners(SESSION_TRANSCRIPT_LISTENERS, publicUpdate);
  }
  notifyListeners(INTERNAL_SESSION_TRANSCRIPT_LISTENERS, nextUpdate);
}

function normalizeSessionTranscriptUpdate(
  update: InternalSessionTranscriptUpdate,
): InternalSessionTranscriptUpdate | undefined {
  const trimmed = normalizeOptionalString(update.sessionFile);
  const target = normalizeUpdateTarget(update);
  if (!trimmed && !target) {
    return undefined;
  }
  const messageId = normalizeOptionalString(update.messageId);
  const anchor = messageId && update.anchor?.entryId === messageId ? update.anchor : undefined;
  const messageSeq =
    asPositiveSafeInteger(anchor?.displaySeq) ?? asPositiveSafeInteger(update.messageSeq);
  const sessionKey = normalizeOptionalString(update.sessionKey) ?? target?.sessionKey;
  const agentId = normalizeOptionalString(update.agentId) ?? target?.agentId;
  const sessionId = normalizeOptionalString(update.sessionId) ?? target?.sessionId;
  const lifecycleRevision = normalizeOptionalString(update.lifecycleRevision);
  const runId = normalizeOptionalString(update.runId);
  return {
    ...(trimmed ? { sessionFile: trimmed } : {}),
    ...(target ? { target } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(lifecycleRevision ? { lifecycleRevision } : {}),
    ...(update.message !== undefined ? { message: update.message } : {}),
    ...(messageId ? { messageId } : {}),
    ...(messageSeq !== undefined ? { messageSeq } : {}),
    ...(anchor ? { anchor } : {}),
    ...(runId ? { runId } : {}),
    ...(update.assistantItemIds ? { assistantItemIds: update.assistantItemIds } : {}),
    ...(messageId && update.singleMessageRewrite ? { singleMessageRewrite: true } : {}),
    ...(update.modelPromptProjectionOnly ? { modelPromptProjectionOnly: true } : {}),
  };
}

function projectPublicSessionTranscriptUpdate(
  update: InternalSessionTranscriptUpdate,
): SessionTranscriptUpdate | undefined {
  const target = update.target;
  if (!target) {
    return undefined;
  }
  return {
    target: {
      agentId: target.agentId,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
    },
    ...(update.sessionKey ? { sessionKey: update.sessionKey } : {}),
    ...(update.agentId ? { agentId: update.agentId } : {}),
    ...(update.sessionId ? { sessionId: update.sessionId } : {}),
    ...(update.message !== undefined
      ? { message: projectPublicSessionTranscriptMessage(update.message) }
      : {}),
    ...(update.messageId ? { messageId: update.messageId } : {}),
    ...(update.messageSeq !== undefined ? { messageSeq: update.messageSeq } : {}),
    ...(update.runId ? { runId: update.runId } : {}),
  };
}

function projectPublicSessionTranscriptMessage(message: unknown): unknown {
  if (!isRecord(message) || !Object.hasOwn(message, "providerReplay")) {
    return message;
  }
  const publicMessage = { ...message };
  delete publicMessage.providerReplay;
  return publicMessage;
}

function normalizeUpdateTarget(update: {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  target?: InternalSessionTranscriptUpdate["target"];
}): SessionTranscriptUpdateTarget | undefined {
  const sessionKey =
    normalizeOptionalString(update.target?.sessionKey) ??
    normalizeOptionalString(update.sessionKey);
  const agentId =
    normalizeOptionalString(update.target?.agentId) ??
    normalizeOptionalString(update.agentId) ??
    (sessionKey ? parseAgentSessionKey(sessionKey)?.agentId : undefined);
  const sessionId =
    normalizeOptionalString(update.target?.sessionId) ?? normalizeOptionalString(update.sessionId);
  const storePath = normalizeOptionalString(update.target?.storePath);
  if (!agentId || !sessionId || !sessionKey) {
    return undefined;
  }
  return {
    agentId,
    sessionId,
    sessionKey,
    ...(storePath ? { storePath } : {}),
  };
}
