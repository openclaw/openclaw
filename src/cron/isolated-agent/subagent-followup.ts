import { readLatestAssistantReply, waitForAgentRunsToDrain } from "../../agents/run-wait.js";
import { readSubagentRunFinalAnswer } from "../../agents/subagents/announce/subagent-announce-output.js";
import { readJoinedSubagentReplyText } from "../../agents/subagents/completion/subagent-completion-result.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { isRetainedUnendedSubagentRun } from "../../agents/subagents/registry/subagent-run-liveness.js";
import { bindAgentToolGatewayRequest } from "../../agents/tools/in-process-gateway.js";
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { hasUnsettledCronDescendants } from "./delivery-subagent-registry.runtime.js";
import { listDescendantRunsForRequester } from "./run-subagent-registry.runtime.js";

function publicBranches(parentFirst: SubagentRunRecord[]) {
  const privateSessions = new Set<string>();
  return parentFirst.filter((run) => {
    if (run.completionTarget === "parent" || privateSessions.has(run.requesterSessionKey)) {
      privateSessions.add(run.childSessionKey.trim());
      return false;
    }
    return true;
  });
}

export async function readDescendantSubagentFallbackReply(params: {
  sessionKey: string;
  runStartedAt: number;
}): Promise<string | undefined> {
  const runs = await listDescendantRunsForRequester(params.sessionKey);
  const descendants = publicBranches(runs).filter(
    (entry) =>
      typeof entry.execution.endedAt === "number" &&
      entry.execution.endedAt >= params.runStartedAt &&
      entry.childSessionKey.trim().length > 0,
  );
  if (descendants.length === 0) {
    return undefined;
  }

  const replies: string[] = [];
  const newestFirst = descendants
    .toSorted((a, b) => (a.execution.endedAt ?? 0) - (b.execution.endedAt ?? 0))
    .toReversed();
  for (const entry of newestFirst) {
    if (replies.length === 4) {
      break;
    }
    const terminalReply = entry.completion?.terminalReply;
    const joinedReply =
      readJoinedSubagentReplyText(entry.completion) ??
      (!terminalReply &&
      entry.expectsCompletionMessage === true &&
      entry.execution.outcome?.status === "ok"
        ? entry.completion?.resultText?.trim()
        : undefined);
    if (joinedReply && !isSilentReplyText(joinedReply)) {
      replies.unshift(joinedReply);
      continue;
    }
    if (terminalReply?.disposition !== "visible" || !terminalReply.text) {
      continue;
    }
    const answer =
      terminalReply.text.endsWith("…") && entry.execution.outcome?.status === "ok"
        ? await readSubagentRunFinalAnswer(entry).catch(() => undefined)
        : undefined;
    replies.unshift(answer?.trim() || terminalReply.text);
  }
  return replies.length ? replies.join("\n\n") : undefined;
}

export async function waitForDescendantSubagentResult(params: {
  sessionKey: string;
  runStartedAt: number;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<{ reply?: string; disposition?: "visible" | "silent" | "empty" } | undefined> {
  await waitForDescendantSubagentSummary({
    ...params,
    observedActiveDescendants: true,
    awaitParentSynthesis: false,
  });
  if (params.abortSignal?.aborted || (await hasUnsettledCronDescendants(params.sessionKey))) {
    return undefined;
  }
  const reply = await readDescendantSubagentFallbackReply(params);
  if (reply) {
    return { reply, disposition: "visible" };
  }
  const ended = (await listDescendantRunsForRequester(params.sessionKey)).filter(
    (entry) =>
      typeof entry.execution.endedAt === "number" && entry.execution.endedAt >= params.runStartedAt,
  );
  const silent =
    ended.length > 0 &&
    ended.every(
      (entry) =>
        entry.execution.outcome?.status === "ok" &&
        entry.completion?.terminalReply?.disposition === "silent",
    );
  return { disposition: silent ? "silent" : "empty" };
}

export async function waitForDescendantSubagentSummary(params: {
  sessionKey: string;
  initialReply?: string;
  timeoutMs: number;
  observedActiveDescendants?: boolean;
  awaitParentSynthesis?: boolean;
  abortSignal?: AbortSignal;
}): Promise<string | undefined> {
  const fastTestMode = isFastTestRuntimeEnv();
  const timings = {
    waitMinMs: fastTestMode ? 10 : 30_000,
    finalReplyGraceMs: fastTestMode ? 50 : 5_000,
    gracePollMs: fastTestMode ? 8 : 200,
  };
  const requestGateway = bindAgentToolGatewayRequest({ hostedOnly: true });
  const initialReply = params.initialReply;
  const deadline = performance.now() + Math.max(timings.waitMinMs, Math.floor(params.timeoutMs));

  const callGateway: typeof requestGateway = (request) =>
    requestGateway({
      ...request,
      signal: params.abortSignal,
      timeoutMs: Math.min(request.timeoutMs ?? Infinity, Math.max(1, deadline - performance.now())),
    });

  const getActiveRuns = async () => {
    if (params.abortSignal?.aborted) {
      return [];
    }
    const runs = await listDescendantRunsForRequester(params.sessionKey);
    return params.abortSignal?.aborted
      ? []
      : runs.filter((entry) => isRetainedUnendedSubagentRun(entry));
  };
  let initialActiveRuns: SubagentRunRecord[];
  let sawPendingDescendants: boolean;
  try {
    initialActiveRuns = await getActiveRuns();
    if (params.abortSignal?.aborted) {
      return undefined;
    }
    sawPendingDescendants =
      params.observedActiveDescendants === true ||
      initialActiveRuns.length > 0 ||
      (await hasUnsettledCronDescendants(params.sessionKey));
  } catch (error) {
    if (params.abortSignal?.aborted) {
      return undefined;
    }
    throw error;
  }

  if (params.abortSignal?.aborted) {
    return undefined;
  }
  if (!sawPendingDescendants) {
    return initialReply;
  }

  const watchdogWait = getCurrentSessionControllerOwner()?.watchdog.beginWait({
    kind: "runtime_owned",
    releaseStartsSemanticWindow: true,
    isCurrent: () => performance.now() < deadline && !params.abortSignal?.aborted,
  });
  try {
    const initialParentReply = await readLatestAssistantReply({
      sessionKey: params.sessionKey,
      callGateway,
    });
    let pendingRunIds = initialActiveRuns.map((entry) => entry.runId);
    while (performance.now() < deadline && !params.abortSignal?.aborted) {
      await waitForAgentRunsToDrain({
        timeoutMs: Math.max(0, deadline - performance.now()),
        callGateway,
        initialPendingRunIds: pendingRunIds,
        getPendingRunIds: async () => (await getActiveRuns()).map((entry) => entry.runId),
      });
      if (!(await hasUnsettledCronDescendants(params.sessionKey))) {
        break;
      }
      await sleepWithAbort(
        Math.min(timings.gracePollMs, Math.max(0, deadline - performance.now())),
        params.abortSignal,
      );
      pendingRunIds = (await getActiveRuns()).map((entry) => entry.runId);
    }
    if (
      params.abortSignal?.aborted ||
      (await hasUnsettledCronDescendants(params.sessionKey)) ||
      params.awaitParentSynthesis === false
    ) {
      return undefined;
    }

    const gracePeriodDeadline = Math.min(performance.now() + timings.finalReplyGraceMs, deadline);

    const resolveUsableLatestReply = async () => {
      const latest = await readLatestAssistantReply({ sessionKey: params.sessionKey, callGateway });
      if (latest?.trim() && latest !== initialParentReply) {
        return latest;
      }
      return undefined;
    };

    while (performance.now() < gracePeriodDeadline) {
      const latest = await resolveUsableLatestReply();
      if (latest) {
        return latest;
      }
      await sleepWithAbort(
        Math.min(timings.gracePollMs, gracePeriodDeadline - performance.now()),
        params.abortSignal,
      );
    }

    return await resolveUsableLatestReply();
  } catch (error) {
    if (params.abortSignal?.aborted || performance.now() >= deadline) {
      return undefined;
    }
    throw error;
  } finally {
    watchdogWait?.close();
  }
}
