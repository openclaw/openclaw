import type { AgentWaitParams } from "../../../packages/gateway-protocol/src/index.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agents/agent-run-terminal-outcome.js";
import { waitForExecYieldWake } from "../../agents/bash-process-registry.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  onResumedAgentRunReply,
  readResumedAgentRunReply,
} from "../../infra/resumed-agent-run-replies.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  isEnqueuedRpcSource,
} from "../../sessions/session-controller.rpc-sources.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { setSafeTimeout } from "../../utils/timer-delay.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { pendingChatSendDedupeKey } from "../server-shared.js";
import { resolveAgentWaitSource } from "./agent-dedupe.js";
import {
  captureAgentJobSession,
  getAgentJobSession,
  isResumingAgentRun,
  onAgentRunResume,
  projectAgentJobObservation,
  readAgentRunResume,
  waitForAgentJob,
} from "./agent-job.js";
import type { AgentJobObservation, AgentJobSession } from "./types.js";

type AgentWaitContext = Pick<GatewayRequestContext, "dedupe"> &
  Partial<Pick<GatewayRequestContext, "resolveGatewayContext" | "getRuntimeConfig">>;

export function defaultAgentWaitTimeoutMs(config: OpenClawConfig | undefined) {
  return config?.gateway?.agentWaitTimeoutMs ?? 30_000;
}

const RESUMED_WAIT_SESSION_TTL_MS = 10 * 60_000;
const resumedWaitSessions = new Map<string, { session: Readonly<AgentJobSession>; at: number }>();

function keepEndedYieldSession(runId: string) {
  const at = Date.now();
  const kept = getAgentJobSession(runId) ?? resumedWaitSessions.get(runId)?.session;
  for (const [key, entry] of resumedWaitSessions) {
    if (at - entry.at > RESUMED_WAIT_SESSION_TTL_MS) {
      resumedWaitSessions.delete(key);
    }
  }
  if (kept) {
    resumedWaitSessions.set(runId, { session: kept, at });
  }
  return kept;
}

type ReadRestoredCompletion = (
  runId: string,
  lifecycleGeneration: string,
) => Promise<AgentJobObservation | undefined> | undefined;

export function prepareExactAgentTurnWait(context: AgentWaitContext, params: AgentWaitParams) {
  return params.resumed
    ? prepareResumedAgentTurnWait(context, params)
    : prepareAgentWaitForTurn(context, params, { exactTurnSource: true });
}

function resolveWaitTimeoutMs(context: AgentWaitContext, params: AgentWaitParams) {
  return params.timeoutMs ?? defaultAgentWaitTimeoutMs(context.getRuntimeConfig?.());
}

function prepareResumedAgentTurnWait(context: AgentWaitContext, params: AgentWaitParams) {
  const timeoutMs = resolveWaitTimeoutMs(context, params);
  const yielded = prepareAgentWaitForTurn(
    context,
    { ...params, timeoutMs },
    { exactTurnSource: true },
  );
  const wait = async (readRestoredCompletion?: ReadRestoredCompletion) => {
    const startedAt = Date.now();
    const remainingMs = () => Math.max(0, timeoutMs - (Date.now() - startedAt));
    let runId = params.runId;
    const ended = keepEndedYieldSession(params.runId);
    let session = yielded.session ?? ended;
    let checkedAfterEnd = false;
    let finished = false;
    try {
      for (;;) {
        const known = readAgentRunResume(runId);
        const resumed = known
          ? { runId: known }
          : await waitForResume(runId, session?.sessionKey, remainingMs());
        if (resumed === "timeout") {
          return { session, result: { runId, status: "timeout" as const } };
        }
        if (!resumed && ended && !getAgentJobSession(runId)) {
          finished = true;
          return { session, result: { runId, status: "ok" as const, yielded: true } };
        }
        const followedRunId = resumed?.runId ?? runId;
        const observation = await prepareAgentWaitForTurn(
          context,
          { runId: followedRunId, timeoutMs: remainingMs() },
          { exactTurnSource: true },
        ).wait(readRestoredCompletion);
        const { result } = observation;
        if (result.status === "ok" && !("yielded" in result && result.yielded === true)) {
          finished = true;
          return isResumingAgentRun(followedRunId)
            ? await withResumedReply(observation, followedRunId, remainingMs())
            : observation;
        }
        if (result.status !== "ok" || (!resumed && checkedAfterEnd) || remainingMs() <= 0) {
          finished = result.status !== "timeout";
          return observation;
        }
        checkedAfterEnd = true;
        runId = resumed?.runId ?? runId;
        session = observation.session ?? session;
      }
    } finally {
      if (finished) {
        resumedWaitSessions.delete(params.runId);
      } else {
        keepEndedYieldSession(params.runId);
      }
    }
  };
  return { session: yielded.session, wait };
}

async function withResumedReply<T extends { result: object }>(
  observation: T,
  runId: string,
  timeoutMs: number,
) {
  const payloads = await waitForResumedReply(runId, timeoutMs);
  return payloads ? { ...observation, result: { ...observation.result, payloads } } : observation;
}

async function waitForResumedReply(runId: string, timeoutMs: number) {
  const reply = Promise.withResolvers<unknown[] | undefined>();
  const stop = onResumedAgentRunReply(runId, () => reply.resolve(readResumedAgentRunReply(runId)));
  const timer = setSafeTimeout(
    () => reply.resolve(undefined),
    Math.min(
      timeoutMs,
      resolveTimeoutMs("agents.terminal-retry-grace", AGENT_RUN_TERMINAL_RETRY_GRACE_MS),
    ),
  );
  timer.unref?.();
  const closed = getAsyncWorkSignal();
  const onClose = () => reply.resolve(undefined);
  closed?.addEventListener("abort", onClose, { once: true });
  if (closed?.aborted) {
    onClose();
  }
  try {
    return readResumedAgentRunReply(runId) ?? (await reply.promise);
  } finally {
    stop();
    clearTimeout(timer);
    closed?.removeEventListener("abort", onClose);
  }
}

async function waitForResume(runId: string, sessionKey: string | undefined, timeoutMs: number) {
  const stopCommandWait = new AbortController();
  const commands = sessionKey
    ? waitForExecYieldWake(runId, sessionKey, stopCommandWait.signal)
    : undefined;
  if (!commands) {
    return undefined;
  }
  const resume = Promise.withResolvers<{ runId: string } | "timeout" | undefined>();
  const resolveResumed = () => {
    const resumed = readAgentRunResume(runId);
    return resumed ? { runId: resumed } : undefined;
  };
  const stopResumeWait = onAgentRunResume(runId, () => {
    const resumed = resolveResumed();
    if (resumed) {
      resume.resolve(resumed);
    }
  });
  const timer = setSafeTimeout(() => resume.resolve("timeout"), timeoutMs);
  timer.unref?.();
  void commands.then(() => resume.resolve(resolveResumed()));
  const closed = getAsyncWorkSignal();
  const onClose = () => resume.resolve("timeout");
  closed?.addEventListener("abort", onClose, { once: true });
  if (closed?.aborted) {
    onClose();
  }
  try {
    return await resume.promise;
  } finally {
    stopResumeWait();
    clearTimeout(timer);
    closed?.removeEventListener("abort", onClose);
    stopCommandWait.abort();
  }
}

export function prepareAgentWaitForTurn(
  context: AgentWaitContext,
  params: AgentWaitParams,
  options: { exactTurnSource?: boolean } = {},
) {
  const runId = options.exactTurnSource ? params.runId : params.runId.trim();
  const timeoutMs = resolveWaitTimeoutMs(context, params);
  const source = resolveAgentWaitSource(context, runId);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const queuedResult = () => {
    const queued = getRpcSourceForGateway(runId, context.resolveGatewayContext);
    return queued && isEnqueuedRpcSource(queued)
      ? {
          session: captureAgentJobSession({
            ...getRpcSourceIdentity(queued),
            lifecycleGeneration,
          }),
          result: {
            runId,
            status: "pending" as const,
            timeoutPhase: "queue" as const,
            providerStarted: false,
          },
        }
      : undefined;
  };
  const queuedBeforeWait = queuedResult();
  const runContext = getAgentRunContext(runId);
  const initialSession =
    queuedBeforeWait?.session ??
    getAgentJobSession(runId, source === "chat" ? "chat" : undefined) ??
    captureAgentJobSession(runContext);
  const wait = async (
    readRestoredCompletion?: (
      runId: string,
      lifecycleGeneration: string,
    ) => Promise<AgentJobObservation | undefined> | undefined,
  ) => {
    if (queuedBeforeWait) {
      return queuedBeforeWait;
    }
    let queuedDuringWait: ReturnType<typeof queuedResult>;
    const snapshot = await waitForAgentJob({
      runId,
      timeoutMs,
      source,
      canRestoreCompletion: () =>
        readRestoredCompletion !== undefined &&
        !source &&
        !runContext &&
        !getAgentRunContext(runId) &&
        !resolveAgentWaitSource(context, runId) &&
        !context.dedupe.has(pendingChatSendDedupeKey(runId)) &&
        !context.dedupe.has(`chat:${runId}`) &&
        !context.dedupe.has(`agent:${runId}`),
      readRestoredCompletion: () => readRestoredCompletion?.(runId, lifecycleGeneration),
      stopWaiting: () => {
        queuedDuringWait = queuedResult();
        return queuedDuringWait !== undefined;
      },
    });
    const queuedAfterWait = queuedDuringWait ?? queuedResult();
    if (queuedAfterWait) {
      return queuedAfterWait;
    }
    if (!snapshot) {
      return {
        result: { runId, status: "timeout" as const },
        session: captureAgentJobSession(runContext) ?? initialSession,
      };
    }
    const { session, ...result } = projectAgentJobObservation(snapshot);
    return { session, result: { runId, ...result } };
  };
  return { session: initialSession, wait };
}
