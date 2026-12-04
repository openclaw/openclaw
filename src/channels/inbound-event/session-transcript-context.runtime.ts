import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { isSessionBoundaryCommandText } from "../../auto-reply/command-detection.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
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
async function omitAnsweredRecentHistory(params: {
  agentId: string;
  ctx: FinalizedMsgContext;
  sessionKey: string;
  storePath: string;
}): Promise<void> {
  const history = params.ctx.InboundHistory ?? [];
  const candidates = history.filter((entry) => entry.messageId);
  if (candidates.length === 0) {
    return;
  }
  const timestamps = candidates.map((entry) => entry.timestamp);
  // Internal runtime activity is not a channel candidate; follow the selected identities.
  // A session row is never older than its platform message, give or take clock skew,
  // so the oldest candidate bounds the lookup.
  const turns = await readRecentUserAssistantTurnsForSession({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    candidateMessageIds: candidates.map((entry) => entry.messageId!),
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
      answered.set(turn.messageId, turn.text);
    }
    replied = false;
    unidentifiedReply = false;
  }
  if (answered.size > 0) {
    params.ctx.InboundHistory = history.filter(
      // Text equality cannot prove that historical attachments are unchanged.
      (entry) =>
        !entry.messageId ||
        Boolean(entry.media?.length) ||
        answered.get(entry.messageId) !== entry.body.trim(),
    );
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
    if (agentId) {
      await omitAnsweredRecentHistory({ ...params, agentId });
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
    const admittedAssistantIds = new Set<string>();
    const added: PromptMessage[] = [];
    for (const item of transcript) {
      if (item.transcriptId && ids.has(item.transcriptId)) {
        continue;
      }
      const message = historyMessage(item.entry);
      const keys = messageKeys(message);
      // Exact body hints coalesce supplemental text, not identities or stored turns.
      let visibleAssistantKeys = keys;
      if (item.role === "assistant") {
        const body = stripInlineDirectiveTagsForDelivery(item.entry.body).text;
        visibleAssistantKeys = [...messageKeys({ ...message, body }), `body:${body.trim()}`];
      }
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
      if (item.role === "assistant" && item.entry.messageId) {
        admittedAssistantIds.add(item.entry.messageId);
      }
    }
    // Canonical text and its native fragments are alternatives, not extra budget
    // slots. Missing/filtered canonical rows leave native fallback untouched.
    const native = existing.filter((message) => {
      const replacement =
        typeof message.message_id === "string"
          ? window.sessionTranscriptMessageReplacements?.[message.message_id]
          : undefined;
      return (
        message.is_reply_target === true || !replacement || !admittedAssistantIds.has(replacement)
      );
    });
    let messages = [...added, ...native].toSorted(compareMessages);
    if (!(messages.length <= limit)) {
      const pinned = messages.filter((message) => message.is_reply_target === true);
      const priorityOrder = new Map(
        filterStringEntries(window.sessionTranscriptPriorityMessageIds).map((id, index) => [
          id,
          index,
        ]),
      );
      const priority = messages
        .flatMap((message) => {
          const order =
            typeof message.message_id === "string"
              ? priorityOrder.get(message.message_id)
              : undefined;
          return message.is_reply_target !== true && order !== undefined
            ? [{ message, order }]
            : [];
        })
        .toSorted((left, right) => left.order - right.order)
        .map(({ message }) => message);
      const prioritySlots = Math.max(0, limit - pinned.length);
      const selectedPriority = prioritySlots === 0 ? [] : priority.slice(-prioritySlots);
      const available = Math.max(0, prioritySlots - selectedPriority.length);
      const recent =
        available === 0
          ? []
          : messages
              .filter((message) => message.is_reply_target !== true && !priority.includes(message))
              .slice(-available);
      messages = [...pinned.slice(-limit), ...selectedPriority, ...recent].toSorted(
        compareMessages,
      );
    }
    window.payload = { ...window.payload, messages };
    if (added.length > 0) {
      window.source = "session";
    }
  }
}
