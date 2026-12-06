import { parseCompactionDetails } from "../../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../../config/sessions/session-actor-storage-binding.js";
import { captureSessionEntrySourceAssertion } from "../../../config/sessions/session-entry-source-authority.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import { withSessionTranscriptHydrationCaller } from "../../../config/sessions/session-transcript-hydration-caller.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
import {
  withOwnedSessionTranscriptWrites,
  SessionTranscriptWriterClaimReboundError,
} from "../../../config/sessions/transcript-write-context.js";
import type { buildContextEngineRuntimeSettings } from "../../../context-engine/runtime-settings.js";
import {
  resolveCompactionSuccessorTranscript,
  type ContextEngine,
  type ContextEngineSessionTarget,
} from "../../../context-engine/types.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { acknowledgeReplySessionTransition } from "../../../sessions/session-controller.session-reader.js";
import {
  readRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { retireSessionMcpRuntime } from "../../agent-bundle-mcp-manager-api.js";
import { listActiveProcessSessionReferences } from "../../bash-process-references.js";
import { resolveProcessToolScopeKey } from "../../bash-process-scope.js";
import { runBestEffortCallback } from "../../embedded-agent-subscribe.callback.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { buildEmbeddedCompactionRuntimeContext } from "../compaction-runtime-context.js";
import {
  compactContextEngineWithSafetyTimeout,
  resolveCompactionTimeoutMs,
} from "../compaction-safety-timeout.js";
import {
  acceptCompactionSuccessor,
  resolveContextEngineCompactionSuccessor,
  type AcceptedCompactionSuccessor,
} from "../compaction-successor.js";
import { resolveContextEngineCapabilities } from "../context-engine-capabilities.js";
import { log } from "../logger.js";
import { declarePromptHistoryRewrite } from "../prompt-cache-observability.js";
import type { EmbeddedAgentCompactResult } from "../types.js";
import { mergeUsageIntoAccumulator, type UsageAccumulator } from "../usage-accumulator.js";
import { attachCompactionAccountingRecorder } from "./compaction-accounting-bridge.js";
import type { resolveCompactionLiveModelSelection } from "./compaction-live-model-selection.js";
import type { EmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import { buildContextEngineCompactionSessionTarget } from "./session-bootstrap.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type SessionPromptState = Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;
type CompactionResult = Awaited<ReturnType<ContextEngine["compact"]>>;

export type EmbeddedRunCompactionRecoveryInput = {
  runInput?: PreparedEmbeddedRunInput;
  runParams: RunEmbeddedAgentInternalParams;
  state: EmbeddedRunContextRecoveryState;
  contextEngine: ContextEngine;
  contextTokenBudget?: number;
  genericCompactionRecoveryAllowed: boolean;
  attempt: EmbeddedRunAttemptResult;
  runtimeAuthPlan: Parameters<typeof buildEmbeddedCompactionRuntimeContext>[0]["runtimeAuthPlan"];
  resolvedSessionKey: string;
  sessionAgentId: string;
  contextEngineAgentId?: string;
  agentDir: string;
  workspaceDir: string;
  modelSelection: ReturnType<typeof resolveCompactionLiveModelSelection>;
  harnessRuntime: string;
  thinkLevel: Parameters<typeof buildEmbeddedCompactionRuntimeContext>[0]["thinkLevel"];
  resolveContextEnginePluginId: () => string | undefined;
  buildRuntimeSettings: (settings: {
    tokenBudget?: number | null;
    degradedReason?: string | null;
  }) => ReturnType<typeof buildContextEngineRuntimeSettings>;
  getActiveSession: () => {
    id: string;
    file: string;
    target?: ContextEngineSessionTarget;
  };
  prepareCompactedTranscriptRetry: (assertActive: () => void) => Promise<void>;
  usageAccumulator: UsageAccumulator;
} & ReturnType<typeof createEmbeddedRunCompactionRuntime>;

type RecoveryCompactionRequest = {
  tokenBudget: number;
  trigger: "budget" | "overflow" | "timeout_recovery";
  diagId: string;
  attempt: number;
  maxAttempts: number;
  currentTokenCount?: number;
  /** Prepare as `/compact` does with its minimum tail, so a rejected earlier row is summarized. */
  manualPreparation?: true;
};

/** The host owns recovery progress even when the engine produces no hook notices. */
export async function compactEmbeddedRunForRecovery(
  input: EmbeddedRunCompactionRecoveryInput,
  recovery: RecoveryCompactionRequest,
) {
  const owner = input.prepareRecoveryOwner();
  const emitProgress = (
    phase: "start" | "end",
    end?: { completed: boolean; qualityDegraded?: true; summaryRefused?: true },
  ) => {
    const event = {
      stream: "compaction" as const,
      data: { phase, itemId: recovery.diagId, ...end },
      ...(input.runParams.sessionKey ? { sessionKey: input.runParams.sessionKey } : {}),
    };
    emitAgentEvent({ runId: input.runParams.runId, ...event });
    runBestEffortCallback({
      label: "recovery compaction progress",
      log,
      callback: () => input.runParams.onAgentEvent?.(event),
    });
  };
  let end: Parameters<typeof emitProgress>[1] = { completed: false };
  emitProgress("start");
  let releaseParentWindow: (() => void) | undefined;
  try {
    if (recovery.trigger === "timeout_recovery") {
      releaseParentWindow = input.runParams.onRecoveryCompactionWindow?.(
        resolveCompactionTimeoutMs(input.runParams.config),
      );
    }
    if (recovery.trigger === "overflow") {
      // The detached flush needs its own capacity ticket, while this source keeps custody.
      let outcome: string;
      try {
        const checkpoint = input.runParams.beforeRecoveryCompaction;
        outcome = checkpoint
          ? await outsideExecutionCapacity(() =>
              checkpoint({
                sessionId: owner.session.id,
                ...input.modelSelection,
                contextTokenBudget: recovery.tokenBudget,
              }),
            )
          : "skipped: no reply-owned memory checkpoint";
      } catch {
        owner.assertActive();
        log.warn("Overflow memory checkpoint failed; continuing compaction");
        outcome = "failed";
      }
      owner.assertActive();
      log.info(`[memory-flush] overflow checkpoint ${outcome}`);
    }
    const result = await executeRecoveryCompaction(input, recovery, owner);
    if (result.result.ok && result.result.compacted) {
      // Channel notices read the degraded/refused facts from this end event alone.
      const details = parseCompactionDetails(result.result.result?.details);
      end = {
        completed: true,
        ...(details?.qualityDegraded ? { qualityDegraded: true } : {}),
        ...(details?.summaryRefused ? { summaryRefused: true } : {}),
      };
    }
    return result;
  } finally {
    releaseParentWindow?.();
    emitProgress("end", end);
  }
}

/** Preserve one prepared owner snapshot throughout context and timeout recovery. */
async function executeRecoveryCompaction(
  input: EmbeddedRunCompactionRecoveryInput,
  recovery: RecoveryCompactionRequest,
  owner: ReturnType<EmbeddedRunCompactionRecoveryInput["prepareRecoveryOwner"]>,
) {
  const { runParams } = input;
  const activeSession = owner.session;
  const requestAdmission = runParams.userTurnTranscriptRecorder?.getAdmissionReceipt();
  const requestFromEntryId =
    requestAdmission?.agentId === input.sessionAgentId &&
    requestAdmission.sessionKey === input.resolvedSessionKey &&
    sameSessionTranscriptStorePath(requestAdmission.storePath, activeSession.target?.storePath)
      ? requestAdmission.entryId
      : undefined;
  const promptCacheIdentity = {
    ...runParams,
    sessionId: activeSession.id,
    sessionKey: input.resolvedSessionKey,
  };
  const recoveryKind = recovery.trigger === "timeout_recovery" ? "timeout" : recovery.trigger;
  const reason = `${recoveryKind === "budget" ? "context budget" : recoveryKind} recovery`;
  await input.runOwnsCompactionBeforeHook(reason);
  owner.assertActive();
  const runtimeContext = {
    ...buildEmbeddedCompactionRuntimeContext(
      {
        ...runParams,
        modelCallUrgency: resolveModelCallUrgency(runParams),
        authProfileId: input.modelSelection.authProfileId,
        authProfileIdSource: input.modelSelection.authProfileIdSource,
        runtimeAuthPlan: input.runtimeAuthPlan,
        workspaceDir: input.workspaceDir,
        agentDir: input.agentDir,
        provider: input.modelSelection.provider,
        modelId: input.modelSelection.model,
        harnessRuntime: input.harnessRuntime,
        thinkLevel: input.thinkLevel,
        activeProcessSessions: listActiveProcessSessionReferences({
          scopeKey: resolveProcessToolScopeKey({
            sessionKey: runParams.sessionKey,
            sessionId: activeSession.id,
            agentId: input.sessionAgentId,
          }),
        }),
      },
      "recovery",
    ),
    ...resolveContextEngineCapabilities({
      config: runParams.config,
      sessionKey: runParams.sessionKey,
      explicitAgentId: input.contextEngineAgentId,
      contextEnginePluginId: input.resolveContextEnginePluginId(),
      purpose:
        recoveryKind === "budget"
          ? "context-engine.compaction"
          : `context-engine.${recoveryKind}-compaction`,
    }),
    onCompactionHookMessages: input.onCompactionHookMessages,
    ...(input.attempt.promptCache ? { promptCache: input.attempt.promptCache } : {}),
    runId: runParams.runId,
    trigger: recovery.trigger,
    ...(recovery.currentTokenCount !== undefined
      ? { currentTokenCount: recovery.currentTokenCount }
      : {}),
    diagId: recovery.diagId,
    attempt: recovery.attempt,
    maxAttempts: recovery.maxAttempts,
  };
  let observedCompactions = 0;
  let failure: EmbeddedAgentCompactResult["failure"];
  const runtimeSettings = input.buildRuntimeSettings({
    tokenBudget: recovery.tokenBudget,
    ...(recovery.trigger === "overflow" ? { degradedReason: "context_overflow" } : {}),
  });
  const compactParams: Parameters<ContextEngine["compact"]>[0] = {
    sessionId: activeSession.id,
    sessionKey: input.resolvedSessionKey,
    agentId: input.sessionAgentId,
    sessionTarget: await buildContextEngineCompactionSessionTarget({
      agentId: input.sessionAgentId,
      config: runParams.config,
      sessionFile: activeSession.file,
      sessionId: activeSession.id,
      sessionKey: input.resolvedSessionKey,
      sessionTarget: activeSession.target,
    }),
    tokenBudget: recovery.tokenBudget,
    ...(recovery.currentTokenCount !== undefined
      ? { currentTokenCount: recovery.currentTokenCount }
      : {}),
    force: true,
    reason: recoveryKind,
    compactionTarget: "budget",
    runtimeContext,
    runtimeSettings,
  };
  let result: CompactionResult & Pick<EmbeddedAgentCompactResult, "failure">;
  try {
    result = await compactContextEngineWithSafetyTimeout(
      {
        info: input.contextEngine.info,
        compact: (backendParams) =>
          owner.withTranscriptWrites(backendParams.abortSignal, () => {
            if (backendParams.runtimeContext) {
              attachCompactionAccountingRecorder(backendParams.runtimeContext, {
                operatorAuthority: readRunOperatorAuthority(runParams),
                requestBudget: input.state.compactionRequestBudget,
                requestFromEntryId,
                pendingRequestState:
                  recovery.trigger === "timeout_recovery" || recovery.manualPreparation
                    ? undefined
                    : "unresolved",
                ...(recovery.manualPreparation ? { manualPreparation: true } : {}),
                memoryTranscript: owner.sessionManager
                  ? {
                      sessionManager: owner.sessionManager,
                      sessionTarget: activeSession.target,
                      assertActive: () => {
                        backendParams.abortSignal?.throwIfAborted();
                        owner.assertActive();
                      },
                    }
                  : undefined,
                recordUsage: (usage) => mergeUsageIntoAccumulator(input.usageAccumulator, usage),
                recordCompaction: ({ tokensAfter }) => {
                  declarePromptHistoryRewrite({ ...promptCacheIdentity, reason: "compaction" });
                  observedCompactions += 1;
                  input.state.observeContextAccounting({ kind: "compaction", tokensAfter });
                },
                recordFailure: (recorded) => {
                  failure = recorded;
                },
              });
            }
            return input.contextEngine.compact(backendParams);
          }),
      },
      compactParams,
      resolveCompactionTimeoutMs(runParams.config),
      runParams.abortSignal,
    );
  } catch (error) {
    // Only a live owner's backend failure is recoverable. Caller cancellation,
    // replacement, and claim loss must never become a truncation/retry request.
    owner.assertActive();
    log.warn(
      `contextEngine.compact() threw during ${reason} for ${input.modelSelection.provider}/${input.modelSelection.model}: ${String(error)}`,
    );
    result = { ok: false, compacted: false, reason: String(error) };
  }
  if (observedCompactions > 0 && !result.compacted) {
    // Post-commit failure is not an unperformed compaction. Retry the observed
    // current context, but never adopt a failed backend's successor proposal.
    result = { ok: result.ok, compacted: true, reason: result.reason };
  } else if (!result.compacted && failure) {
    result = { ...result, failure };
  }
  const successor = resolveCompactionSuccessorTranscript(result);
  const target = result.result?.sessionTarget;
  const sameTarget =
    (!successor.sessionId || successor.sessionId === activeSession.id) &&
    (!successor.sessionFile || successor.sessionFile === activeSession.file) &&
    (!target?.agentId || target.agentId === activeSession.target?.agentId) &&
    (!target?.sessionKey || target.sessionKey === activeSession.target?.sessionKey) &&
    (!target?.storePath ||
      sameSessionTranscriptStorePath(target.storePath, activeSession.target?.storePath));
  const reportedTokens = result.result?.tokensAfter;
  const tokensAfter =
    typeof reportedTokens === "number" && Number.isFinite(reportedTokens) && reportedTokens >= 0
      ? Math.floor(reportedTokens)
      : undefined;
  const recordTokensAfter = () => {
    input.state.lastCompactionTokensAfter = tokensAfter;
    input.state.currentContextSnapshot = { tokens: tokensAfter };
  };
  if (result.compacted && observedCompactions === 0) {
    // Opaque engines report completion on return. Stock commits are already
    // recorded before hooks; their late result must not replace a newer context.
    // A proposed successor's token snapshot transfers only on host acceptance.
    input.state.observeContextAccounting({
      kind: "compaction",
      tokensAfter: sameTarget ? tokensAfter : undefined,
    });
  }
  owner.assertActive();
  // Stock compaction already updated this exact buffer; resolving its unchanged
  // portable identity would unnecessarily consult a borrowed durable session.
  const retainMemoryTranscript =
    owner.sessionManager &&
    sameTarget &&
    (target?.threadId === undefined || target.threadId === activeSession.target.threadId);
  const previousSessionId =
    result.compacted && !retainMemoryTranscript
      ? await input.adoptCompactionTranscript(result, sameTarget ? undefined : recordTokensAfter)
      : undefined;
  input.assertRecoveryActive();
  if (result.compacted && observedCompactions === 0) {
    declarePromptHistoryRewrite({ ...promptCacheIdentity, reason: "compaction" });
  }
  return { result, runtimeContext, runtimeSettings, previousSessionId };
}

export function createEmbeddedRunCompactionRuntime(input: {
  runParams: PreparedEmbeddedRunInput["runParams"];
  contextEngine: ContextEngine;
  hookRunner: PreparedEmbeddedRunInput["hookRunner"];
  hookContext: PreparedEmbeddedRunInput["hookContext"];
  sessionPromptState: SessionPromptState;
  isTurnTainted?: () => boolean;
}) {
  const { runParams: params, contextEngine, hookRunner, hookContext, sessionPromptState } = input;
  const abortSignal = params.abortSignal;
  const admittedAssertion = params.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(params.admittedRunContext)
    : undefined;
  const runId = params.runId;
  const memoryManager =
    params.sessionManager && !params.sessionManager.getSessionTarget()
      ? params.sessionManager
      : undefined;
  const detached = params.sessionPersistence === "detached";
  const initialTarget = sessionPromptState.sessionTarget;
  const incognito =
    !memoryManager && !detached && initialTarget
      ? captureSessionActorStorageOwner(initialTarget, {
          assertCurrent() {
            abortSignal?.throwIfAborted();
            admittedAssertion?.();
          },
          authorize() {},
        })
      : undefined;
  const assertAdmittedActive = composeSessionSourceAssertion(
    [admittedAssertion],
    (assertSource) => {
      // Preserve the caller's reason before a closed admission can replace it.
      abortSignal?.throwIfAborted();
      if (!admittedAssertion) {
        throw new Error("compaction recovery requires an active admitted run");
      }
      assertSource();
    },
  );
  const assertRecoveryTarget = (
    target: ContextEngineSessionTarget | undefined,
    sessionId = sessionPromptState.sessionId,
    writerFence = sessionPromptState.sessionWriterFence,
  ) => {
    assertAdmittedActive();
    if (memoryManager || detached) {
      return;
    }
    if (
      incognito &&
      (target?.agentId !== initialTarget?.agentId ||
        !sameSessionTranscriptStorePath(target?.storePath, initialTarget?.storePath))
    ) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    if (!writerFence || writerFence.expectedWriterRunId !== runId) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    if (incognito) {
      const entry =
        target?.sessionKey && target.storePath
          ? readCapturedSessionActorEntry(incognito, target.sessionKey)
          : undefined;
      if (
        entry?.sessionId !== sessionId ||
        entry.lifecycleRevision !== writerFence.expectedLifecycleRevision ||
        entry.activeWriterRunId !== writerFence.expectedWriterRunId
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    }
  };
  const assertRecoveryActive = () => assertRecoveryTarget(sessionPromptState.sessionTarget);
  const getPreparedTarget = () => {
    const target = sessionPromptState.sessionTarget;
    if (!target?.agentId || !target.sessionKey || !target.storePath) {
      throw new Error("compaction recovery requires a complete transcript target");
    }
    return {
      ...target,
      agentId: target.agentId,
      sessionId: sessionPromptState.sessionId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
    };
  };
  const prepareRecoveryOwner = () => {
    assertRecoveryActive();
    const sessionId = sessionPromptState.sessionId;
    const sessionFile = sessionPromptState.sessionFile;
    const writerFence = sessionPromptState.sessionWriterFence;
    const target = { ...getPreparedTarget(), ...writerFence };
    const source =
      !memoryManager && !detached
        ? captureSessionEntrySourceAssertion({
            scope: target,
            expected: {
              sessionId,
              lifecycleRevision: writerFence?.expectedLifecycleRevision,
              activeWriterRunId: writerFence?.expectedWriterRunId,
            },
            fields: ["sessionId", "lifecycleRevision", "activeWriterRunId"],
            assertCurrent: () => assertRecoveryTarget(target, sessionId, writerFence),
            assertHostCurrent: () => {
              if (!writerFence || writerFence.expectedWriterRunId !== runId) {
                throw new SessionTranscriptWriterClaimReboundError();
              }
            },
            refuse: () => {
              throw new SessionTranscriptWriterClaimReboundError();
            },
          })
        : undefined;
    const assertActive = composeSessionSourceAssertion(
      [assertAdmittedActive, source],
      (assertSources) => {
        assertSources();
        const current = sessionPromptState.sessionTarget;
        if (
          sessionPromptState.sessionId !== sessionId ||
          sessionPromptState.sessionFile !== sessionFile ||
          current?.agentId !== target.agentId ||
          current?.sessionKey !== target.sessionKey ||
          !sameSessionTranscriptStorePath(current?.storePath, target.storePath)
        ) {
          throw new Error("active session changed after recovery transcript preparation");
        }
      },
    );
    return {
      session: { id: sessionId, file: sessionFile, target },
      ...(memoryManager ? { sessionManager: memoryManager } : {}),
      assertActive,
      withTranscriptWrites: <T>(signal: AbortSignal | undefined, run: () => Promise<T>) => {
        const assertInvocationActive = composeSessionSourceAssertion(
          [assertActive],
          (assertSource) => {
            signal?.throwIfAborted();
            assertSource();
          },
        );
        const assertCommitAllowed = composeSessionSourceAssertion(
          [assertInvocationActive],
          (assertSource) => {
            assertSource();
            if (detached || memoryManager) {
              throw new Error("detached recovery cannot persist a session transcript");
            }
          },
        );
        // Bind the original owner and the safety wrapper's child signal to every
        // nested write, including callbacks retained beyond the backend result.
        return withOwnedSessionTranscriptWrites(
          {
            sessionTarget: target,
            assertCommitAllowed,
            withTranscriptWrite: async (write) => await write(),
          },
          async () => {
            assertInvocationActive();
            return await run();
          },
        );
      },
    };
  };
  const prepareRecoverySession = async () => {
    const owner = prepareRecoveryOwner();
    const sessionManager =
      memoryManager ??
      (detached
        ? undefined
        : await withSessionTranscriptHydrationCaller("compaction", () =>
            SessionManager.openAsync(
              owner.session.target,
              params.workspaceDir,
              resolveEmbeddedSessionContextLimits({}),
            ),
          ));
    owner.assertActive();
    return {
      sessionManager,
      assertActive: owner.assertActive,
      withSessionManagerRewriteLock: <T>(operation: () => Promise<T> | T): Promise<T> =>
        owner.withTranscriptWrites(undefined, async () => {
          if (!sessionManager) {
            throw new Error("detached recovery has no caller-owned transcript to rewrite");
          }
          await sessionManager.reloadPersistedTranscriptAsync();
          owner.assertActive();
          return await operation();
        }),
    };
  };
  const resolveActiveHookContext = () => ({
    ...hookContext,
    sessionId: sessionPromptState.sessionId,
    ...(input.isTurnTainted ? { turnTainted: input.isTurnTainted() } : {}),
  });
  const adoptCompactionTranscript = async (
    compactResult: CompactionResult,
    onAccepted?: () => void,
  ): Promise<string | undefined> => {
    assertRecoveryActive();
    const currentTarget = getPreparedTarget();
    if (memoryManager || detached) {
      const successor = await resolveContextEngineCompactionSuccessor({
        config: params.config,
        currentSessionFile: sessionPromptState.sessionFile,
        currentTarget,
        result: compactResult,
      });
      assertAdmittedActive();
      sessionPromptState.capturePreparedCompactionTarget(successor);
      try {
        onAccepted?.();
        sessionPromptState.notifyCompactionSessionAdopted(currentTarget.sessionId);
        assertAdmittedActive();
        return successor.sessionId !== currentTarget.sessionId
          ? currentTarget.sessionId
          : undefined;
      } finally {
        if (successor.sessionId !== currentTarget.sessionId) {
          await retireSessionMcpRuntime({
            sessionId: currentTarget.sessionId,
            reason: "compaction-session-end",
            retainAcrossReuse: true,
            preserveActiveLeases: true,
          });
        }
      }
    }
    const writerFence = sessionPromptState.sessionWriterFence;
    const recordAccepted = (accepted: AcceptedCompactionSuccessor) => {
      sessionPromptState.recordCommittedCompactionSuccessor(accepted);
      onAccepted?.();
    };
    const accepted = await acceptCompactionSuccessor({
      config: params.config,
      currentSessionFile: sessionPromptState.sessionFile,
      currentTarget,
      result: compactResult,
      expectedEntry: {
        sessionId: currentTarget.sessionId,
        lifecycleRevision: writerFence?.expectedLifecycleRevision,
        activeWriterRunId: writerFence?.expectedWriterRunId,
      },
      assertActive: assertAdmittedActive,
      onCommitted: recordAccepted,
    });
    // Unchanged identity has no storage publication, but its validated current
    // row still identifies the already-recorded compaction for accounting.
    if (!accepted.previousSessionId) {
      recordAccepted(accepted);
    }
    if (params.replyOperation && accepted.admissionTransition) {
      assertAdmittedActive();
      await acknowledgeReplySessionTransition(params.replyOperation, accepted.admissionTransition);
    }
    assertRecoveryActive();
    sessionPromptState.notifyCompactionSessionAdopted(accepted.previousSessionId);
    assertRecoveryActive();
    return accepted.previousSessionId;
  };
  // Notices are progress like recovery start/end: ordered, but never awaited by compaction.
  const onCompactionHookMessages = (payload: { phase: "before" | "after"; messages: string[] }) => {
    const messages = payload.messages.filter((message) => message.trim().length > 0);
    if (messages.length === 0) {
      return;
    }
    assertRecoveryActive();
    runBestEffortCallback({
      label: "compaction hook notice",
      log,
      callback: () =>
        params.onAgentEvent?.({
          stream: "compaction",
          data: { phase: "notice", messages },
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        }),
    });
  };
  const runOwnsCompactionHook = async (
    reason: string,
    compactResult?: CompactionResult,
    previousSessionId?: string,
  ) => {
    assertRecoveryActive();
    const hook = compactResult ? "after_compaction" : "before_compaction";
    if (
      contextEngine.info.ownsCompaction !== true ||
      (compactResult && !compactResult.ok) ||
      !hookRunner?.hasHooks(hook)
    ) {
      return;
    }
    try {
      if (compactResult) {
        await hookRunner.runAfterCompaction(
          {
            messageCount: -1,
            compactedCount: compactResult.compacted ? -1 : 0,
            tokenCount: compactResult.result?.tokensAfter,
            sessionFile:
              resolveCompactionSuccessorTranscript(compactResult).sessionFile ??
              sessionPromptState.sessionFile,
            ...(previousSessionId ? { previousSessionId } : {}),
          },
          resolveActiveHookContext(),
        );
      } else {
        await hookRunner.runBeforeCompaction(
          { messageCount: -1, sessionFile: sessionPromptState.sessionFile },
          resolveActiveHookContext(),
        );
      }
    } catch (error) {
      assertRecoveryActive();
      log.warn(`${hook} hook failed during ${reason}: ${String(error)}`);
    }
    assertRecoveryActive();
  };

  return {
    assertRecoveryActive,
    prepareRecoveryOwner,
    prepareRecoverySession,
    adoptCompactionTranscript,
    onCompactionHookMessages,
    runOwnsCompactionBeforeHook: (reason: string) => runOwnsCompactionHook(reason),
    runOwnsCompactionAfterHook: (
      reason: string,
      compactResult: CompactionResult,
      previousSessionId?: string,
    ) => runOwnsCompactionHook(reason, compactResult, previousSessionId),
  };
}
