import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { InternalSessionEntry } from "../../config/sessions.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { projectExecutionSessionEntry } from "../../config/sessions/session-entry-projection.js";
import {
  readSessionEntryReadOnlyInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import type { OwnedSessionTranscriptWriteContext } from "../../config/sessions/transcript-write-context-store.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import {
  resolveCompactionSuccessorTranscript,
  type ContextEngine,
  type ContextEngineRuntimeContext,
  type ContextEngineRuntimeSettings,
  type ContextEngineSessionTarget,
} from "../../context-engine/types.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import { resolveSessionAgentIds } from "../agent-scope.js";
import { maybeCompactAgentHarnessSession } from "../harness/compaction.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import { isAgentRunDirectAbortReason } from "../run-termination.js";
import { buildCompactionFailureResult } from "./compact-reasons.js";
import { enqueueCompactionInLanes } from "./compact.foreground-work.js";
import type {
  CompactEmbeddedAgentSessionParams,
  QueuedCompactionHostOptions,
} from "./compact.types.js";
import { runPostCompactionSideEffects } from "./compaction-hooks.js";
import {
  compactContextEngineWithSafetyTimeout,
  runCompactionStage,
  runCompactionWriteStage,
  resolveCompactionTimeoutMs,
} from "./compaction-safety-timeout.js";
import {
  acceptCompactionSuccessor,
  requireCompactionWriterEntry,
  type AcceptedCompactionSuccessor,
} from "./compaction-successor.js";
import { runContextEngineMaintenance } from "./context-engine-maintenance.js";
import { log } from "./logger.js";
import { declarePromptHistoryRewrite } from "./prompt-cache-observability.js";
import {
  attachCompactionAccountingRecorder,
  type CompactionAccountingReceipt,
} from "./run/compaction-accounting-bridge.js";
import type { EmbeddedAgentCompactResult } from "./types.js";
export function createQueuedCompactionAbortedResult(): EmbeddedAgentCompactResult {
  return { ok: false, compacted: false, reason: "compaction aborted" };
}

export async function withQueuedCompactionCancellationResult(
  params: Pick<CompactEmbeddedAgentSessionParams, "abortSignal" | "trigger">,
  run: () => Promise<EmbeddedAgentCompactResult>,
): Promise<EmbeddedAgentCompactResult> {
  const signal = params.abortSignal;
  const stopped = { ok: true, compacted: false, reason: "Stopped before compaction finished." };
  let result: EmbeddedAgentCompactResult;
  try {
    result = await run();
  } catch (error) {
    if (params.trigger === "manual" && isAgentRunDirectAbortReason(error)) {
      return stopped;
    }
    if (!signal?.aborted || (!isAbortError(error) && error !== signal.reason)) {
      throw error;
    }
    result = createQueuedCompactionAbortedResult();
  }
  return params.trigger === "manual" &&
    !result.compacted &&
    isAgentRunDirectAbortReason(signal?.reason)
    ? stopped
    : result;
}

export function projectQueuedCompactionSessionTarget(
  params: CompactEmbeddedAgentSessionParams,
): ContextEngineSessionTarget {
  const agentId = params.sessionTarget?.agentId ?? params.agentId;
  const sessionKey = params.sessionTarget?.sessionKey ?? params.sessionKey;
  const storePath = params.sessionTarget?.storePath;
  return {
    ...(agentId ? { agentId } : {}),
    sessionId: params.sessionTarget?.sessionId ?? params.sessionId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(storePath ? { storePath } : {}),
    ...(params.sessionTarget?.threadId !== undefined
      ? { threadId: params.sessionTarget.threadId }
      : {}),
  };
}

export async function runPrimaryNativeCompactionInLanes<T>(
  params: CompactEmbeddedAgentSessionParams & { sessionTarget: SessionTranscriptRuntimeTarget },
  expectedEntry: Parameters<typeof acceptCompactionSuccessor>[0]["expectedEntry"],
  host: QueuedCompactionHostOptions,
  run: (entry: InternalSessionEntry) => Promise<T>,
): Promise<T> {
  return await enqueueCompactionInLanes(params, async () => {
    host.assertActive?.();
    const entry = await runCompactionStage(params, () =>
      withSessionEntryReadOnlyInWorker(
        { ...params.sessionTarget, readConsistency: "latest" },
        () => host.assertActive?.(),
        async (read) => {
          if (!read.ok) {
            throw read.error;
          }
          return requireCompactionWriterEntry(read.value, expectedEntry);
        },
      ),
    );
    host.assertActive?.();
    return run(entry);
  });
}

export async function executeQueuedContextEngineCompaction(input: {
  params: CompactEmbeddedAgentSessionParams;
  preparedParams: CompactEmbeddedAgentSessionParams;
  runtimeTarget: SessionTranscriptRuntimeTarget;
  expectedEntry: Parameters<typeof acceptCompactionSuccessor>[0]["expectedEntry"];
  host: QueuedCompactionHostOptions;
  contextEngine: ContextEngine;
  contextEngineSessionKey?: string;
  contextEngineRuntimeContext: ContextEngineRuntimeContext;
  contextEngineRuntimeSettings: ContextEngineRuntimeSettings;
  resolvedWorkspaceDir: string;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  effectiveRuntimeModel?: ProviderRuntimeModel;
  preparedHarnessRuntime?: string;
  contextTokenBudget?: number;
  attemptNativeHarnessCompaction: boolean;
}): Promise<EmbeddedAgentCompactResult> {
  const {
    params,
    preparedParams,
    runtimeTarget,
    expectedEntry,
    host,
    contextEngine,
    contextEngineSessionKey,
    contextEngineRuntimeContext,
    contextEngineRuntimeSettings,
    resolvedWorkspaceDir,
    preparedModelRuntime,
    effectiveRuntimeModel,
    preparedHarnessRuntime,
    contextTokenBudget,
    attemptNativeHarnessCompaction,
  } = input;
  const incognito = captureSessionActorStorageOwner(runtimeTarget, {
    assertCurrent() {
      host.assertActive?.();
    },
    authorize() {},
  });
  let expected = { ...expectedEntry };
  return await enqueueCompactionInLanes(params, async () => {
    let closed = false;
    const assertCallerActive = composeSessionSourceAssertion(
      [host.assertActive],
      (assertSource) => {
        params.abortSignal?.throwIfAborted();
        if (closed) {
          throw new Error("queued compaction is no longer active");
        }
        assertSource();
      },
    );
    const assertPluginWriterActive = async (
      target: SessionTranscriptRuntimeTarget,
      owner: typeof expectedEntry,
    ) => {
      requireCompactionWriterEntry(
        await readSessionEntryReadOnlyInWorker(
          { ...target, readConsistency: "latest" },
          assertCallerActive,
        ),
        owner,
      );
    };
    const createTranscriptWriteContext = (
      target: SessionTranscriptRuntimeTarget,
      owner: typeof expectedEntry,
      signal?: AbortSignal,
    ) => {
      const capturedOwner = { ...owner };
      const sessionTarget = {
        ...target,
        expectedLifecycleRevision: capturedOwner.lifecycleRevision,
        expectedWriterRunId: capturedOwner.activeWriterRunId,
        expectedOwner: {
          lifecycleRevision: capturedOwner.lifecycleRevision,
          activeWriterRunId: capturedOwner.activeWriterRunId,
        },
      };
      const assertCommitAllowed = composeSessionSourceAssertion(
        [assertCallerActive],
        (assertSource) => {
          signal?.throwIfAborted();
          assertSource();
        },
      );
      assertCommitAllowed();
      return {
        sessionTarget,
        assertCommitAllowed,
        withTranscriptWrite: async (run) => await run(),
      } satisfies OwnedSessionTranscriptWriteContext;
    };
    const canContinue = () => {
      try {
        assertCallerActive();
        return true;
      } catch (error) {
        if (params.abortSignal?.aborted || closed) {
          return false;
        }
        throw error;
      }
    };
    try {
      if (params.abortSignal?.aborted) {
        return createQueuedCompactionAbortedResult();
      }
      assertCallerActive();
      const engineOwnsCompaction = contextEngine.info.ownsCompaction === true;
      if (engineOwnsCompaction || contextEngine.info.id !== "legacy") {
        const { restoreSessionColdTranscript } =
          await import("../../config/sessions/session-cold-storage.js");
        await runCompactionStage(params, (signal) =>
          restoreSessionColdTranscript(
            runtimeTarget,
            composeSessionSourceAssertion([assertCallerActive], (assertSource) => {
              signal?.throwIfAborted();
              assertSource();
            }),
          ),
        );
      }
      assertCallerActive();
      const hookRunner = engineOwnsCompaction ? getGlobalHookRunner() : null;
      const hookSessionKey = runtimeTarget.sessionKey;
      const { sessionAgentId } = resolveSessionAgentIds({
        sessionKey: params.sessionKey,
        config: params.config,
        agentId: params.agentId,
      });
      const resolvedMessageProvider = params.messageChannel ?? params.messageProvider;
      const hookCtx = {
        sessionId: params.sessionId,
        agentId: sessionAgentId,
        sessionKey: hookSessionKey,
        workspaceDir: resolvedWorkspaceDir,
        messageProvider: resolvedMessageProvider,
      };
      const runHook = async (name: string, run: () => Promise<void>) => {
        try {
          await runCompactionStage(params, run);
        } catch (err) {
          if (
            name === "before_compaction" &&
            (params.abortSignal?.aborted ||
              (err instanceof Error && err.message === "Compaction timed out"))
          ) {
            throw err;
          }
          log.warn(`${name} hook failed`, { errorMessage: formatErrorMessage(err) });
        }
      };
      const runtimeContext = contextEngineRuntimeContext;
      if (hookRunner?.hasHooks("before_compaction")) {
        await runHook("before_compaction", () =>
          hookRunner.runBeforeCompaction(
            {
              messageCount: -1,
              sessionFile: params.sessionFile,
            },
            hookCtx,
          ),
        );
      }
      if (params.abortSignal?.aborted) {
        return createQueuedCompactionAbortedResult();
      }
      assertCallerActive();
      let result: Awaited<ReturnType<typeof contextEngine.compact>>;
      let committedCompaction: CompactionAccountingReceipt | undefined;
      try {
        const compactionSessionTarget = projectQueuedCompactionSessionTarget(params);
        const ownedCompactor: Pick<ContextEngine, "compact" | "info"> = {
          info: contextEngine.info,
          compact: async (backendParams) => {
            if (backendParams.runtimeContext) {
              attachCompactionAccountingRecorder(backendParams.runtimeContext, {
                operatorAuthority: host.sourceAuthority.operatorAuthority,
                hostOwnsCompactionLifecycle: engineOwnsCompaction,
                requestBudget: host.requestBudget,
                pendingUserEntryId: host.pendingUserEntryId,
                preparedSession:
                  contextEngine.info.id === "legacy" ? host.preparedSession : undefined,
                withCompactionPersistenceAsync:
                  contextEngine.info.id === "legacy" && host.preparedSession
                    ? host.withCompactionPersistenceAsync
                    : undefined,
                recordCompaction: (receipt) => {
                  declarePromptHistoryRewrite({ ...runtimeTarget, reason: "compaction" });
                  committedCompaction = receipt;
                  host.onTranscriptCommitted?.();
                },
              });
            }
            const writeContext = createTranscriptWriteContext(
              runtimeTarget,
              expectedEntry,
              backendParams.abortSignal,
            );
            if (contextEngine.info.id !== "legacy") {
              await assertPluginWriterActive(runtimeTarget, expectedEntry);
            }
            writeContext.assertCommitAllowed();
            return withOwnedSessionTranscriptWrites(writeContext, () =>
              contextEngine.compact(backendParams),
            );
          },
        };
        result = await compactContextEngineWithSafetyTimeout(
          ownedCompactor,
          {
            sessionId: params.sessionId,
            sessionKey: hookSessionKey,
            ...(compactionSessionTarget.agentId
              ? { agentId: compactionSessionTarget.agentId }
              : {}),
            sessionTarget: compactionSessionTarget,
            tokenBudget: contextTokenBudget,
            currentTokenCount: params.currentTokenCount,
            compactionTarget: params.trigger === "manual" ? "threshold" : "budget",
            customInstructions: params.customInstructions,
            force: params.force === true || params.trigger === "manual",
            ...(params.trigger ? { reason: params.trigger } : {}),
            runtimeContext,
            runtimeSettings: contextEngineRuntimeSettings,
          },
          resolveCompactionTimeoutMs(params.config),
          params.abortSignal,
          params.compactionDeadlineAt,
        );
      } catch (compactErr) {
        log.warn(
          committedCompaction
            ? "post-compaction work failed after the transcript commit"
            : "context-engine compaction failed",
          { errorMessage: formatErrorMessage(compactErr) },
        );
        result = buildCompactionFailureResult(formatErrorMessage(compactErr));
      }
      if (committedCompaction && (!result.ok || !result.compacted)) {
        result = {
          ok: true,
          compacted: true,
          reason: result.reason,
          result: {
            tokensBefore: committedCompaction.tokensBefore,
            tokensAfter: committedCompaction.tokensAfter,
            details: committedCompaction.details,
          },
        };
      }
      let successor: Pick<
        AcceptedCompactionSuccessor,
        "sessionId" | "sessionFile" | "sessionTarget"
      > &
        Partial<Pick<AcceptedCompactionSuccessor, "entry">> = {
        sessionId: params.sessionId,
        sessionFile: params.sessionFile,
        sessionTarget: runtimeTarget,
      };
      let tokensAfter = result.result?.tokensAfter;
      if (result.ok && result.compacted) {
        const proposed = resolveCompactionSuccessorTranscript(result);
        const target = result.result?.sessionTarget;
        const sameTarget =
          (!proposed.sessionId || proposed.sessionId === runtimeTarget.sessionId) &&
          (!proposed.sessionFile || proposed.sessionFile === params.sessionFile) &&
          (!target?.agentId || target.agentId === runtimeTarget.agentId) &&
          (!target?.sessionKey || target.sessionKey === runtimeTarget.sessionKey) &&
          (!target?.storePath ||
            sameSessionTranscriptStorePath(target.storePath, runtimeTarget.storePath));
        tokensAfter = sameTarget ? result.result?.tokensAfter : undefined;
        try {
          successor =
            sameTarget && host.preparedSession && committedCompaction
              ? {
                  sessionId: runtimeTarget.sessionId,
                  sessionFile: params.sessionFile,
                  sessionTarget: runtimeTarget,
                  entry: host.preparedSession.entry,
                }
              : await runCompactionWriteStage<AcceptedCompactionSuccessor>(
                  params,
                  (signal, observer) =>
                    acceptCompactionSuccessor({
                      ...observer,
                      config: params.config,
                      currentSessionFile: params.sessionFile,
                      currentTarget: runtimeTarget,
                      expectedEntry,
                      assertActive: composeSessionSourceAssertion(
                        [assertCallerActive],
                        (assertSource) => {
                          signal?.throwIfAborted();
                          assertSource();
                        },
                      ),
                      result,
                    }),
                  {
                    onCommitGranted: host.onCommitGranted,
                    onCleanupFailure: (error) => {
                      closed = true;
                      log.warn("compaction successor committed before cleanup finished", {
                        errorMessage: formatErrorMessage(error),
                      });
                    },
                    onCommitted: (accepted) => {
                      expected = {
                        sessionId: accepted.entry.sessionId,
                        lifecycleRevision: accepted.entry.lifecycleRevision,
                        activeWriterRunId: accepted.entry.activeWriterRunId,
                      };
                      host.onCommitted?.(accepted);
                    },
                  },
                );
          tokensAfter = result.result?.tokensAfter;
          if (!committedCompaction) {
            declarePromptHistoryRewrite({ ...runtimeTarget, reason: "compaction" });
          }
        } catch (error) {
          if (!params.abortSignal?.aborted) {
            throw error;
          }
        }
      }
      const hostCommit = successor.entry ? { entry: successor.entry, tokensAfter } : undefined;
      if (hostCommit) {
        await host.onHostCompactionCommitted?.(hostCommit);
      }
      const postCompactionSessionId = successor.sessionId;
      const postCompactionSessionFile = successor.sessionFile;
      const postCompactionSessionTarget = successor.sessionTarget;
      let secondaryNativeHarnessCompaction: EmbeddedAgentCompactResult | undefined;
      try {
        if (result.ok && result.compacted && canContinue() && contextEngine.maintain) {
          const rewriteContext = createTranscriptWriteContext(
            postCompactionSessionTarget,
            expected,
            params.abortSignal,
          );
          if (contextEngine.info.id !== "legacy") {
            await runCompactionStage(params, () =>
              assertPluginWriterActive(postCompactionSessionTarget, expected),
            );
          }
          const maintain = (abortSignal?: AbortSignal) =>
            runContextEngineMaintenance({
              contextEngine,
              sessionId: postCompactionSessionId,
              sessionKey: contextEngineSessionKey ?? params.sessionKey,
              sessionTarget: projectQueuedCompactionSessionTarget({
                ...params,
                sessionFile: postCompactionSessionFile,
                sessionId: postCompactionSessionId,
                sessionTarget: postCompactionSessionTarget,
              }),
              sessionFile: postCompactionSessionFile,
              reason: "compaction",
              withSessionManagerRewriteLock: async (operation) =>
                await withOwnedSessionTranscriptWrites(rewriteContext, async () => {
                  rewriteContext.assertCommitAllowed();
                  return await operation();
                }),
              runtimeContext,
              runtimeSettings: contextEngineRuntimeSettings,
              config: params.config,
              contextEngineAgentId: params.contextEngineAgentId,
              assertActive: rewriteContext.assertCommitAllowed,
              abortSignal,
            });
          await runCompactionStage(params, maintain);
        }
        if (engineOwnsCompaction && result.ok && result.compacted && canContinue()) {
          await runCompactionStage(params, (signal) =>
            runPostCompactionSideEffects({
              config: params.config,
              sessionKey: params.sessionKey,
              sessionId: postCompactionSessionId,
              agentId: sessionAgentId,
              memoryAudience: preparedParams.memoryAudience,
              sandboxed: preparedParams.memorySandboxed,
              sessionFile: postCompactionSessionFile,
              assertActive: () => {
                signal?.throwIfAborted();
                assertCallerActive();
              },
            }),
          ).catch((error: unknown) => {
            if (!(error instanceof Error && error.message === "Compaction timed out")) {
              throw error;
            }
            log.warn("Post-compaction side effects timed out");
          });
        }
        if (result.ok && canContinue() && hookRunner?.hasHooks("after_compaction")) {
          await runHook("after_compaction", () =>
            hookRunner.runAfterCompaction(
              {
                messageCount: -1,
                compactedCount: result.compacted ? -1 : 0,
                tokenCount: result.result?.tokensAfter,
                sessionFile: postCompactionSessionFile,
                ...(postCompactionSessionId !== params.sessionId
                  ? { previousSessionId: params.sessionId }
                  : {}),
              },
              { ...hookCtx, sessionId: postCompactionSessionId },
            ),
          );
        }
        if (
          engineOwnsCompaction &&
          result.ok &&
          result.compacted &&
          canContinue() &&
          attemptNativeHarnessCompaction
        ) {
          try {
            const nativeCompactionOwner = { ...expected };
            secondaryNativeHarnessCompaction = await maybeCompactAgentHarnessSession(
              {
                ...preparedParams,
                sessionId: postCompactionSessionId,
                sessionFile: postCompactionSessionFile,
                sessionTarget: postCompactionSessionTarget,
                ...(successor.entry
                  ? { sessionEntry: projectExecutionSessionEntry(successor.entry) }
                  : {}),
                runtimeModel: effectiveRuntimeModel,
                contextEngine,
                contextTokenBudget,
                contextEngineRuntimeContext,
              },
              {
                nativeCompactionRequest: "after_context_engine",
                preparedModelRuntime,
                sourceAuthority: {
                  assertActive: () => {
                    assertCallerActive();
                    if (incognito) {
                      requireCompactionWriterEntry(
                        readCapturedSessionActorEntry(
                          incognito,
                          postCompactionSessionTarget.sessionKey,
                        ),
                        nativeCompactionOwner,
                      );
                    }
                  },
                  prepareDispatch: incognito
                    ? undefined
                    : async () => {
                        requireCompactionWriterEntry(
                          await readSessionEntryReadOnlyInWorker(
                            { ...postCompactionSessionTarget, readConsistency: "latest" },
                            assertCallerActive,
                          ),
                          nativeCompactionOwner,
                        );
                      },
                  operatorAuthority: host.sourceAuthority.operatorAuthority,
                },
              },
            );
            if (secondaryNativeHarnessCompaction && !secondaryNativeHarnessCompaction.ok) {
              log.warn(
                "secondary native harness compaction failed after context-engine compaction",
                {
                  reason: secondaryNativeHarnessCompaction.reason,
                },
              );
            }
          } catch (err) {
            secondaryNativeHarnessCompaction = buildCompactionFailureResult(
              formatErrorMessage(err),
            );
            log.warn("secondary native harness compaction threw after context-engine compaction", {
              errorMessage: formatErrorMessage(err),
            });
          }
        }
      } catch (error) {
        if (canContinue()) {
          throw error;
        }
      }
      const secondaryNativeDetailsKey =
        normalizeOptionalAgentRuntimeId(preparedHarnessRuntime) === "codex"
          ? "codexNativeCompaction"
          : "nativeHarnessCompaction";
      let details = result.result?.details;
      if (secondaryNativeHarnessCompaction) {
        details = {
          ...(isRecord(details)
            ? details
            : details === undefined
              ? {}
              : { contextEngine: details }),
          [secondaryNativeDetailsKey]: secondaryNativeHarnessCompaction,
        };
      }
      return {
        ok: result.ok,
        compacted: result.compacted,
        compactionKind: "context-engine",
        reason: result.reason,
        result: result.result
          ? {
              summary: result.result.summary ?? "",
              firstKeptEntryId: result.result.firstKeptEntryId ?? "",
              tokensBefore: result.result.tokensBefore,
              tokensAfter,
              details,
              ...(postCompactionSessionId !== params.sessionId
                ? { sessionId: postCompactionSessionId }
                : {}),
              ...(postCompactionSessionFile !== params.sessionFile
                ? { sessionFile: postCompactionSessionFile }
                : {}),
            }
          : undefined,
      };
    } finally {
      closed = true;
    }
  });
}
