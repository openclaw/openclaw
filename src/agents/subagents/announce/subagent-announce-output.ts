import { formatCompactTokenCount, safeParseJsonRecord } from "@openclaw/normalization-core";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
  isRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  findTranscriptEvent,
  type SessionTranscriptRuntimeTarget,
} from "../../../config/sessions/session-accessor.js";
import { findSessionTranscriptArchiveEventReadOnly } from "../../../config/sessions/session-history.js";
import { resolveFreshSessionTotalTokens } from "../../../config/sessions/types.js";
import { isFastTestRuntimeEnv } from "../../../infra/env.js";
import { formatDurationCompact } from "../../../infra/format-time/format-duration.js";
import { isSilentAssistantTranscriptMessage } from "../../../shared/chat-message-content.js";
import { isContractToolCallBlock, readToolCallName } from "../../../shared/tool-block-contract.js";
import { sleep } from "../../../utils/sleep.js";
import type { AgentRunDisposition } from "../../internal-event-contract.js";
import { extractStoredAssistantText } from "../../tools/chat-history-text.js";
import { resolveSubagentChildAgentId } from "../registry/subagent-child-owner-match.js";
import { describeReadyEndedSubagentCommands } from "../registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import type { LatestSubagentRunReadIndex } from "../registry/subagent-registry-queries.js";
import type { SubagentRunReadRecord } from "../registry/subagent-registry-read.types.js";
import { prepareSubagentRunsSnapshotForRunIds } from "../registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isRequesterCompletionCohortCurrent } from "../registry/subagent-requester-settle-identity.js";
import {
  isSameSubagentTask,
  recordLatestSubagentRun,
} from "../registry/subagent-run-generation.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import {
  prepareChildCompletionFindings,
  readSubagentRunAnnounceResultUsing,
  readSubagentRunFinalAnswerUsing,
  SubagentAnnouncePreparationConflictError,
  type ChildCompletionRow,
  type PreparedAnnounceResult,
} from "./subagent-announce-result.js";
import {
  callSubagentLifecycleGateway,
  getRuntimeConfig,
  readCollectorTranscriptPages,
  readSubagentSessionEntry,
  readSessionMessagesAsync,
  resolveSessionStorePathCore,
} from "./subagent-announce.runtime.js";

function readStructuredToolPayload(content: unknown): Record<string, unknown> | undefined {
  const record = asOptionalRecord(content);
  if (record) {
    return record;
  }
  if (typeof content === "string") {
    return safeParseJsonRecord(content.trim());
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  for (const block of content) {
    const text = asOptionalRecord(block)?.text;
    if (typeof text !== "string") {
      continue;
    }
    const parsed = safeParseJsonRecord(text.trim());
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

const FAST_TEST_RETRY_INTERVAL_MS = 8;

type CompletedCollectorTurn = { startedAt: number; endedAt: number };

type SubagentOutputSnapshot = {
  previousAssistantCalledYield?: boolean;
  latestText?: string;
  latestToolCallCount?: number;
  waitingForContinuation?: boolean;
};

/** Total read of a run's disposition; see `SubagentRunOutcome.disposition`. */
export function resolveSubagentRunDisposition(
  outcome: SubagentRunOutcome | undefined,
): AgentRunDisposition {
  return outcome?.disposition ?? "exited";
}

/** True when the completion event describes a child that has not stopped. */
export function isSubagentRunStillRunning(outcome: SubagentRunOutcome | undefined): boolean {
  return resolveSubagentRunDisposition(outcome) === "still-running";
}

export function withSubagentOutcomeTiming(
  outcome: SubagentRunOutcome,
  timing: {
    startedAt?: number;
    endedAt?: number;
  },
): SubagentRunOutcome {
  const startedAt = asFiniteNumber(timing.startedAt) ?? asFiniteNumber(outcome.startedAt);
  const endedAt = asFiniteNumber(timing.endedAt) ?? asFiniteNumber(outcome.endedAt);
  const nextTiming: Pick<SubagentRunOutcome, "startedAt" | "endedAt" | "elapsedMs"> = {};
  if (typeof startedAt === "number") {
    nextTiming.startedAt = startedAt;
  }
  if (typeof endedAt === "number") {
    nextTiming.endedAt = endedAt;
  }
  if (typeof startedAt === "number" && typeof endedAt === "number") {
    nextTiming.elapsedMs = Math.max(0, endedAt - startedAt);
  }
  return { ...outcome, ...nextTiming };
}

function applySubagentOutputPage(
  snapshot: SubagentOutputSnapshot,
  messages: readonly unknown[],
  completedCollectorTurn?: CompletedCollectorTurn,
): void {
  let previousAssistantCalledYield = snapshot.previousAssistantCalledYield ?? false;
  for (const message of messages) {
    const record = asOptionalObjectRecord(message);
    if (!record) {
      continue;
    }
    if (completedCollectorTurn) {
      const metadata = asOptionalObjectRecord(record["__openclaw"]);
      const timestamp =
        asFiniteNumber(metadata?.recordTimestampMs) ?? asFiniteNumber(record.timestamp);
      if (
        timestamp === undefined ||
        timestamp < completedCollectorTurn.startedAt ||
        timestamp > completedCollectorTurn.endedAt
      ) {
        continue;
      }
    }
    const { role, provenance } = record;
    if (role === "user" || (isRecord(provenance) && provenance.kind === "inter_session")) {
      snapshot.latestText = undefined;
      snapshot.latestToolCallCount = undefined;
      snapshot.waitingForContinuation = false;
      previousAssistantCalledYield = false;
      continue;
    }
    if (role === "assistant") {
      previousAssistantCalledYield =
        !Array.isArray(record) &&
        ((Array.isArray(record.content) &&
          record.content.some(
            (block) =>
              isContractToolCallBlock(block) && readToolCallName(block) === "sessions_yield",
          )) ||
          [record.toolCalls, record.tool_calls].some(
            (toolCalls) =>
              Array.isArray(toolCalls) &&
              toolCalls.some((toolCall) => {
                const callRecord = asOptionalRecord(toolCall);
                return callRecord ? readToolCallName(callRecord) === "sessions_yield" : false;
              }),
          ));
      snapshot.waitingForContinuation = previousAssistantCalledYield;
      if (completedCollectorTurn && previousAssistantCalledYield) {
        snapshot.latestToolCallCount = undefined;
      }
      if (isSilentAssistantTranscriptMessage(message)) {
        snapshot.latestText = undefined;
        continue;
      }
      if (previousAssistantCalledYield) {
        snapshot.latestText = completedCollectorTurn
          ? extractStoredAssistantText(message)?.trim() || undefined
          : undefined;
        continue;
      }
      const toolCalls = record.toolCalls ?? record.tool_calls;
      const toolCallCount =
        (Array.isArray(record.content)
          ? record.content.filter(isContractToolCallBlock).length
          : 0) + (Array.isArray(toolCalls) ? toolCalls.length : 0);
      if (toolCallCount > 0) {
        snapshot.latestText = undefined;
        snapshot.latestToolCallCount = (snapshot.latestToolCallCount ?? 0) + toolCallCount;
        continue;
      }
      const text = extractStoredAssistantText(message)?.trim();
      if (text) {
        snapshot.latestText = text;
      }
      continue;
    }
    if (
      !Array.isArray(record) &&
      (role === "toolResult" || role === "tool") &&
      (readToolCallName(record) === "sessions_yield" ||
        (previousAssistantCalledYield &&
          (asOptionalRecord(record.details)?.status === "yielded" ||
            readStructuredToolPayload(record.content)?.status === "yielded")))
    ) {
      if (!completedCollectorTurn) {
        snapshot.latestText = undefined;
      }
      snapshot.waitingForContinuation = true;
      previousAssistantCalledYield = false;
      continue;
    }
    previousAssistantCalledYield = false;
  }
  snapshot.previousAssistantCalledYield = previousAssistantCalledYield;
}

export async function readSubagentOutput(
  sessionKey: string,
  outcome?: SubagentRunOutcome,
  options?: {
    childAgentId?: string;
    sessionTarget?: SessionTranscriptRuntimeTarget;
    completedCollectorTurn?: CompletedCollectorTurn;
  },
): Promise<string | undefined> {
  const agentId =
    options?.sessionTarget?.agentId ??
    resolveSubagentChildAgentId({
      childSessionKey: sessionKey,
      childAgentId: options?.childAgentId,
    });
  if (!agentId) {
    return undefined;
  }
  const collectorTurn = options?.completedCollectorTurn;
  const snapshot: SubagentOutputSnapshot = {};
  if (collectorTurn) {
    if (
      !options.sessionTarget ||
      !Number.isFinite(collectorTurn.startedAt) ||
      !Number.isFinite(collectorTurn.endedAt) ||
      collectorTurn.endedAt < collectorTurn.startedAt
    ) {
      return undefined;
    }
    // Record timestamps can be out of order. Carry the summary across every page.
    for await (const page of readCollectorTranscriptPages(options.sessionTarget)) {
      applySubagentOutputPage(snapshot, page.messages, collectorTurn);
    }
  } else if (options?.sessionTarget) {
    const messages = await readSessionMessagesAsync(options.sessionTarget, {
      mode: "recent",
      maxMessages: 100,
      maxBytes: 1024 * 1024,
    });
    applySubagentOutputPage(snapshot, messages);
  } else {
    const history = await callSubagentLifecycleGateway({
      method: "chat.history",
      params: { sessionKey, limit: 100, agentId },
    });
    applySubagentOutputPage(snapshot, Array.isArray(history?.messages) ? history.messages : []);
  }
  if (snapshot.waitingForContinuation && !collectorTurn) {
    return undefined;
  }
  if (snapshot.latestText) {
    return snapshot.latestText;
  }
  if (outcome?.status === "timeout" && (snapshot.latestToolCallCount ?? 0) > 0) {
    return `${snapshot.latestToolCallCount} tool call(s) made without visible output.`;
  }
  return undefined;
}

async function readOutputWithRetry(
  maxWaitMs: number,
  retryIntervalMs: number,
  readOutput: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const waitMs = Math.max(0, Math.min(maxWaitMs, 15_000));
  if (!(waitMs > 0)) {
    return undefined;
  }
  const deadlineAt = performance.now() + waitMs;
  for (;;) {
    const result = await readOutput();
    if (result?.trim()) {
      return result;
    }
    const remainingMs = deadlineAt - performance.now();
    if (remainingMs <= 0) {
      return result;
    }
    await sleep(Math.min(retryIntervalMs, remainingMs));
  }
}

export async function readLatestSubagentOutputWithRetry(params: {
  sessionKey: string;
  childAgentId?: string;
  maxWaitMs: number;
  outcome?: SubagentRunOutcome;
}): Promise<string | undefined> {
  return await readOutputWithRetry(
    params.maxWaitMs,
    isFastTestRuntimeEnv() ? FAST_TEST_RETRY_INTERVAL_MS : 100,
    () =>
      readSubagentOutput(params.sessionKey, params.outcome, { childAgentId: params.childAgentId }),
  );
}

export async function readSubagentTimeoutProgress(
  sessionKey: string,
  maxWaitMs: number,
  outcome: SubagentRunOutcome,
  childAgentId?: string,
): Promise<string | undefined> {
  const initial = await readSubagentOutput(sessionKey, outcome, { childAgentId });
  const progress = initial?.trim()
    ? initial
    : await readLatestSubagentOutputWithRetry({ sessionKey, childAgentId, maxWaitMs, outcome });
  return progress;
}

export async function captureSubagentCompletionReply(
  sessionKey: string,
  options?: {
    waitForReply?: boolean;
    outcome?: SubagentRunOutcome;
    sessionTarget?: SessionTranscriptRuntimeTarget;
    completedCollectorTurn?: CompletedCollectorTurn;
  },
): Promise<string | undefined> {
  const waitForReply = options?.waitForReply;
  const maxWaitMs = isFastTestRuntimeEnv() ? 50 : 1_500;
  const retryIntervalMs = isFastTestRuntimeEnv() ? FAST_TEST_RETRY_INTERVAL_MS : 100;
  const readOutput = () =>
    readSubagentOutput(sessionKey, options?.outcome, {
      sessionTarget: options?.sessionTarget,
      completedCollectorTurn: options?.completedCollectorTurn,
    });
  const immediate = await readOutput();
  if (immediate?.trim()) {
    return immediate;
  }
  if (waitForReply === false) {
    return undefined;
  }
  return await readOutputWithRetry(maxWaitMs, retryIntervalMs, readOutput);
}

type AnnounceRunReader = (runId: string) => SubagentRunRecord | undefined;

async function prepareAnnounceRunReader(runIds: string[]): Promise<AnnounceRunReader> {
  const prepared = await prepareSubagentRunsSnapshotForRunIds(subagentRuns, runIds);
  return (runId) => {
    const current = prepared.consume((runs) => runs.get(runId));
    return current.ready ? current.value : undefined;
  };
}

export async function readSubagentRunAnnounceResult(
  child: SubagentRunRecord,
  readSubagentRun?: AnnounceRunReader,
): Promise<PreparedAnnounceResult> {
  return await readSubagentRunAnnounceResultUsing(child, {
    readSubagentRun: readSubagentRun ?? (await prepareAnnounceRunReader([child.runId])),
    findTranscriptEvent,
    findSessionTranscriptArchiveEventReadOnly,
    getRuntimeConfig,
    readSubagentSessionEntry,
    resolveSessionStorePathCore,
  });
}

export async function readSubagentRunFinalAnswer(
  child: SubagentRunRecord,
): Promise<string | undefined> {
  return (await readSubagentRunFinalAnswerEvidence(child))?.text;
}

export async function readSubagentRunFinalAnswerEvidence(child: SubagentRunRecord) {
  return await readSubagentRunFinalAnswerUsing(child, {
    findTranscriptEvent,
    findSessionTranscriptArchiveEventReadOnly,
    getRuntimeConfig,
    readSubagentSessionEntry,
    resolveSessionStorePathCore,
  });
}

export async function readChildCompletionFindings(
  children: SubagentRunRecord[],
  readSubagentRun?: AnnounceRunReader,
): Promise<PreparedAnnounceResult> {
  const readCurrent =
    readSubagentRun ?? (await prepareAnnounceRunReader(children.map((child) => child.runId)));
  const results = await Promise.all(
    children.map(async (observed) => {
      const prepared = await readSubagentRunAnnounceResult(observed, readCurrent);
      const child = readCurrent(observed.runId);
      if (!child) {
        throw new SubagentAnnouncePreparationConflictError(
          "A child result changed while preparing the completion batch.",
        );
      }
      return { child, ...prepared };
    }),
  );
  const isCurrent = () => results.every((result) => result.isCurrent());
  if (!isCurrent()) {
    throw new SubagentAnnouncePreparationConflictError(
      "A child result changed while preparing the completion batch.",
    );
  }
  const findings = prepareChildCompletionFindings(
    results.map(({ child, text, turnTainted }) =>
      Object.assign({}, child, {
        announceResult: text,
        leftoverCommands: describeReadyEndedSubagentCommands(child),
        turnTainted,
      }),
    ),
  );
  return { text: findings?.text, turnTainted: findings?.turnTainted, isCurrent };
}

export function dedupeLatestChildCompletionRows<
  T extends ChildCompletionRow & { runId: string; taskRunId?: string; generation?: number },
>(children: T[]): T[] {
  const latestByChildOwner = new Map<string, (typeof children)[number]>();
  for (const child of children) {
    const key = JSON.stringify([
      resolveSubagentChildAgentId(child),
      child.childSessionKey,
      child.taskRunId,
    ]);
    recordLatestSubagentRun(latestByChildOwner, key, child);
  }
  return [...latestByChildOwner.values()];
}

export function filterCurrentDirectChildCompletionRows(
  children: readonly SubagentRunRecord[],
  params: {
    requesterSessionKey: string;
    requesterAgentId?: string;
    getLatestSubagentRunByChildSessionKey: LatestSubagentRunReadIndex<SubagentRunReadRecord>["getLatestSubagentRun"];
  },
): SubagentRunRecord[] {
  return children.filter((child) => {
    if (child.killReconciliation?.supersededAt !== undefined) {
      return false;
    }
    const latest = params.getLatestSubagentRunByChildSessionKey(
      child.childSessionKey,
      child.childAgentId,
      child.taskRunId ? child : undefined,
    );
    if (!latest) {
      return true;
    }
    return (
      latest.runId === child.runId &&
      latest.requesterSessionKey === params.requesterSessionKey &&
      (!params.requesterAgentId || latest.requesterAgentId === params.requesterAgentId)
    );
  });
}

export function selectCurrentRequesterCompletionRows(params: {
  rows: readonly SubagentRunRecord[];
  requesterSessionKey: string;
  requesterAgentId?: string;
  frozenBatch: boolean;
  latestForSession: Parameters<typeof isRequesterCompletionCohortCurrent>[1];
}): SubagentRunRecord[] {
  if (params.frozenBatch) {
    return params.rows.filter((entry) =>
      isRequesterCompletionCohortCurrent(entry, params.latestForSession),
    );
  }
  return dedupeLatestChildCompletionRows(
    filterCurrentDirectChildCompletionRows(params.rows, {
      requesterSessionKey: params.requesterSessionKey,
      requesterAgentId: params.requesterAgentId,
      getLatestSubagentRunByChildSessionKey: (childSessionKey, childAgentId, task) =>
        params.latestForSession(
          childSessionKey,
          task ? (candidate) => isSameSubagentTask(candidate, task) : undefined,
          childAgentId,
        ),
    }),
  );
}

function formatTokenCount(value?: number) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "0";
  }
  return formatCompactTokenCount(value);
}

export async function buildCompactAnnounceStatsLine(params: {
  sessionKey: string;
  childAgentId?: string;
  startedAt?: number;
  endedAt?: number;
  disposition?: AgentRunDisposition;
}) {
  const stillRunning = params.disposition === "still-running";
  const cfg = getRuntimeConfig();
  const agentId = resolveSubagentChildAgentId({
    childSessionKey: params.sessionKey,
    childAgentId: params.childAgentId,
  });
  const storePath = agentId
    ? resolveSessionStorePathCore(cfg.session?.store, { agentId })
    : undefined;
  const entry = storePath
    ? await readSubagentSessionEntry(storePath, params.sessionKey, agentId)
    : undefined;

  const input = entry?.inputTokens;
  const output = entry?.outputTokens;
  const hasDirectionalUsage = typeof input === "number" || typeof output === "number";
  const ioTotal = (input ?? 0) + (output ?? 0);
  const contextTokens = resolveFreshSessionTotalTokens(entry);
  const runtimeMs =
    typeof params.startedAt === "number" && typeof params.endedAt === "number"
      ? Math.max(0, params.endedAt - params.startedAt)
      : undefined;

  // A live child has not flushed its usage counters, so a zeroed token total
  // reads as "the run did nothing" when it means "nothing is final yet". Label
  // both numbers by what they actually measure instead of publishing 0. For a
  // terminal run, fall back to context totals (or say so) rather than implying
  // directional counts we never received.
  const parts = stillRunning
    ? [
        `waited ${formatDurationCompact(runtimeMs) ?? "n/a"}`,
        hasDirectionalUsage && ioTotal > 0
          ? `tokens so far ${formatTokenCount(ioTotal)} (in ${formatTokenCount(input)} / out ${formatTokenCount(output)})`
          : "child tokens not yet reported",
      ]
    : [
        `runtime ${formatDurationCompact(runtimeMs) ?? "n/a"}`,
        hasDirectionalUsage
          ? `tokens ${formatTokenCount(ioTotal)} (in ${formatTokenCount(input)} / out ${formatTokenCount(output)})`
          : contextTokens === undefined
            ? "tokens unknown"
            : `tokens ${formatTokenCount(contextTokens)} context`,
      ];
  if (hasDirectionalUsage && typeof contextTokens === "number" && contextTokens > ioTotal) {
    parts.push(`context ${formatTokenCount(contextTokens)}`);
  }
  return `Stats: ${parts.join(" • ")}`;
}
