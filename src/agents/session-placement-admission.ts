import { AsyncLocalStorage } from "node:async_hooks";
import { getRuntimeConfig } from "../config/config.js";
import { assertRequiredWorkerLocalExecution } from "../config/required-worker-profile.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAbortError } from "../infra/abort-signal.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  captureAgentRunLifecycleGeneration,
} from "../infra/agent-events.js";
import { registerAgentRunCapacityWait } from "../infra/agent-run-capacity-wait.js";
import { retainQueuedAgentRunContext } from "../infra/agent-run-registry.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { registerReplyOperationSuccessorBarrier } from "../sessions/session-controller.js";
import {
  assertSessionControllerOperation,
  isCurrentSessionControllerOperation,
} from "../sessions/session-controller.state.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveAdmittedRunActiveAssertion } from "./admitted-run-context.js";
import { resolveSessionAgentIds } from "./agent-scope.js";
import { resolveGlobalLane } from "./embedded-agent-runner/lanes.js";
import { withReleasableExecutionCapacity } from "./embedded-agent-runner/run/execution-capacity.js";
import type { RunEmbeddedAgentInternalParams } from "./embedded-agent-runner/run/internal-params.js";
import { resolveEmbeddedRunSessionLanePolicy } from "./embedded-agent-runner/run/lane-runtime.js";
import type { RunEmbeddedAgentParams } from "./embedded-agent-runner/run/params.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { settleRequesterRun } from "./requester-run-settlement.js";
import { createSessionPlacementSettlementClosedAbortError } from "./run-termination.js";
import type { SandboxContext } from "./sandbox/types.js";
import { beginForegroundSessionMaintenance } from "./session-maintenance/coordinator.js";
import type {
  LocalTurnPlacementClaim,
  RequiredSessionPlacementAdmission,
} from "./session-placement-admission.types.js";
import {
  resolveSessionPlacementForcedTerminalSettlement,
  resolveSessionPlacementTurnSettlementAssertion,
  withoutSessionPlacementForcedTerminalSettlement,
} from "./session-placement-forced-terminal-settlement.js";
import { withSessionPlacementTurnInput } from "./session-placement-turn-input.js";
import {
  getGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";

export type SessionPlacementTurnParams = RunEmbeddedAgentInternalParams & { sessionFile: string };

export type SessionPlacementSandboxParams = {
  agentId: string;
  config?: OpenClawConfig;
  sessionId: string;
  sessionKey?: string;
  workspaceDir: string;
  nativeTools?: true;
};

export type PreparedSessionPlacementSandbox = Disposable & {
  sandbox: SandboxContext | null;
  assertCurrent: () => void;
};

export type SessionPlacementAdmissionProvider = {
  withRequiredSession?: RequiredSessionPlacementAdmission;
  resolveRuntimeOverride?: (
    identity: Omit<LocalTurnPlacementClaim, "runId">,
  ) => Promise<string | undefined>;
  assertCompactionSuccessorAllowed: (params: {
    currentTarget: SessionTranscriptRuntimeTarget;
    successorSessionId: string;
  }) => void;
  recoverTerminalTurn?: (
    session: { sessionId: string; sessionKey?: string; operation?: ReplyOperation },
    assertCurrent?: () => void,
  ) => Promise<string | undefined>;
  executeLocalTurn: <T>(
    claim: LocalTurnPlacementClaim,
    runLocal: () => Promise<T>,
    assertCurrent?: () => void,
  ) => Promise<T>;
  executeTurn: (
    claim: LocalTurnPlacementClaim,
    params: SessionPlacementTurnParams,
    runLocal: () => Promise<EmbeddedAgentRunResult>,
    onAdmitted?: () => void,
    assertCurrent?: () => void,
  ) => Promise<EmbeddedAgentRunResult>;
};

type PlacementSandboxAdmissionProvider = SessionPlacementAdmissionProvider & {
  prepareSandbox?: (
    params: SessionPlacementSandboxParams,
  ) => Promise<PreparedSessionPlacementSandbox>;
};

type SessionPlacementAdmissionState = {
  provider?: PlacementSandboxAdmissionProvider;
};

const state = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionPlacementAdmissionState"),
  (): SessionPlacementAdmissionState => ({}),
);
export function installSessionPlacementAdmissionProvider(
  provider: SessionPlacementAdmissionProvider,
): () => void {
  state.provider = provider as PlacementSandboxAdmissionProvider;
  return () => {
    if (state.provider === provider) {
      state.provider = undefined;
    }
  };
}
export async function resolveSessionPlacementRuntimeOverride(
  identity: Omit<LocalTurnPlacementClaim, "runId">,
): Promise<string | undefined> {
  return state.provider?.resolveRuntimeOverride?.(identity);
}

const requiredPlacementScope = resolveGlobalSingleton(
  Symbol.for("openclaw.requiredSessionPlacementScope"),
  () =>
    new AsyncLocalStorage<{
      identity: Omit<LocalTurnPlacementClaim, "runId">;
      provider: SessionPlacementAdmissionProvider;
      assertPlacementCurrent: SessionSourceAssertion;
    }>(),
);

export function withoutRequiredSessionPlacement<T>(task: () => T): T {
  return requiredPlacementScope.exit(task);
}

function requiredPlacementScopeFor(sessionId: string) {
  const admitted = requiredPlacementScope.getStore();
  return admitted?.identity.sessionId === sessionId ? admitted : undefined;
}

function admittedRequiredPlacementAssertion(sessionId: string): SessionSourceAssertion | undefined {
  const admitted = requiredPlacementScopeFor(sessionId);
  return admitted && admitted.provider === state.provider
    ? admitted.assertPlacementCurrent
    : undefined;
}

export function assertRequiredPlacementSandbox(sessionId: string, placed: boolean): void {
  const assertRequiredPlacementCurrent = placed
    ? undefined
    : admittedRequiredPlacementAssertion(sessionId);
  if (assertRequiredPlacementCurrent) {
    assertRequiredPlacementCurrent();
    assertRequiredWorkerLocalExecution(getRuntimeConfig(), "Gateway");
  }
}

export async function withRequiredSessionPlacement<T>(
  identity: Omit<LocalTurnPlacementClaim, "runId">,
  options: {
    config?: OpenClawConfig;
    assertCurrent?: SessionSourceAssertion;
    signal?: AbortSignal;
  },
  task: () => Promise<T>,
): Promise<T> {
  const inherited = requiredPlacementScopeFor(identity.sessionId);
  if (
    inherited &&
    inherited.identity.agentId === identity.agentId &&
    inherited.identity.sessionKey === identity.sessionKey
  ) {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    if (state.provider !== inherited.provider) {
      throw createAbortError("session placement owner changed during required worker preparation");
    }
    inherited.assertPlacementCurrent();
    return await task();
  }
  const required =
    getRuntimeConfig().cloudWorkers?.requiredProfile ??
    options.config?.cloudWorkers?.requiredProfile;
  if (!required) {
    return await task();
  }
  const provider = state.provider;
  if (!identity.sessionKey?.trim() || !provider?.withRequiredSession) {
    throw new Error(
      "Required worker execution needs a real session and an available Gateway placement owner; sessionless model helpers are unsupported.",
    );
  }
  const assertCurrent = composeSessionSourceAssertion([options.assertCurrent], (assertSource) => {
    options.signal?.throwIfAborted();
    assertSource();
    if (state.provider !== provider) {
      throw createAbortError("session placement owner changed during required worker preparation");
    }
  });
  assertCurrent();
  return await provider.withRequiredSession(
    identity,
    async (assertPlacementCurrent) => {
      assertCurrent();
      assertPlacementCurrent();
      return await requiredPlacementScope.run(
        { identity: { ...identity }, provider, assertPlacementCurrent },
        task,
      );
    },
    assertCurrent,
    options.signal,
  );
}

export function captureSessionPlacementCompactionSuccessorAssertion(): SessionPlacementAdmissionProvider["assertCompactionSuccessorAllowed"] {
  const provider = state.provider;
  return (params) => {
    if (state.provider !== provider) {
      throw new Error("session placement owner changed during compaction successor acceptance");
    }
    provider?.assertCompactionSuccessorAllowed(params);
  };
}

function withPlacementTurnCallerScope<T>(
  params: Pick<RunEmbeddedAgentParams, "admittedRunContext" | "preparedRunAdmission">,
  task: () => T,
): T {
  const instance =
    params.admittedRunContext?.operationalRunInstance ??
    params.preparedRunAdmission?.operationalRunInstance;
  return instance && getGatewayToolCallerIdentity()?.operationalRunInstance === instance
    ? task()
    : withoutGatewayToolCallerIdentity(() => runWithoutOwnedSessionTranscriptWrites(task));
}

export async function withSessionPlacementTurnAdmission(
  claim: LocalTurnPlacementClaim,
  params: SessionPlacementTurnParams,
  task: (signal: AbortSignal) => Promise<EmbeddedAgentRunResult>,
  onAdmitted?: () => void,
): Promise<EmbeddedAgentRunResult> {
  const config = params.config ?? getRuntimeConfig();
  const { sessionAgentId } = resolveSessionAgentIds({
    config,
    sessionKey: claim.sessionKey,
    agentId: claim.agentId,
  });
  return await withSessionTurn(
    {
      ...claim,
      agentId: sessionAgentId,
      sessionTarget: params.sessionTarget,
      storePath:
        params.sessionTarget?.storePath ??
        resolveSessionStorePathCore(config.session?.store, { agentId: sessionAgentId }),
      replyOperation: params.replyOperation,
      abortSignal: params.abortSignal,
      detached: params.sessionPersistence === "detached",
    },
    async (operation, signal) => {
      const admitted = { ...params, replyOperation: operation, abortSignal: signal };
      return await executeAdmittedSessionPlacementTurn(
        claim,
        admitted,
        () => withSessionPlacementTurnInput(params, admitted, () => task(signal)),
        onAdmitted,
      );
    },
  );
}

async function executeAdmittedSessionPlacementTurn(
  claim: LocalTurnPlacementClaim,
  params: SessionPlacementTurnParams,
  task: () => Promise<EmbeddedAgentRunResult>,
  onAdmitted?: () => void,
): Promise<EmbeddedAgentRunResult> {
  let admitted = false;
  const admitTurn = () => {
    if (admitted) {
      return;
    }
    admitted = true;
    onAdmitted?.();
  };
  const runAdmittedLocalTurn = async () => {
    const assertRequiredPlacementCurrent = admittedRequiredPlacementAssertion(claim.sessionId);
    if (assertRequiredPlacementCurrent) {
      assertRequiredPlacementCurrent();
    } else {
      assertRequiredWorkerLocalExecution(getRuntimeConfig(), "Gateway");
      assertRequiredWorkerLocalExecution(params.config ?? {}, "Gateway");
    }
    const settle = resolveSessionPlacementForcedTerminalSettlement();
    const assertPlacementCurrent = resolveSessionPlacementTurnSettlementAssertion();
    if (params.replyOperation && settle) {
      registerReplyOperationSuccessorBarrier({
        operation: params.replyOperation,
        sessionId: claim.sessionId,
        sessionKeys: [params.replyOperation.key],
        start: settle,
      });
    }
    assertPlacementCurrent?.();
    admitTurn();
    params.abortSignal?.throwIfAborted();
    if (params.replyOperation) {
      assertSessionControllerOperation(params.replyOperation);
    }
    assertPlacementCurrent?.();
    const result = await task();
    assertPlacementCurrent?.();
    return result;
  };
  const provider = state.provider;
  const lifecycleGeneration =
    params.lifecycleGeneration ?? captureAgentRunLifecycleGeneration(claim.runId);
  const assertAdmittedRunCurrent = params.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)
    : undefined;
  const assertCurrent = composeSessionSourceAssertion(
    [params.preparedRunAdmission?.assertSourceCurrent, assertAdmittedRunCurrent],
    (assertSources) => {
      params.abortSignal?.throwIfAborted();
      assertSources();
      if (params.admittedRunContext && !assertAdmittedRunCurrent) {
        throw createAbortError("This agent run is no longer active. Start a new turn to retry.");
      }
      assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
      if (state.provider !== provider) {
        throw createAbortError("session placement owner changed during turn admission");
      }
    },
  );
  const result = await withPlacementTurnCallerScope(params, () =>
    withoutSessionPlacementForcedTerminalSettlement(() =>
      provider
        ? provider.executeTurn(claim, params, runAdmittedLocalTurn, admitTurn, assertCurrent)
        : runAdmittedLocalTurn(),
    ),
  );
  if (result.meta.executionTrace?.runner === "cli" && params.isFinalFallbackAttempt === undefined) {
    await settleRequesterRun({ ...params, ...claim }, result, assertCurrent);
  }
  return result;
}

export async function withLocalSessionPlacementTurnSettlement(
  claim: LocalTurnPlacementClaim,
  task: (assertSettlementCurrent: SessionSourceAssertion) => Promise<EmbeddedAgentRunResult>,
  options: Pick<
    RunEmbeddedAgentParams,
    | "abortSignal"
    | "lifecycleGeneration"
    | "trigger"
    | "lane"
    | "inputProvenance"
    | "admittedRunContext"
    | "preparedRunAdmission"
    | "isFinalFallbackAttempt"
    | "replyOperation"
    | "sessionTarget"
  > = {},
): Promise<EmbeddedAgentRunResult> {
  const assertLocalAllowed = () => {
    assertRequiredWorkerLocalExecution(getRuntimeConfig(), "Local CLI");
  };
  assertLocalAllowed();
  const provider = state.provider;
  const lifecycleGeneration =
    options.lifecycleGeneration ?? captureAgentRunLifecycleGeneration(claim.runId);
  const assertAdmittedRunCurrent = options.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(options.admittedRunContext, options.abortSignal)
    : undefined;
  const assertOwnerCurrent = () => {
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
    if (state.provider !== provider) {
      throw createAbortError("session placement owner changed during turn admission");
    }
  };
  const assertCurrent = () => {
    if (options.abortSignal?.aborted) {
      throw options.abortSignal.reason instanceof Error
        ? options.abortSignal.reason
        : createAbortError("Operation aborted", { cause: options.abortSignal.reason });
    }
    assertOwnerCurrent();
  };
  assertCurrent();
  let releaseForeground: (() => void) | undefined;
  const releaseQueuedContext = retainQueuedAgentRunContext(claim.runId, lifecycleGeneration);
  try {
    return await withSessionTurn(
      {
        ...claim,
        abortSignal: options.abortSignal,
        replyOperation: options.replyOperation,
        sessionTarget: options.sessionTarget,
      },
      async (operation, signal) => {
        const assertAdmissionCurrent = () => {
          signal.throwIfAborted();
          assertCurrent();
        };
        assertAdmissionCurrent();
        operation?.markWaitingForDeferredMaintenance();
        try {
          releaseForeground =
            resolveEmbeddedRunSessionLanePolicy(options.trigger, options.inputProvenance)
              .priority === "foreground"
              ? await beginForegroundSessionMaintenance(claim.sessionKey ?? claim.sessionId)
              : undefined;
        } finally {
          operation?.markDeferredMaintenanceWaitEnded();
        }
        const runLocal = async () => {
          assertLocalAllowed();
          assertAdmissionCurrent();
          const assertClaimCurrent = resolveSessionPlacementTurnSettlementAssertion();
          let open = true;
          const assertSettlementCurrent = composeSessionSourceAssertion(
            [assertClaimCurrent],
            (assertSource) => {
              if (!open || (operation && !isCurrentSessionControllerOperation(operation))) {
                throw createSessionPlacementSettlementClosedAbortError();
              }
              assertOwnerCurrent();
              assertSource();
            },
          );
          const cleanup = resolveSessionPlacementForcedTerminalSettlement();
          const releaseCleanup = cleanup && operation?.registerExecutionCleanup(cleanup);
          try {
            assertSettlementCurrent();
            releaseQueuedContext?.("admitted");
            return await task(assertSettlementCurrent);
          } finally {
            releaseCleanup?.();
            open = false;
          }
        };
        const execute = () =>
          withPlacementTurnCallerScope(options, () =>
            withoutSessionPlacementForcedTerminalSettlement(() =>
              provider
                ? provider.executeLocalTurn(claim, runLocal, assertAdmissionCurrent)
                : runLocal(),
            ),
          );
        const taskAdmission = getRuntimeConfig().agents?.defaults?.subagents?.maxConcurrentPerTask
          ? await import("./subagents/registry/subagent-task-capacity.js")
          : undefined;
        const taskExecution = taskAdmission?.resolveSubagentTaskExecution(
          (options.preparedRunAdmission ?? options.admittedRunContext)?.operationalRunInstance,
          claim.sessionKey,
          claim.sessionId,
        );
        let releaseWait: (() => void) | undefined;
        const endWait = () => {
          if (releaseWait) {
            releaseWait();
            releaseWait = undefined;
            operation?.markGlobalLaneWaitEnded();
          }
        };
        const result = taskExecution
          ? await withReleasableExecutionCapacity(
              (ticket, admission) =>
                enqueueCommandInLane(
                  options.lane?.trim() === CommandLane.Subagent
                    ? taskExecution.lane
                    : resolveGlobalLane(options.lane),
                  () => {
                    endWait();
                    assertAdmissionCurrent();
                    return ticket();
                  },
                  {
                    subagentTask: taskExecution.capacity,
                    subagentTaskOwner: taskExecution.owner,
                    abortSignal: admission?.abortSignal
                      ? AbortSignal.any([signal, admission.abortSignal])
                      : signal,
                    priority: resolveEmbeddedRunSessionLanePolicy(
                      options.trigger,
                      options.inputProvenance,
                    ).priority,
                    onQueued: (wait) => {
                      operation?.markWaitingForGlobalLane();
                      const releaseTask = taskAdmission?.trackSubagentLaneWait(
                        operation,
                        wait,
                        taskExecution.capacity,
                      );
                      const releaseRun = registerAgentRunCapacityWait(
                        claim.runId,
                        lifecycleGeneration,
                      );
                      releaseWait = () => {
                        releaseTask?.();
                        releaseRun?.();
                      };
                    },
                  },
                ),
              execute,
              taskExecution.owner,
            ).finally(endWait)
          : await execute();
        if (options.isFinalFallbackAttempt === undefined) {
          await settleRequesterRun({ ...options, ...claim }, result, () => {
            assertCurrent();
            options.preparedRunAdmission?.assertSourceCurrent();
            if (options.admittedRunContext && !assertAdmittedRunCurrent) {
              throw createAbortError(
                "This agent run is no longer active. Start a new turn to retry.",
              );
            }
            assertAdmittedRunCurrent?.();
            if (operation) {
              assertSessionControllerOperation(operation);
            }
          });
        }
        return result;
      },
    );
  } finally {
    releaseForeground?.();
    releaseQueuedContext?.("abandoned");
  }
}

export async function prepareSessionPlacementSandbox(
  params: SessionPlacementSandboxParams,
): Promise<PreparedSessionPlacementSandbox> {
  const provider = state.provider;
  const prepared = await provider?.prepareSandbox?.(params);
  let released = false;
  const assertCurrent = () => {
    if (released || state.provider !== provider) {
      throw createAbortError("session placement owner changed during sandbox use");
    }
    prepared?.assertCurrent();
  };
  try {
    assertCurrent();
    return {
      sandbox: prepared?.sandbox ?? null,
      assertCurrent,
      [Symbol.dispose]() {
        released = true;
        prepared?.[Symbol.dispose]();
      },
    };
  } catch (error) {
    prepared?.[Symbol.dispose]();
    throw error;
  }
}

export async function recoverTerminalSessionPlacementTurn(
  session: { sessionId: string; sessionKey?: string; operation?: ReplyOperation },
  assertCurrent?: () => void,
): Promise<string | undefined> {
  const provider = state.provider;
  return await provider?.recoverTerminalTurn?.(session, () => {
    assertCurrent?.();
    if (state.provider !== provider) {
      throw new Error("session placement owner changed during terminal recovery");
    }
  });
}
