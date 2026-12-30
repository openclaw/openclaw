import { UNNAMED_ROOT_REQUESTER_CHAIN_ID } from "../auto-reply/continuation/delegate-fold-payment.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  createVisibleAssistantResultEventMatcher,
  isEligibleRawContinuationBracketEventForRun,
} from "../sessions/transcript-visible-record.js";
import { loadSessionEntryByKey } from "./subagents/announce/subagent-announce-delivery.js";
import type { SubagentAnnounceFlowParams } from "./subagents/announce/subagent-announce.types.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagents/registry/subagent-registry.types.js";

const seededEventsByRunId = new Map<string, unknown[]>();

export function findSeededContinuationTranscriptEvent(
  _scope: unknown,
  match:
    | { kind?: string; runId?: string; excludeMirrors?: boolean }
    | ((event: unknown) => boolean),
): { event: unknown } | undefined {
  if (typeof match === "function") {
    for (const events of seededEventsByRunId.values()) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (match(events[i])) {
          return { event: events[i] };
        }
      }
    }
    return undefined;
  }
  const runId = match?.runId;
  if (!runId) {
    return undefined;
  }
  const events = seededEventsByRunId.get(runId);
  if (!events?.length) {
    return undefined;
  }
  if (match.kind === "earliest-raw-bracket") {
    for (const event of events) {
      if (isEligibleRawContinuationBracketEventForRun(event, runId)) {
        return { event };
      }
    }
    return undefined;
  }
  const matcher = createVisibleAssistantResultEventMatcher(runId, {
    excludeMirrors: match.excludeMirrors,
  });
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (matcher(events[i])) {
      return { event: events[i] };
    }
  }
  return undefined;
}

export async function runSubagentAnnounceWithAuthoritativeTranscript<T>(
  runFlow: (params: SubagentAnnounceFlowParams) => Promise<T>,
  params: SubagentAnnounceFlowParams,
  options?: {
    sessionId?: string;
    omitTranscript?: boolean;
    requesterIdentity?: {
      sessionId?: string;
      lifecycleRevision?: string;
      continuationChainId?: string;
    };
  },
): Promise<T> {
  const existingRun = subagentRuns.get(params.childRunId);
  const replyText = params.roundOneReply;
  const shouldSeed = !existingRun && !options?.omitTranscript && typeof replyText === "string";
  if (!shouldSeed) {
    return await runFlow(params);
  }
  const sessionId =
    options?.sessionId ?? params.childSessionIdentity?.sessionId ?? `session-${params.childRunId}`;
  const childAgentId =
    params.childAgentId ?? parseAgentSessionKey(params.childSessionKey)?.agentId ?? "main";
  const requesterAgentId =
    params.requesterAgentId ?? parseAgentSessionKey(params.requesterSessionKey)?.agentId ?? "main";
  let liveRequesterEntry:
    | { sessionId?: string; lifecycleRevision?: string; continuationChainId?: string }
    | undefined;
  if (!options?.requesterIdentity) {
    try {
      liveRequesterEntry = await loadSessionEntryByKey(
        params.requesterSessionKey,
        requesterAgentId,
      );
    } catch {
      liveRequesterEntry = undefined;
    }
    if (!liveRequesterEntry) {
      try {
        const storePath = resolveSessionStorePathCore(getRuntimeConfigSnapshot()?.session?.store, {
          agentId: requesterAgentId,
        });
        liveRequesterEntry = loadSessionEntry({
          agentId: requesterAgentId,
          storePath,
          sessionKey: params.requesterSessionKey,
        });
      } catch {
        liveRequesterEntry = undefined;
      }
    }
  }
  const requesterSessionId = options?.requesterIdentity?.sessionId ?? liveRequesterEntry?.sessionId;
  const requesterLifecycleRevision =
    options?.requesterIdentity?.lifecycleRevision ?? liveRequesterEntry?.lifecycleRevision;
  const requesterChainId =
    options?.requesterIdentity?.continuationChainId ??
    (liveRequesterEntry
      ? (liveRequesterEntry.continuationChainId ?? UNNAMED_ROOT_REQUESTER_CHAIN_ID)
      : undefined);
  const record: SubagentRunRecord = {
    runId: params.childRunId,
    childSessionKey: params.childSessionKey,
    childAgentId,
    childSessionIdentity: params.childSessionIdentity ?? { sessionId },
    requesterSessionKey: params.requesterSessionKey,
    requesterDisplayKey: params.requesterSessionKey,
    requesterAgentId,
    ...(requesterSessionId ? { completionRequesterSessionId: requesterSessionId } : {}),
    ...(requesterLifecycleRevision
      ? { completionRequesterLifecycleRevision: requesterLifecycleRevision }
      : {}),
    ...(requesterChainId ? { completionRequesterContinuationChainId: requesterChainId } : {}),
    task: params.task ?? "",
    cleanup: params.cleanup,
    createdAt: params.startedAt ?? 1,
    continuationCustodyArmed:
      replyText.includes("[[CONTINUE_") ||
      getRuntimeConfigSnapshot()?.agents?.defaults?.continuation?.enabled === true,
    execution: {
      status: "terminal",
      startedAt: params.startedAt ?? 1,
      endedAt: params.endedAt ?? 2,
      outcome: params.outcome ?? { status: "ok" },
      transcriptTarget: {
        agentId: childAgentId,
        sessionKey: params.childSessionKey,
        sessionId,
      },
    },
    completion: {
      required: true,
      resultText: replyText,
      terminalReply: params.terminalReply ?? { disposition: "visible", text: replyText },
    },
  };
  subagentRuns.set(params.childRunId, record);
  seededEventsByRunId.set(params.childRunId, [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: replyText }],
        stopReason: "stop",
        timestamp: params.endedAt ?? Date.now(),
        __openclaw: { runId: params.childRunId, runTerminal: true },
      },
    },
  ]);
  try {
    return await runFlow(params);
  } finally {
    subagentRuns.delete(params.childRunId);
    seededEventsByRunId.delete(params.childRunId);
  }
}
