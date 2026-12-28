import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  waitForSessionTranscriptProjection,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import type { SessionTranscriptBoundedMessageTailOptions } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  MAX_HOOK_NAVIGATION_ENTRIES,
  MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  normalizeVisibleMessageLimit,
} from "../config/sessions/session-accessor.sqlite-visible-cursor.js";
import { captureSessionActorTranscriptRead } from "../config/sessions/session-actor-transcript-read.js";
import { isRebuildingSessionTranscript } from "../config/sessions/session-transcript-projection-unavailable.js";
import {
  AGENT_HOOK_HISTORY_LIMITS,
  agentHookHistorySourceField,
  boundAgentHookHistoryEvent,
  MAX_AGENT_HOOK_HISTORY_MESSAGES,
  type AgentHookHistorySource,
} from "../plugins/agent-hook-history.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "./session-transcript-readers.js";

const AGENT_HOOK_HISTORY_PAGE_MAX_BYTES = 8 * 1024 * 1024;

async function readHistoryWindow(
  target: SessionTranscriptRuntimeTarget,
  options: SessionTranscriptBoundedMessageTailOptions,
  signal?: AbortSignal,
) {
  const memory = captureSessionActorTranscriptRead(target, signal);
  if (memory?.missing) {
    return undefined;
  }
  const scope = memory?.target ?? target;
  if (!memory) {
    const { restoreSessionColdTranscript } =
      await import("../config/sessions/session-cold-storage.js");
    await restoreSessionColdTranscript(scope, () => signal?.throwIfAborted());
  }
  await waitForSessionTranscriptProjection(scope, signal);
  const read = () => readSessionTranscriptBoundedMessageTailPageAsync(scope, options, signal);
  return await read().catch(async (error: unknown) => {
    if (!isRebuildingSessionTranscript(error, scope)) {
      throw error;
    }
    await waitForSessionTranscriptProjection(scope, signal);
    return await read();
  });
}

function readMessage({ event }: { event: unknown }): unknown {
  return typeof event === "object" && event !== null ? Reflect.get(event, "message") : undefined;
}

function createAgentHookHistorySource(
  target: SessionTranscriptRuntimeTarget,
  signal?: AbortSignal,
): AgentHookHistorySource {
  return {
    available: true,
    async readPage(input) {
      const maxMessages = normalizeVisibleMessageLimit(
        input.maxMessages,
        1,
        MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
        "maxMessages",
      );
      const maxBytes = normalizeVisibleMessageLimit(
        input.maxBytes,
        1_024,
        AGENT_HOOK_HISTORY_PAGE_MAX_BYTES,
        "maxBytes",
      );
      const before = input.before === 0 ? undefined : input.before;
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
        throw new RangeError("before must be a nonnegative integer");
      }
      const page = await readHistoryWindow(
        target,
        { maxBytes, maxMessages, offset: 0, endExclusive: before },
        signal,
      );
      if (!page) {
        return { messages: [], totalMessages: 0 };
      }
      const contiguous = page.events.slice(
        page.events.length - Math.min(page.events.length, page.newestContiguousEventCount),
      );
      const end = Math.min(before ?? page.totalMessages, page.totalMessages);
      const nextBefore = end - Math.max(1, contiguous.length);
      return {
        messages: contiguous.map(readMessage),
        totalMessages: page.totalMessages,
        ...(contiguous.length === 0 && page.scannedMessages > 0 ? { skippedOversized: true } : {}),
        ...(nextBefore > 0 ? { nextBefore } : {}),
      };
    },
  };
}

export type AgentHookHistoryTarget = {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  storePath?: string;
  sessionFile?: string;
};

function resolveTarget(target: AgentHookHistoryTarget | undefined) {
  const marker = target?.storePath ? undefined : parseSqliteSessionFileMarker(target?.sessionFile);
  const agentId = target?.agentId ?? marker?.agentId;
  const sessionId = target?.sessionId ?? marker?.sessionId;
  const storePath = target?.storePath ?? marker?.storePath;
  const sessionKey = target?.sessionKey;
  return agentId && sessionId && sessionKey && storePath
    ? { agentId, sessionId, sessionKey, storePath }
    : undefined;
}

export function agentHookHistoryContextField(
  target: AgentHookHistoryTarget | undefined,
  signal?: AbortSignal,
) {
  const resolved = resolveTarget(target);
  return agentHookHistorySourceField(
    resolved ? createAgentHookHistorySource(resolved, signal) : undefined,
  );
}

export async function canReadAgentHookModelContext(
  target: AgentHookHistoryTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  const resolved = resolveTarget(target);
  if (!resolved) {
    return !target.storePath && !parseSqliteSessionFileMarker(target.sessionFile);
  }
  const page = await readHistoryWindow(
    resolved,
    { maxMessages: 0, maxBytes: 0, offset: 0 },
    signal,
  );
  return page !== undefined && page.snapshot.indexedSeq < MAX_HOOK_NAVIGATION_ENTRIES;
}

export async function readAgentHookHistoryTail(
  target: AgentHookHistoryTarget,
  signal?: AbortSignal,
  maxMessages?: number,
): Promise<{ messages: unknown[]; totalMessages: number }> {
  const resolved = resolveTarget(target);
  if (!resolved) {
    return { messages: [], totalMessages: -1 };
  }
  const page = await readHistoryWindow(
    resolved,
    maxMessages === undefined
      ? {
          ...AGENT_HOOK_HISTORY_LIMITS,
          offset: 0,
          fallback: {
            maxMessages: MAX_AGENT_HOOK_HISTORY_MESSAGES,
            maxBytes: AGENT_HOOK_HISTORY_PAGE_MAX_BYTES,
          },
        }
      : { maxMessages, maxBytes: AGENT_HOOK_HISTORY_PAGE_MAX_BYTES, offset: 0 },
    signal,
  );
  const messages = page?.events.map(readMessage) ?? [];
  const totalMessages = page?.totalMessages ?? 0;
  return {
    messages:
      messages.length < totalMessages
        ? boundAgentHookHistoryEvent("before_reset", { messages }, true).messages
        : messages,
    totalMessages,
  };
}
