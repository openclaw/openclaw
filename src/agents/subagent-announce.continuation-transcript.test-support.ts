import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  createVisibleAssistantResultEventMatcher,
  isEligibleRawContinuationBracketEventForRun,
} from "../sessions/transcript-visible-record.js";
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
  const record: SubagentRunRecord = {
    runId: params.childRunId,
    childSessionKey: params.childSessionKey,
    childAgentId,
    childSessionIdentity: params.childSessionIdentity ?? { sessionId },
    requesterSessionKey: params.requesterSessionKey,
    requesterDisplayKey: params.requesterSessionKey,
    requesterAgentId,
    ...(options?.requesterIdentity?.sessionId
      ? { completionRequesterSessionId: options.requesterIdentity.sessionId }
      : {}),
    ...(options?.requesterIdentity?.lifecycleRevision
      ? { completionRequesterLifecycleRevision: options.requesterIdentity.lifecycleRevision }
      : {}),
    ...(options?.requesterIdentity?.continuationChainId
      ? {
          completionRequesterContinuationChainId: options.requesterIdentity.continuationChainId,
        }
      : {}),
    task: params.task ?? "",
    cleanup: params.cleanup,
    createdAt: params.startedAt ?? 1,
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
