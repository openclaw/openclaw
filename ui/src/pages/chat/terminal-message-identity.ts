import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { projectAssistantDisplayContent } from "../../../../src/shared/assistant-display-content.js";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

type LiveTerminalIdentity = {
  runId: string;
  disposition?: "aborted" | "error" | "timeout";
};

const liveTerminalIdentities = new WeakMap<object, LiveTerminalIdentity>();
// Outcomes land beside published history arrays; caches keyed by them key this too.
let liveTerminalRevision = 0;
const authoritativeTerminals = new WeakMap<object, AuthoritativeTerminal>();

type AuthoritativeTerminal = {
  historyApplied: boolean;
  messageId: string;
  runId: string;
  sessionKey: string;
};

/** Associates a live terminal projection with its run without altering transcript bytes. */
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

/** A presentation clone carries the same outcome without publishing a new one. */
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
  // Canonicalize text-only finals before reducing so replay identity includes the reply.
  return !Object.hasOwn(assistant, "content") && typeof assistant.text === "string"
    ? { ...assistant, content: [{ type: "text", text: assistant.text }] }
    : assistant;
}

// The browser transport closes before publishing a sequence gap. A subsequent
// settlement can only reuse this proof while it owns the same socket and subscription.
function captureSubscribedChat(state: ChatPageHost) {
  const subscription = state.chatSessionMessageSubscription;
  if (!subscription || !areUiSessionKeysEquivalent(subscription.key, state.sessionKey)) {
    return;
  }
  const ownsConnection = captureChatConnectionOwner(state);
  const { sessionKey, currentSessionId, chatDisplayedLeafEntryId } = state;
  return () =>
    ownsConnection() &&
    state.chatSessionMessageSubscription === subscription &&
    state.sessionKey === sessionKey &&
    state.currentSessionId === currentSessionId &&
    state.chatDisplayedLeafEntryId === chatDisplayedLeafEntryId;
}

const durableReplies = new WeakMap<
  ChatPageHost,
  (runId: string, seq: number, text: string) => boolean
>();

function readSingleText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) {
    return;
  }
  const block = asNullableRecord(content[0]);
  return block?.type === "text" && typeof block.text === "string" && block.text.trim()
    ? block.text
    : undefined;
}

export function rememberDurableChatReply(
  state: ChatPageHost,
  receipt: { runId: string; message: Record<string, unknown> },
  seq: number,
) {
  durableReplies.delete(state);
  const ownsSubscription = captureSubscribedChat(state);
  const text = readSingleText(projectAssistantDisplayContent(receipt.message).content);
  if (ownsSubscription && text) {
    durableReplies.set(
      state,
      (runId, finalSeq, finalText) =>
        runId === receipt.runId && seq < finalSeq && text === finalText && ownsSubscription(),
    );
  }
}

export function hasDurableRetiredChatFinal(
  state: ChatPageHost,
  runId: string,
  seq: number | undefined,
  message: Record<string, unknown>,
): boolean {
  // An explicit empty display projection retires the raw text. Never render
  // that text again; only use it to corroborate the already applied native row.
  const display = message.openclawDisplayContent;
  const text = readSingleText(message.content);
  return (
    message.role === "assistant" &&
    Array.isArray(display) &&
    display.length === 0 &&
    seq !== undefined &&
    text !== undefined &&
    durableReplies.get(state)?.(runId, seq, text) === true
  );
}

const deliveredFinals = new WeakMap<ChatPageHost, (runId: string) => boolean>();

export function hasCurrentDeliveredChatFinal(state: ChatPageHost, runId: string): boolean {
  return deliveredFinals.get(state)?.(runId) === true;
}

export function rememberDeliveredChatFinal(
  state: ChatPageHost,
  runId: string,
  seq: number | undefined,
) {
  const subscription = state.chatSessionMessageSubscription;
  if (
    !subscription ||
    seq === undefined ||
    !areUiSessionKeysEquivalent(subscription.key, state.sessionKey)
  ) {
    return;
  }
  const ownsConnection = captureChatConnectionOwner(state);
  const { sessionKey, currentSessionId } = state;
  deliveredFinals.set(
    state,
    (candidate) =>
      runId === candidate &&
      ownsConnection() &&
      state.chatSessionMessageSubscription === subscription &&
      state.sessionKey === sessionKey &&
      state.currentSessionId === currentSessionId,
  );
}
