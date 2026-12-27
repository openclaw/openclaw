import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";

type LiveTerminalIdentity = {
  runId: string;
  disposition?: "aborted" | "error" | "timeout";
};

const liveTerminalIdentities = new WeakMap<object, LiveTerminalIdentity>();
let liveTerminalRevision = 0;
const authoritativeTerminals = new WeakMap<object, AuthoritativeTerminal>();

type AuthoritativeTerminal = {
  historyApplied: boolean;
  messageId: string;
  runId: string;
  sessionKey: string;
};

export function rememberLiveTerminalRun(
  message: unknown,
  runId: string | null | undefined,
  disposition?: LiveTerminalIdentity["disposition"],
): unknown {
  if (runId && message && typeof message === "object") {
    liveTerminalIdentities.set(message, { runId, disposition });
    liveTerminalRevision += 1;
  }
  return message;
}

export function readLiveTerminalRevision(): number {
  return liveTerminalRevision;
}

export function isLiveTerminalForRun(message: unknown, runId: string): boolean {
  return readLiveTerminalIdentity(message)?.runId === runId;
}

function readLiveTerminalIdentity(message: unknown): LiveTerminalIdentity | undefined {
  return message && typeof message === "object" ? liveTerminalIdentities.get(message) : undefined;
}

export function readLiveTerminalRunId(message: unknown): string | null {
  return readLiveTerminalIdentity(message)?.runId ?? null;
}

export function copyLiveTerminalIdentity(source: unknown, target: object): void {
  const identity = readLiveTerminalIdentity(source);
  if (identity) {
    liveTerminalIdentities.set(target, identity);
  }
}

export function readLiveTerminalDisposition(
  message: unknown,
): LiveTerminalIdentity["disposition"] | null {
  return readLiveTerminalIdentity(message)?.disposition ?? null;
}

export function assistantMessageIsInterrupted(message: unknown): boolean {
  const record = asNullableRecord(message);
  const reason = record?.stopReason;
  return (
    readLiveTerminalDisposition(message) !== null ||
    asNullableRecord(record?.openclawAbort)?.aborted === true ||
    (typeof reason === "string" &&
      ["aborted", "cancelled", "canceled", "timeout", "timed_out"].includes(reason.toLowerCase()))
  );
}

function assistantId(message: unknown, messageId?: unknown) {
  const identity = readSessionMessageIdentity(message, { messageId });
  return identity?.role === "assistant" && !identity.isImported ? identity.id : null;
}
export function rememberAuthoritativeTerminal({
  event,
  host,
  runIdBeforeApply,
  matchesChat,
  payload: input,
}: {
  event: {
    clientRunId?: string | null;
    hasActiveRun?: boolean | null;
    key: string;
    runId?: string | null;
  };
  host: object;
  matchesChat: boolean;
  payload: unknown;
  runIdBeforeApply: string | null;
}): void {
  const payload = asNullableRecord(input);
  const messageId = assistantId(payload?.message, payload?.messageId);
  if (!runIdBeforeApply || !matchesChat || event.hasActiveRun === true || !messageId) {
    return;
  }
  authoritativeTerminals.set(host, {
    historyApplied: false,
    messageId,
    runId: event.clientRunId ?? event.runId ?? runIdBeforeApply,
    sessionKey: event.key,
  });
}

export function reconcileAuthoritativeTerminalHistory<T>({
  host,
  previousMessages,
  visibleMessages,
  sessionKey,
}: {
  host: object;
  previousMessages: T[];
  sessionKey: string;
  visibleMessages: T[];
}): T[] {
  const terminal = authoritativeTerminals.get(host);
  if (
    !terminal ||
    !areUiSessionKeysEquivalent(terminal.sessionKey, sessionKey) ||
    !visibleMessages.some((message) => assistantId(message) === terminal.messageId)
  ) {
    return previousMessages;
  }
  terminal.historyApplied = true;
  return previousMessages.filter((message) => !isLiveTerminalForRun(message, terminal.runId));
}

export function authoritativeHistoryAppliedForRun(host: object, runId: string): boolean {
  const terminal = authoritativeTerminals.get(host);
  return terminal?.runId === runId && terminal.historyApplied;
}

export function normalizeFinalAssistantMessage(message: unknown): Record<string, unknown> | null {
  const candidate = asNullableRecord(message);
  if (
    !candidate ||
    (typeof candidate.role === "string" &&
      normalizeLowercaseStringOrEmpty(candidate.role) !== "assistant") ||
    (!("content" in candidate) && typeof candidate.text !== "string")
  ) {
    return null;
  }
  const assistant =
    typeof candidate.role === "string" ? candidate : { ...candidate, role: "assistant" };
  return !Object.hasOwn(assistant, "content") && typeof assistant.text === "string"
    ? { ...assistant, content: [{ type: "text", text: assistant.text }] }
    : assistant;
}
