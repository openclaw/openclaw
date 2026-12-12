import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { isSessionBoundaryCommandText } from "../../auto-reply/command-detection.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import { normalizeInboundTextNewlines } from "../../auto-reply/reply/inbound-text.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import { conversationIdentityFromMsgContext } from "../../config/sessions/conversation-identity-inbound.js";
import {
  isInactiveTranscriptEntry,
  isInactiveTransportMessage,
} from "../../config/sessions/transcript-inactive-identities.js";
import {
  readRecentUserAssistantTextForSession,
  readRecentUserAssistantTurnsForSession,
} from "../../config/sessions/transcript.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { stripInlineDirectiveTagsForDelivery } from "../../utils/directive-tags.js";

type PromptMessage = Record<string, unknown>;
type TranscriptMessage = {
  entry: HistoryEntry;
  role: "assistant" | "user";
  transcriptId?: string;
};

function isPromptMessage(message: unknown): message is PromptMessage {
  return Boolean(message) && typeof message === "object" && !Array.isArray(message);
}

function messageKeys(message: PromptMessage): string[] {
  const id = typeof message.message_id === "string" ? message.message_id.trim() : "";
  const body = typeof message.body === "string" ? message.body.trim() : "";
  const timestamp = message.timestamp_ms;
  return [
    id ? `id:${id}` : "",
    body && typeof timestamp === "number" ? `text:${timestamp}:${body}` : "",
  ].filter(Boolean);
}

function historyMessage(entry: HistoryEntry): PromptMessage {
  return {
    ...(entry.messageId ? { message_id: entry.messageId } : {}),
    sender: entry.sender,
    ...(entry.timestamp !== undefined ? { timestamp_ms: entry.timestamp } : {}),
    body: entry.body,
  };
}

function compareMessages(left: PromptMessage, right: PromptMessage): number {
  const leftTimestamp = typeof left.timestamp_ms === "number" ? left.timestamp_ms : 0;
  const rightTimestamp = typeof right.timestamp_ms === "number" ? right.timestamp_ms : 0;
  return leftTimestamp - rightTimestamp;
}

function mergeableChatWindowEntries(ctx: FinalizedMsgContext) {
  return (ctx.ChannelStructuredContext ?? []).filter(
    (entry): entry is typeof entry & { payload: Record<string, unknown> } =>
      entry.type === "chat_window" &&
      entry.sessionTranscriptMode !== "preserve" &&
      Boolean(entry.payload) &&
      typeof entry.payload === "object" &&
      !Array.isArray(entry.payload),
  );
}

const RECENT_HISTORY_CLOCK_SKEW_MS = 10 * 60_000;

/**
 * A platform-selected recent window keeps its own rows, except rows the model
 * already answered as user turns of this session: the conversation (and a
 * native runtime thread fed by it) holds them, so quoting them again on every
 * later turn only duplicates context. Completed answers cover their admitted run
 * inputs, or the preceding request when run identity is unavailable. Changed
 * platform text and requests with incomplete output stay eligible.
 */
export async function filterAnsweredChannelHistory(params: {
  agentId: string;
  history: HistoryEntry[];
  sessionKey: string;
  storePath: string;
}): Promise<HistoryEntry[]> {
  const history = params.history;
  const candidates = history.filter((entry) => entry.messageId);
  if (candidates.length === 0) {
    return history;
  }
  const bodies = new Map(
    candidates.map((entry) => [entry.messageId!, normalizeInboundTextNewlines(entry.body)]),
  );
  const timestamps = candidates.map((entry) => entry.timestamp);
  // Internal runtime activity is not a channel candidate; follow the selected identities.
  // A session row is never older than its platform message, give or take clock skew,
  // so the oldest candidate bounds the lookup.
  const turns = await readRecentUserAssistantTurnsForSession({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    candidateMessageIds: [...bodies.keys()],
    ...(timestamps.every((timestamp) => timestamp !== undefined)
      ? { minTimestampMs: Math.min(...timestamps) - RECENT_HISTORY_CLOCK_SKEW_MS }
      : {}),
    includeMessageToolSourceReplies: true,
  });
  // Accepted steering belongs to the completed run even with intervening user rows.
  // Without that identity, retain the conservative nearest-user fallback: an
  // unrelated earlier request must not disappear merely because a later one finished.
  const answered = new Map<string, string>();
  const completedRuns = new Set<string>();
  let replied = false;
  let unidentifiedReply = false;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (turn.role === "assistant") {
      replied ||= turn.isCompletedAnswer === true;
      if (turn.isCompletedAnswer && turn.runId) {
        completedRuns.add(turn.runId);
      }
      unidentifiedReply ||= turn.isCompletedAnswer === true && !turn.runId;
      continue;
    }
    const runId = turn.steerTargetRunId ?? turn.runId;
    if (
      ((replied && (!runId || unidentifiedReply)) || (runId && completedRuns.has(runId))) &&
      turn.messageId &&
      !answered.has(turn.messageId)
    ) {
      if (turn.messageIds) {
        const parts = turn.messageIds.map((id) => bodies.get(id));
        if (parts.every((part) => part !== undefined) && parts.join("\n").trim() === turn.text) {
          for (const id of turn.messageIds) {
            answered.set(id, bodies.get(id)!.trim());
          }
        }
      } else {
        answered.set(turn.messageId, turn.text);
      }
    }
    replied = false;
    unidentifiedReply = false;
  }
  if (answered.size > 0) {
    return history.filter(
      // Text equality cannot prove that historical attachments are unchanged.
      (entry) =>
        !entry.messageId ||
        Boolean(entry.media?.length) ||
        answered.get(entry.messageId) !== normalizeInboundTextNewlines(entry.body).trim(),
    );
  }
  return history;
}

type InactiveProbeScope = {
  agentId?: string;
  sessionKey: string;
  storePath: string;
};

type TransportConversation = {
  provider?: string;
  accountId?: string;
  conversationId?: string;
};

/** Cached window rows whose transcript turn a rewind or branch switch cut. */
async function isInactiveBranchWindowMessage(
  message: PromptMessage,
  scope: InactiveProbeScope,
  conversation: TransportConversation | undefined,
): Promise<boolean> {
  const transcriptId =
    typeof message.session_transcript_id === "string" ? message.session_transcript_id.trim() : "";
  if (transcriptId && (await isInactiveTranscriptEntry(scope, transcriptId))) {
    return true;
  }
  const messageId = typeof message.message_id === "string" ? message.message_id.trim() : "";
  // session: ids belong to transcript turns merged earlier, not the channel cache.
  // Without the current conversation a cached id is not an established identity.
  if (!messageId || messageId.startsWith("session:") || !conversation) {
    return false;
  }
  return isInactiveTransportMessage(scope, { ...conversation, messageId });
}

async function pruneInactiveBranchWindowMessages(
  params: InactiveProbeScope & { conversation?: TransportConversation },
  windows: ReturnType<typeof mergeableChatWindowEntries>,
): Promise<void> {
  const scope = {
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  };
  for (const window of windows) {
    if (!Array.isArray(window.payload.messages)) {
      continue;
    }
    const retained: unknown[] = [];
    for (const message of window.payload.messages) {
      if (!isPromptMessage(message)) {
        retained.push(message);
        continue;
      }
      if (!(await isInactiveBranchWindowMessage(message, scope, params.conversation))) {
        retained.push(message);
      }
    }
    if (retained.length !== window.payload.messages.length) {
      window.payload = { ...window.payload, messages: retained };
    }
  }
}

/** Merges active canonical transcript turns into the prepared channel history in place. */
export async function mergeSessionTranscriptContext(params: {
  agentId?: string;
  ctx: FinalizedMsgContext;
  sessionKey: string;
  storePath: string;
}): Promise<void> {
  const options = params.ctx.SessionTranscriptContext;
  const limit = Math.max(0, Math.floor(options?.historyLimit ?? 0));
  if (
    limit === 0 ||
    isSessionBoundaryCommandText(params.ctx.CommandBody ?? params.ctx.RawBody, {
      botUsername: params.ctx.BotUsername,
    })
  ) {
    return;
  }
  // Routed channel turns provide agentId; direct callers may derive only an
  // explicitly scoped owner. Unscoped keys without routing context fail closed.
  const agentId = params.agentId?.trim() || parseAgentSessionKey(params.sessionKey)?.agentId;
  if (options?.historyKind === "recent") {
    if (agentId && params.ctx.InboundHistory?.length) {
      params.ctx.InboundHistory = await filterAnsweredChannelHistory({
        ...params,
        agentId,
        history: params.ctx.InboundHistory,
      });
    }
    return;
  }
  if (!agentId) {
    throw new Error("Session transcript context requires an agent owner.");
  }
  const windows = mergeableChatWindowEntries(params.ctx);
  // The session that runs this turn already replays these user and assistant
  // turns (bounded by the same history limits). Copying them into the flat
  // inbound history would send each one twice on every later turn.
  if (
    windows.length === 0 &&
    !options?.chatWindow &&
    (params.ctx.SessionKey ?? params.sessionKey) === params.sessionKey
  ) {
    return;
  }
  const conversationIdentity = conversationIdentityFromMsgContext({ ctx: params.ctx });
  await pruneInactiveBranchWindowMessages(
    {
      agentId,
      conversation: conversationIdentity
        ? {
            provider: conversationIdentity.channel,
            accountId: conversationIdentity.accountId,
            conversationId: conversationIdentity.deliveryTarget,
          }
        : undefined,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    },
    windows,
  );
  const turns = await readRecentUserAssistantTextForSession({
    agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    limit,
    // A session-generated window must retain delivered close-outs alongside
    // their questions. Native channel windows already own their delivery history.
    ...(windows.length === 0 && options?.chatWindow === true
      ? {
          includeCronDirectDeliveryContext: true,
          includeMessageToolSourceReplies: true,
          ...(options.deliveryOnly ? { deliveryOnly: true } : {}),
        }
      : {}),
    ...((options?.beforeTimestampMs ?? params.ctx.Timestamp) !== undefined
      ? { beforeTimestampMs: options?.beforeTimestampMs ?? params.ctx.Timestamp }
      : {}),
    ...(options?.minTimestampMs !== undefined ? { minTimestampMs: options.minTimestampMs } : {}),
  });
  const labels = options?.senderLabels ?? { assistant: "Assistant", user: "User" };
  const transcript = turns.map((turn) => {
    const item: TranscriptMessage = {
      entry: {
        sender: `${labels[turn.role]}${turn.sourceChannel ? ` (${turn.sourceChannel})` : ""}`,
        body: turn.text,
      },
      role: turn.role,
    };
    if (turn.id) {
      item.transcriptId = turn.id;
      item.entry.messageId = `session:${turn.id}`;
    }
    if (turn.timestamp !== undefined) {
      item.entry.timestamp = turn.timestamp;
    }
    return item;
  });
  if (transcript.length === 0) {
    return;
  }
  if (windows.length === 0 && options?.chatWindow) {
    params.ctx.ChannelStructuredContext = [
      ...(params.ctx.ChannelStructuredContext ?? []),
      {
        label: "Conversation context",
        source: "session",
        type: "chat_window",
        payload: {
          order: "chronological",
          relation: "selected_for_current_message",
          messages: transcript.map(({ entry }) => historyMessage(entry)).slice(-limit),
        },
      },
    ];
    return;
  }
  if (windows.length === 0) {
    const existing = params.ctx.InboundHistory ?? [];
    const seen = new Set(existing.flatMap((entry) => messageKeys(historyMessage(entry))));
    const added = transcript.flatMap(({ entry }) => {
      const keys = messageKeys(historyMessage(entry));
      if (keys.some((key) => seen.has(key))) {
        return [];
      }
      keys.forEach((key) => seen.add(key));
      return [entry];
    });
    params.ctx.InboundHistory = [...existing, ...added]
      .toSorted((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
      .slice(-limit);
    return;
  }
  for (const window of windows) {
    const existing = Array.isArray(window.payload.messages)
      ? window.payload.messages.filter(
          (message): message is PromptMessage =>
            Boolean(message) && typeof message === "object" && !Array.isArray(message),
        )
      : [];
    const dedupeIds = window.sessionTranscriptDedupeMessageIds;
    const assistantTextKeys = window.sessionTranscriptAssistantTextDedupeKeys;
    const ids = new Set(filterStringEntries(dedupeIds));
    const assistantDedupeKeys = new Set(assistantTextKeys ?? []);
    const seen = new Set(existing.flatMap(messageKeys));
    const seenTranscript = new Set<string>();
    const added: PromptMessage[] = [];
    for (const item of transcript) {
      if (item.transcriptId && ids.has(item.transcriptId)) {
        continue;
      }
      const message = historyMessage(item.entry);
      const keys = messageKeys(message);
      const visibleAssistantKeys =
        item.role === "assistant"
          ? messageKeys({
              ...message,
              body: stripInlineDirectiveTagsForDelivery(item.entry.body).text,
            })
          : keys;
      if (
        keys.some((key) => seenTranscript.has(key)) ||
        (item.role === "assistant" &&
          visibleAssistantKeys.some((key) => assistantDedupeKeys.has(key))) ||
        (item.role === "user" && keys.some((key) => seen.has(key)))
      ) {
        continue;
      }
      keys.forEach((key) => seenTranscript.add(key));
      added.push(message);
    }
    let messages = [...added, ...existing].toSorted(compareMessages);
    if (!(messages.length <= limit)) {
      const pinned = messages.filter((message) => message.is_reply_target === true);
      const available = Math.max(0, limit - pinned.length);
      const recent =
        available === 0
          ? []
          : messages.filter((message) => message.is_reply_target !== true).slice(-available);
      messages = [...pinned.slice(-limit), ...recent].toSorted(compareMessages);
    }
    window.payload = { ...window.payload, messages };
    if (added.length > 0) {
      window.source = "session";
    }
  }
}
