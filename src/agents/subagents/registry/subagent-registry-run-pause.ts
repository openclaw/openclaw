import { isCronSessionKey, isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { AgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.types.js";
import type { ProcessSession } from "../../bash-process-registry.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import {
  capPauseMessage,
  clearDeliveryState,
  ensureCompletionState,
  resultsBeingRead,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { capFrozenResultText, FROZEN_RESULT_TEXT_MAX_BYTES } from "./subagent-registry-helpers.js";
import { mutateSubagentRuns, SubagentRegistryWriteError } from "./subagent-registry-persistence.js";
import type { SubagentCompletionRequest, SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentRunOwner,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import { isYieldedSubagentRun } from "./subagent-run-liveness.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

const COLLECTOR_YIELD_ERROR =
  "Collector yielded under a build that predates the admission gate, so it has no recorded collectorCompletion and nothing can continue it. Rerun the collector and have it end its turn normally instead of calling sessions_yield.";

const PAUSE_MESSAGE = "Paused awaiting continuation.";
export const readPauseMessage = (entry: SubagentRunRecord): string =>
  entry.pauseMessage ?? PAUSE_MESSAGE;

type YieldedRunContinuation =
  | { state: "continuable" }
  | { state: "answered" }
  | { state: "unreachable"; error: string };

export function hasRequesterFollowupForMessageWait(
  entry: SubagentRunRecord,
  childSessionRuns: Iterable<SubagentRunRecord>,
): boolean {
  return (
    entry.waitForMessage === true &&
    findLatestRequesterFollowup(entry, childSessionRuns) !== undefined
  );
}

export function findLatestRequesterFollowup(
  entry: SubagentRunRecord,
  childSessionRuns: Iterable<SubagentRunRecord>,
): SubagentRunRecord | undefined {
  if (!isSubagentPausedByYield(entry)) {
    return undefined;
  }
  const childAgentId = resolveSubagentChildAgentId(entry);
  return latestSubagentRun(
    childSessionRuns,
    (candidate) =>
      matchesSubagentChildSessionOwner(candidate, entry.childSessionKey, childAgentId) &&
      candidate.expectsCompletionMessage === true &&
      candidate.requesterSessionKey === entry.requesterSessionKey &&
      candidate.requesterAgentId === entry.requesterAgentId &&
      compareSubagentRunGeneration(candidate, entry) > 0,
  );
}

export function resolveYieldedRunContinuation(
  entry: SubagentRunRecord,
  requesterEnded = false,
  answeredByRequesterFollowup = false,
): YieldedRunContinuation {
  if (entry.waitForMessage && answeredByRequesterFollowup) {
    return { state: "answered" };
  }
  if (entry.waitForMessage && requesterEnded) {
    return {
      state: "unreachable",
      error:
        "Requester finished or was released while this subagent waited for a continuation message.",
    };
  }
  return entry.collect === true && entry.collectorCompletion === undefined
    ? { state: "unreachable", error: COLLECTOR_YIELD_ERROR }
    : { state: "continuable" };
}

export function isCompletionHeldByYield(
  entry: SubagentRunRecord,
  request: Pick<SubagentCompletionRequest, "reason" | "settleYielded">,
): boolean {
  return request.settleYielded === true
    ? !isYieldedSubagentRun(entry)
    : isSubagentPausedByYield(entry) && request.reason !== SUBAGENT_ENDED_REASON_KILLED;
}

type SubagentYieldClaim =
  | "nothing-pending"
  | "task-children-pending"
  | "pending-work"
  | { messageWaitRegistered: boolean };

export async function claimSubagentYieldInRuns(params: {
  runId: string;
  sessionKey: string;
  agentId: string;
  waitForMessage: boolean;
  commandsAwaited?: boolean;
  acknowledgment?: string;
  hasPendingWork: () => boolean;
  hasArmedEarlierChildren: () => boolean;
  runs: Map<string, SubagentRunRecord>;
  context: OpenClawStateWorkerContext;
  assertCurrent: () => void;
}): Promise<SubagentYieldClaim> {
  const expected = params.runs.get(params.runId);
  const isEligible = (entry: SubagentRunRecord | undefined): entry is SubagentRunRecord =>
    Boolean(
      entry &&
      isSameSubagentRunOwner(entry, expected) &&
      matchesSubagentChildSessionOwner(entry, params.sessionKey, params.agentId) &&
      !entry.collect &&
      entry.execution.status === "running" &&
      !isSubagentCompletionCancelled(entry) &&
      isSameSubagentRunOwner(
        entry,
        latestSubagentRun(
          params.runs.values(),
          (candidate) =>
            matchesSubagentChildSessionOwner(candidate, params.sessionKey, params.agentId) &&
            (candidate.taskRunId ?? candidate.runId) === (entry.taskRunId ?? entry.runId),
        ),
      ),
    );
  params.assertCurrent();
  const requester = expected?.requesterSessionKey;
  const requesterCanAnswer = !isCronSessionKey(requester) && !isSubagentSessionKey(requester);
  if (!isEligible(expected) || (params.commandsAwaited && !requesterCanAnswer)) {
    return "nothing-pending";
  }
  if (params.hasPendingWork()) {
    return "pending-work";
  }
  if (!params.waitForMessage) {
    return expected.expectsCompletionMessage === true && params.hasArmedEarlierChildren()
      ? "task-children-pending"
      : "nothing-pending";
  }
  const assertCurrent = () => {
    params.assertCurrent();
    if (!isEligible(params.runs.get(params.runId))) {
      throw new Error("Subagent yield lost its current native task");
    }
    if (params.hasPendingWork()) {
      throw new Error("Subagent yield has uncollected background work");
    }
  };
  let published = false;
  const claim = await mutateSubagentRuns(
    [params.runId],
    (rows) => {
      const entry = rows.get(params.runId);
      if (!entry) {
        throw new Error("Subagent yield lost its current native task");
      }
      const messageWaitRegistered = entry.expectsCompletionMessage === true;
      if (entry.waitForMessage) {
        return { value: { messageWaitRegistered } };
      }
      const next: SubagentRunRecord = {
        ...entry,
        ...(!params.commandsAwaited && {
          waitForMessage: true,
          recovery: messageWaitRegistered ? "checkpoint" : undefined,
        }),
        pauseMessage: messageWaitRegistered
          ? (capPauseMessage(params.acknowledgment) ?? PAUSE_MESSAGE)
          : undefined,
      };
      return { value: { messageWaitRegistered }, postimages: new Map([[entry.runId, next]]) };
    },
    {
      runs: params.runs,
      context: params.context,
      assertCurrent,
      onPublished: () => {
        published = true;
      },
    },
  );
  try {
    assertCurrent();
  } catch (error) {
    throw new SubagentRegistryWriteError(
      published ? "committed" : "not-committed",
      error,
      published ? "published" : undefined,
    );
  }
  return claim;
}

export function getHeldSubagentReply(entry: SubagentRunRecord): string | undefined {
  return entry.execution.outcome === undefined &&
    (entry.execution.status === "running" || isSubagentPausedByYield(entry)) &&
    !entry.completion?.terminalReply
    ? entry.completion?.resultText?.trim() || undefined
    : undefined;
}

export function readUnreadPauseMessage(entry: SubagentRunRecord): string | undefined {
  return isSubagentPausedByYield(entry) &&
    !entry.delivery?.readByRunId &&
    !resultsBeingRead.has(entry.runId)
    ? entry.pauseMessage
    : undefined;
}

export function getCarriedSubagentReply(entry: SubagentRunRecord): string {
  return joinHeldSubagentReply(
    getHeldSubagentReply(entry),
    entry.waitForMessage ? undefined : readUnreadPauseMessage(entry),
  );
}

const HELD_REPLY_MIN_BYTES = 1024;
export const plainReplyPauses = new WeakMap<object, ProcessSession[]>();

export function readHeldReplyText(
  reply: AgentRunTerminalReplySnapshot | undefined,
  finalAnswer: string | undefined,
): string | undefined {
  return reply?.disposition === "visible" ? (finalAnswer ?? reply.text) : undefined;
}

export function joinHeldSubagentReply(held: string | undefined, reply: string | undefined) {
  const answer = reply?.trim();
  if (!held || !answer || answer === held) {
    return capFrozenResultText(held || answer || "");
  }
  const joined = `${held}\n\n${answer}`;
  if (Buffer.byteLength(joined, "utf8") <= FROZEN_RESULT_TEXT_MAX_BYTES) {
    return joined;
  }
  const reserved = Math.min(HELD_REPLY_MIN_BYTES, Buffer.byteLength(held, "utf8")) + 2;
  const latest = capFrozenResultText(answer, FROZEN_RESULT_TEXT_MAX_BYTES - reserved);
  const room = FROZEN_RESULT_TEXT_MAX_BYTES - Buffer.byteLength(`\n\n${latest}`, "utf8");
  return `${capFrozenResultText(held, room)}\n\n${latest}`;
}

export function markSubagentRunPausedAfterYield(params: {
  entry: SubagentRunRecord;
  heldReply?: string;
  startedAt?: number;
  endedAt?: number;
}): boolean {
  const { entry } = params;
  if (
    (shouldSuppressSubagentSessionEffects(entry) &&
      (resolveSubagentChildAuthority(entry).status !== "legacy-unverified" ||
        (entry.execution.status === "terminal" && !isSubagentPausedByYield(entry)))) ||
    entry.endedReason === SUBAGENT_ENDED_REASON_KILLED ||
    entry.suppressAnnounceReason === "killed" ||
    (entry.cleanup === "delete" && Number.isFinite(entry.deleteCleanupDispatchedAt))
  ) {
    return false;
  }
  const previousReply = getHeldSubagentReply(entry);
  const heldReply = isSubagentPausedByYield(entry)
    ? previousReply
    : joinHeldSubagentReply(previousReply, params.heldReply) || undefined;
  let mutated = false;
  if (typeof params.startedAt === "number" && entry.execution.startedAt !== params.startedAt) {
    entry.execution = { ...entry.execution, startedAt: params.startedAt };
    if (typeof entry.sessionStartedAt !== "number") {
      entry.sessionStartedAt = params.startedAt;
    }
    mutated = true;
  }
  const endedAt = typeof params.endedAt === "number" ? params.endedAt : Date.now();
  if (
    entry.execution.status !== "terminal" ||
    entry.execution.endedAt !== endedAt ||
    entry.execution.outcome !== undefined
  ) {
    entry.execution = { ...entry.execution, status: "terminal", endedAt };
    delete entry.execution.outcome;
    mutated = true;
  }
  if (!isSubagentPausedByYield(entry)) {
    entry.pauseReason = "sessions_yield";
    mutated = true;
  }
  if (entry.archiveAtMs !== undefined) {
    delete entry.archiveAtMs;
    mutated = true;
  }
  for (const key of ["endedReason", "cleanupCompletedAt"] as const) {
    if (entry[key] !== undefined) {
      entry[key] = undefined;
      mutated = true;
    }
  }
  if (entry.cleanupHandled === true) {
    entry.cleanupHandled = false;
    mutated = true;
  }
  if (entry.delivery !== undefined) {
    clearDeliveryState(entry);
    mutated = true;
  }
  const completion = ensureCompletionState(entry);
  if (completion.resultText !== heldReply) {
    completion.resultText = heldReply;
    completion.capturedAt = heldReply === undefined ? undefined : endedAt;
    completion.terminalReply = undefined;
    mutated = true;
  }
  return mutated;
}
