import { parseCompactionDetails } from "../../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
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
import {
  getBackgroundSessionOperation,
  getBackgroundSessionOwner,
} from "../../../sessions/session-controller.background.js";
import { assertSessionControllerOperation } from "../../../sessions/session-controller.identity.js";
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
  diagId: string;
  currentTokenCount?: number;
  minimumTail?: true;
  trigger?: "budget";
};

export async function compactEmbeddedRunForRecovery(
  input: EmbeddedRunCompactionRecoveryInput,
  recovery: RecoveryCompactionRequest,
) {
  const owner = await input.prepareRecoveryOwner();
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
  try {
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
    const result = await executeRecoveryCompaction(input, recovery, owner);
    if (result.result.ok && result.result.compacted) {
      const details = parseCompactionDetails(result.result.result?.details);
      end = {
        completed: true,
        ...(details?.qualityDegraded ? { qualityDegraded: true } : {}),
        ...(details?.summaryRefused ? { summaryRefused: true } : {}),
      };
    }
    return result;
  } finally {
    emitProgress("end", end);
  }
}

async function executeRecoveryCompaction(
  input: EmbeddedRunCompactionRecoveryInput,
  recovery: RecoveryCompactionRequest,
  owner: Awaited<ReturnType<EmbeddedRunCompactionRecoveryInput["prepareRecoveryOwner"]>>,
) {
  const { runParams } = input;
  const activeSession = owner.session;
  const moved = getBackgroundSessionOperation(runParams.replyOperation);
  const requestAdmission = runParams.userTurnTranscriptRecorder?.getAdmissionReceipt();
  const requestFromEntryId =
    requestAdmission?.agentId === input.sessionAgentId &&
    requestAdmission.sessionKey === input.resolvedSessionKey &&
    sameSessionTranscriptStorePath(requestAdmission.storePath, activeSession.target?.storePath)
      ? requestAdmission.entryId
      : undefined;
  const promptCacheIdentity = {
    ...runParams,
    promptHistoryBranch:
      runParams.replyOperation && getBackgroundSessionOwner(runParams.replyOperation)?.backendRunId,
    sessionId: activeSession.id,
    sessionKey: input.resolvedSessionKey,
  };
  const reason =
    recovery.trigger === "budget" ? "engine-requested compaction" : "overflow recovery";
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
      purpose: "context-engine.overflow-compaction",
    }),
    onCompactionHookMessages: input.onCompactionHookMessages,
    ...(input.attempt.promptCache ? { promptCache: input.attempt.promptCache } : {}),
    runId: runParams.runId,
    trigger: recovery.trigger ?? "overflow",
    ...(recovery.currentTokenCount !== undefined
      ? { currentTokenCount: recovery.currentTokenCount }
      : {}),
    diagId: recovery.diagId,
    attempt: 1,
    maxAttempts: 1,
  };
  let observedCompactions = 0;
  let failure: EmbeddedAgentCompactResult["failure"];
  const runtimeSettings = input.buildRuntimeSettings({
    tokenBudget: recovery.tokenBudget,
    ...(recovery.trigger === "budget" ? {} : { degradedReason: "context_overflow" }),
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
    reason: recovery.trigger ?? "overflow",
    compactionTarget: "budget",
    runtimeContext,
    runtimeSettings,
  };
  // An engine can retain its context past compact(). Revoke the prompt even
  // for copied recorders on failure, timeout or handoff to maintenance.
  let readOverflowPrompt =
    recovery.trigger === "budget" || recovery.minimumTail
      ? undefined
      : input.state.readOverflowSystemPrompt;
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
                readOverflowSystemPrompt: readOverflowPrompt
                  ? (model, profileId) => readOverflowPrompt?.(model, profileId)
                  : undefined,
                requestFromEntryId,
                pendingUserEntryId: moved && (requestFromEntryId ?? moved.replyToId),
                pendingRequestState: "unresolved",
                ...(recovery.minimumTail ? { minimumTail: true } : {}),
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
    owner.assertActive();
    log.warn(
      `contextEngine.compact() threw during ${reason} for ${input.modelSelection.provider}/${input.modelSelection.model}: ${String(error)}`,
    );
    result = { ok: false, compacted: false, reason: String(error) };
  } finally {
    readOverflowPrompt = undefined;
  }
  if (observedCompactions > 0 && !result.compacted) {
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
    input.state.observeContextAccounting({
      kind: "compaction",
      tokensAfter: sameTarget ? tokensAfter : undefined,
    });
  }
  owner.assertActive();
  const retainTranscript =
    (owner.sessionManager || owner.shared) &&
    sameTarget &&
    (target?.threadId === undefined || target.threadId === activeSession.target.threadId);
  const previousSessionId =
    result.compacted && !retainTranscript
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
  const movedRequest = () =>
    params.replyOperation && getBackgroundSessionOwner(params.replyOperation);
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
    const moved = movedRequest();
    if (moved) {
      assertSessionControllerOperation(moved.operation);
      if (moved.operation.sessionId !== sessionId || moved.backendRunId !== runId) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    }
    if (incognito) {
      const entry =
        target?.sessionKey && target.storePath
          ? readCapturedSessionActorEntry(incognito, target.sessionKey)
          : undefined;
      if (
        entry?.sessionId !== sessionId ||
        entry.lifecycleRevision !== writerFence.expectedLifecycleRevision ||
        (!moved && entry.activeWriterRunId !== writerFence.expectedWriterRunId)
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
  const prepareRecoveryOwner = async () => {
    assertRecoveryActive();
    const sessionId = sessionPromptState.sessionId;
    const sessionFile = sessionPromptState.sessionFile;
    const writerFence = sessionPromptState.sessionWriterFence;
    const target = getPreparedTarget();
    const moved = movedRequest();
    let activeWriterRunId = writerFence?.expectedWriterRunId;
    if (moved && writerFence) {
      const current = await readSessionEntryReadOnlyInWorker(
        { ...target, readConsistency: "latest" },
        assertRecoveryActive,
      );
      assertSessionControllerOperation(moved.operation);
      if (
        current?.sessionId !== sessionId ||
        current.lifecycleRevision !== writerFence.expectedLifecycleRevision ||
        !current.activeWriterRunId
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
      activeWriterRunId = current.activeWriterRunId;
    }
    const lifecycleRevision = writerFence?.expectedLifecycleRevision;
    const shared = activeWriterRunId !== writerFence?.expectedWriterRunId;
    const sessionTarget = shared
      ? { ...target, expectedOwner: { lifecycleRevision, activeWriterRunId } }
      : { ...target, ...writerFence };
    const source =
      !memoryManager && !detached
        ? captureSessionEntrySourceAssertion({
            scope: target,
            expected: { sessionId, lifecycleRevision, activeWriterRunId },
            fields: ["sessionId", "lifecycleRevision", "activeWriterRunId"],
            assertCurrent: () => assertRecoveryTarget(target, sessionId, writerFence),
            assertHostCurrent: () => {
              if (moved) {
                assertSessionControllerOperation(moved.operation);
              }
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
      session: { id: sessionId, file: sessionFile, target: sessionTarget },
      ...(shared ? { shared } : {}),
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
        return withOwnedSessionTranscriptWrites(
          {
            sessionTarget,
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
    const owner = await prepareRecoveryOwner();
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
