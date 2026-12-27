import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  waitForSessionTranscriptProjection,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import {
  MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  normalizeVisibleMessageLimit,
} from "../config/sessions/session-accessor.sqlite-visible-cursor.js";
import { captureSessionActorTranscriptRead } from "../config/sessions/session-actor-transcript-read.js";
import { isRebuildingSessionTranscript } from "../config/sessions/session-transcript-projection-unavailable.js";
import {
  agentHookHistorySourceField,
  MAX_AGENT_HOOK_HISTORY_MESSAGES,
  type AgentHookHistorySource,
} from "../plugins/agent-hook-history.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "./session-transcript-readers.js";

const AGENT_HOOK_HISTORY_PAGE_MAX_BYTES = 8 * 1024 * 1024;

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
      const memory = captureSessionActorTranscriptRead(target, signal);
      if (memory?.missing) {
        return { messages: [], totalMessages: 0 };
      }
      const scope = memory?.target ?? target;
      if (!memory) {
        const { restoreSessionColdTranscript } =
          await import("../config/sessions/session-cold-storage.js");
        await restoreSessionColdTranscript(scope, () => signal?.throwIfAborted());
      }
      await waitForSessionTranscriptProjection(scope, signal);
      const read = () =>
        readSessionTranscriptBoundedMessageTailPageAsync(
          scope,
          { maxBytes, maxMessages, offset: 0, endExclusive: before },
          signal,
        );
      const page = await read().catch(async (error: unknown) => {
        if (!isRebuildingSessionTranscript(error, scope)) {
          throw error;
        }
        await waitForSessionTranscriptProjection(scope, signal);
        return await read();
      });
      const contiguous = page.events.slice(
        page.events.length - Math.min(page.events.length, page.newestContiguousEventCount),
      );
      const end = Math.min(before ?? page.totalMessages, page.totalMessages);
      const nextBefore = end - Math.max(1, contiguous.length);
      return {
        messages: contiguous.map(({ event }) =>
          typeof event === "object" && event !== null ? Reflect.get(event, "message") : undefined,
        ),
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

export async function readAgentHookHistoryTail(
  target: AgentHookHistoryTarget,
  signal?: AbortSignal,
  maxMessages = MAX_AGENT_HOOK_HISTORY_MESSAGES,
): Promise<{ messages: unknown[]; totalMessages: number }> {
  const resolved = resolveTarget(target);
  if (!resolved) {
    return { messages: [], totalMessages: -1 };
  }
  const page = await createAgentHookHistorySource(resolved, signal).readPage({
    maxMessages,
    maxBytes: AGENT_HOOK_HISTORY_PAGE_MAX_BYTES,
  });
  return { messages: [...page.messages], totalMessages: page.totalMessages };
}
