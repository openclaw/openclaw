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
    liveTerminalIdentities.set(message, {
      runId,
      ...(disposition ? { disposition } : {}),
    });
    liveTerminalRevision += 1;
  }
  return message;
}

export function readLiveTerminalRevision(): number {
  return liveTerminalRevision;
}

export function isLiveTerminalForRun(message: unknown, runId: string): boolean {
  return readLiveTerminalRunId(message) === runId;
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
  const stopReason = typeof record?.stopReason === "string" ? record.stopReason.toLowerCase() : "";
  return (
    readLiveTerminalDisposition(message) !== null ||
    asNullableRecord(record?.openclawAbort)?.aborted === true ||
    ["aborted", "cancelled", "canceled", "timeout", "timed_out"].includes(stopReason)
  );
}

export function rememberAuthoritativeTerminal(options: {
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
  const payload = asNullableRecord(options.payload);
  const identity = readSessionMessageIdentity(payload?.message, {
    messageId: payload?.messageId,
  });
  const messageId = identity?.role === "assistant" && !identity.isImported ? identity.id : null;
  if (
    !options.runIdBeforeApply ||
    !options.matchesChat ||
    options.event.hasActiveRun === true ||
    !messageId
  ) {
    return;
  }
  authoritativeTerminals.set(options.host, {
    historyApplied: false,
    messageId,
    runId: options.event.clientRunId ?? options.event.runId ?? options.runIdBeforeApply,
    sessionKey: options.event.key,
  });
}

export function reconcileAuthoritativeTerminalHistory<T>(options: {
  host: object;
  previousMessages: T[];
  sessionKey: string;
  visibleMessages: T[];
}): T[] {
  const terminal = authoritativeTerminals.get(options.host);
  if (
    !terminal ||
    !areUiSessionKeysEquivalent(terminal.sessionKey, options.sessionKey) ||
    !options.visibleMessages.some((message) => {
      const identity = readSessionMessageIdentity(message);
      return (
        identity?.role === "assistant" && !identity.isImported && identity.id === terminal.messageId
      );
    })
  ) {
    return options.previousMessages;
  }
  authoritativeTerminals.set(options.host, { ...terminal, historyApplied: true });
  return options.previousMessages.filter(
    (message) => !isLiveTerminalForRun(message, terminal.runId),
  );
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
