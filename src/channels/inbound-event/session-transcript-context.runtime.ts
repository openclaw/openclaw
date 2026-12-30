import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  getHistoryLimitFromSessionKey,
  limitHistoryTurns,
} from "../../agents/embedded-agent-runner/history.js";
import { resolveEmbeddedSessionContextLimits } from "../../agents/embedded-agent-runner/run/session-context-limits.js";
import { readRuntimeContextFragments } from "../../agents/internal-runtime-context.js";
import { isSessionBoundaryCommandText } from "../../auto-reply/command-detection.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import { normalizeInboundTextNewlines } from "../../auto-reply/reply/inbound-text.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import { isSessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  readRecentUserAssistantTextForSession,
  readRecentUserAssistantTurnsForSession,
} from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { projectRecordedModelPrompt } from "../../sessions/user-turn-transcript.message.js";
import { extractFirstTextBlock } from "../../shared/chat-message-content.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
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

export async function shouldRecoverSessionContextRecord(params: {
  agentId: string;
  sessionKey: string;
  storePath: string;
  record: string;
  timestamp: number;
  cfg?: OpenClawConfig;
  accountId?: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const record = params.record.trim();
  if (!record || !Number.isFinite(params.timestamp)) {
    return false;
  }
  const contains = (value: string | undefined) => value?.includes(record) ?? false;
  return withSessionEntryReadOnlyInWorker(
    { agentId: params.agentId, sessionKey: params.sessionKey, storePath: params.storePath },
    () => {},
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      if (!read.value?.sessionId) {
        return false;
      }
      const { SessionManager } = await import("../../agents/sessions/session-manager.js");
      let manager: Awaited<ReturnType<typeof SessionManager.openModelContextAsync>>;
      try {
        const target = captureSessionTranscriptTargetBinding({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionId: read.value.sessionId,
          storePath: owner.source?.path ?? owner.scope?.storePath ?? params.storePath,
          env: owner.scope?.env,
        });
        manager = await SessionManager.openModelContextAsync(target, {
          limits: resolveEmbeddedSessionContextLimits({}),
          signal: params.signal,
        });
      } catch (error) {
        if (error instanceof RangeError || isSessionTranscriptProjectionUnavailableError(error)) {
          return false;
        }
        throw error;
      }
      owner.assertCurrent();
      const boundary = manager
        .getBranch()
        .findLast((entry) => entry.type === "reset" || entry.type === "compaction");
      if (
        boundary?.type !== "reset" ||
        (boundary.reason !== "new" && boundary.reason !== "reset") ||
        (boundary.firstKeptEntryId !== undefined && boundary.firstKeptEntryId !== boundary.id) ||
        !(params.timestamp < Date.parse(boundary.timestamp))
      ) {
        return false;
      }
      const projected = projectTranscriptForModel(manager.buildSessionContext().messages);
      const historyLimit = getHistoryLimitFromSessionKey(params.sessionKey, params.cfg, {
        accountId: params.accountId,
      });
      const messages = historyLimit ? limitHistoryTurns([...projected], historyLimit) : projected;
      return !messages.some((stored) => {
        const message = projectRecordedModelPrompt(stored);
        return (
          (message.role === "user" && contains(extractFirstTextBlock(message))) ||
          readRuntimeContextFragments(message).some(
            (fragment) => fragment.kind === "conversation-data" && contains(fragment.text),
          )
        );
      });
    },
  );
}

function resolveAnsweredBatchBodies(
  text: string,
  messageIds: string[],
  bodies: ReadonlyMap<string, ReadonlySet<string>>,
): Array<string | undefined> | undefined {
  let positions = new Map<number, Array<string | undefined>>([[0, []]]);
  for (const [index, id] of messageIds.entries()) {
    const next = new Map<number, Array<string | undefined>>();
    for (const [offset, parts] of positions) {
      for (const body of bodies.get(id) ?? []) {
        const joined = index === 0 ? body : `\n${body}`;
        const fragment = offset === 0 ? joined.trimStart() : joined;
        const length = Math.min(fragment.length, text.length - offset);
        if (!text.startsWith(fragment.slice(0, length), offset) || fragment.slice(length).trim()) {
          continue;
        }
        const end = offset + length;
        const matched = [...parts, body];
        const previous = next.get(end);
        next.set(
          end,
          previous
            ? previous.map((part, partIndex) => (part === matched[partIndex] ? part : undefined))
            : matched,
        );
      }
    }
    if (next.size === 0) {
      return undefined;
    }
    positions = next;
  }
  return positions.get(text.length);
}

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
  const bodies = new Map<string, Set<string>>();
  for (const entry of candidates) {
    const id = entry.messageId!;
    const versions = bodies.get(id) ?? new Set<string>();
    versions.add(normalizeInboundTextNewlines(entry.body));
    bodies.set(id, versions);
  }
  const timestamps = candidates.map((entry) => entry.timestamp);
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
  const answered = new Map<string, Set<string>>();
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
        const parts = resolveAnsweredBatchBodies(turn.text, turn.messageIds, bodies);
        if (parts) {
          for (const [partIndex, id] of turn.messageIds.entries()) {
            const body = parts[partIndex];
            if (body !== undefined) {
              answered.set(id, new Set([body]));
            }
          }
        }
      } else {
        answered.set(
          turn.messageId,
          new Set(
            [...(bodies.get(turn.messageId) ?? [])].filter((body) => body.trim() === turn.text),
          ),
        );
      }
    }
    replied = false;
    unidentifiedReply = false;
  }
  if (answered.size > 0) {
    return history.filter(
      (entry) =>
        !entry.messageId ||
        Boolean(entry.media?.length) ||
        !answered.get(entry.messageId)?.has(normalizeInboundTextNewlines(entry.body)),
    );
  }
  return history;
}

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
