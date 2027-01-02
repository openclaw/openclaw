import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  waitForSessionTranscriptProjection,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import type { SessionTranscriptBoundedMessageTailOptions } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  MAX_VISIBLE_MESSAGE_MAX_BYTES,
  MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  normalizeVisibleMessageLimit,
} from "../config/sessions/session-accessor.sqlite-visible-cursor.js";
import { captureSessionActorTranscriptRead } from "../config/sessions/session-actor-transcript-read.js";
import { isRebuildingSessionTranscript } from "../config/sessions/session-transcript-projection-unavailable.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import {
  AGENT_HOOK_HISTORY_LIMITS,
  agentHookHistorySourceField,
  boundAgentHookHistoryEvent,
  MAX_AGENT_HOOK_HISTORY_MESSAGES,
  type AgentHookHistorySource,
} from "../plugins/agent-hook-history.js";
import { projectModelContextMessages } from "../shared/model-context-message.js";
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
      signal?.throwIfAborted();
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
        {
          maxBytes,
          maxMessages,
          maxNewestBytes: MAX_VISIBLE_MESSAGE_MAX_BYTES,
          offset: 0,
          endExclusive: before,
        },
        signal,
      );
      signal?.throwIfAborted();
      if (!page) {
        return { messages: [], totalMessages: 0 };
      }
      const contiguous = page.events.slice(
        page.events.length - Math.min(page.events.length, page.newestContiguousEventCount),
      );
      const end = Math.min(before ?? page.totalMessages, page.totalMessages);
      const projected = projectModelContextMessages(contiguous.map(readMessage));
      const messages =
        page.serializedBytes > maxBytes
          ? projected.filter((message) => Buffer.byteLength(JSON.stringify(message)) <= maxBytes)
          : projected;
      const nextBefore = end - Math.max(1, messages.length);
      return {
        messages,
        totalMessages: page.totalMessages,
        ...(messages.length === 0 && page.scannedMessages > 0 ? { skippedOversized: true } : {}),
        ...(nextBefore > 0 ? { nextBefore } : {}),
      };
    },
  };
}

type AgentHookHistoryTarget = {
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

const harnessHistory = new WeakMap<
  () => void,
  { target: SessionTranscriptRuntimeTarget; signal?: AbortSignal; lifetime: AbortSignal }
>();

export function bindHarnessHookHistory(
  assertActive: () => void,
  target: AgentHookHistoryTarget,
  lifetime: AbortSignal,
  signal?: AbortSignal,
) {
  const resolved = resolveTarget(target);
  if (resolved) {
    harnessHistory.set(assertActive, { target: resolved, signal, lifetime });
  }
}

export function harnessHookHistoryContextField(
  context: { sessionKey?: string; sessionId?: string; historySignal?: AbortSignal },
  assertActive: () => void,
) {
  const binding = harnessHistory.get(assertActive);
  if (
    !binding ||
    binding.lifetime.aborted ||
    !matchesSessionTranscriptRef(context, binding.target.sessionKey, binding.target.sessionId)
  ) {
    return {};
  }
  try {
    assertActive();
  } catch {
    return {};
  }
  const signal =
    context.historySignal && binding.signal
      ? AbortSignal.any([binding.signal, context.historySignal])
      : (binding.signal ?? context.historySignal);
  return agentHookHistorySourceField(createAgentHookHistorySource(binding.target, signal));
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

export async function readCommandResetMessages(target: AgentHookHistoryTarget): Promise<unknown[]> {
  const resolved = resolveTarget(target);
  if (!resolved) {
    return [];
  }
  const page = await readHistoryWindow(resolved, {
    ...AGENT_HOOK_HISTORY_LIMITS,
    offset: 0,
    commandResetFallback: {
      maxMessages: MAX_AGENT_HOOK_HISTORY_MESSAGES,
      maxBytes: AGENT_HOOK_HISTORY_PAGE_MAX_BYTES,
    },
  });
  const messages = page?.events.map(readMessage) ?? [];
  return page && messages.length < page.totalMessages
    ? boundAgentHookHistoryEvent("before_reset", { messages }, true).messages
    : messages;
}
