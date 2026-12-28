import { resolveAgentModelFallbackValues } from "../../config/model-input.js";
import type { InternalSessionEntry } from "../../config/sessions.js";
import { projectExecutionSessionEntry } from "../../config/sessions/session-entry-projection.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { loadPluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import {
  runOutsidePluginRuntimeGenerationScope,
  withPluginRuntimeGenerationScope,
} from "../../plugins/runtime/generation-scope.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.lifecycle.js";
import { resolveSessionControllerOperationForSignal } from "../../sessions/session-controller.state.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveUserPath } from "../../utils.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveRunModelFallbacksOverride,
  resolveSessionAgentIds,
} from "../agent-scope.js";
import { CLI_AUTH_EPOCH_VERSION, resolveCliAuthEpoch } from "../cli-auth-epoch.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import {
  CliExecutionAuthProfileError,
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../cli-execution-auth.js";
import {
  buildCliSessionForkRunParams,
  persistCliCompactionCheckpoint,
} from "../cli-session-store.js";
import { resolveCliSessionAuthMismatch } from "../cli-session.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { coerceToFailoverError } from "../failover-error.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { isFallbackSummaryError } from "../model-fallback-attempt.js";
import { resolveModelCandidateChain } from "../model-fallback-candidates.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../model-selection-config.js";
import { acquireAgentRunPreparedModelRuntime } from "../prepared-model-runtime.js";
import { prepareAgentPromptProjects } from "../prompt-projects.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { buildProviderAuthRecoveryHint } from "../provider-auth-recovery-hint.js";
import {
  applyAgentRunSessionTargetIdentity,
  resolveAgentRunSessionTarget,
} from "../run-session-target.js";
import type { CompactionAppendPersistenceAsync } from "../sessions/session-compaction-persistence.js";
import { buildCompactionFailureResult, describeCompactionFailure } from "./compact-reasons.js";
import { runForegroundCompactionWork } from "./compact.foreground-work.js";
import type {
  CompactEmbeddedAgentSessionParams,
  CompactEmbeddedAgentSessionRuntimeParams,
} from "./compact.types.js";
import { resolveEmbeddedCompactionTarget } from "./compaction-runtime-context.js";
import { resolveCompactionRuntimeSelection } from "./compaction-runtime-preparation.js";
import {
  runCompactionStage,
  runCompactionWriteStage,
  resolveCompactionTimeoutMs,
} from "./compaction-safety-timeout.js";
import {
  hydratePersistedCompactionSkillsSnapshot,
  type PreparedCompactEmbeddedAgentSessionParams,
} from "./direct-compaction-preparation.js";
import { compactEmbeddedAgentSessionDirectOnce } from "./direct-compaction.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import { resolveSharedPluginRuntimeWorkspace } from "./run/prepared-runtime-context.js";
import type { EmbeddedAgentCompactResult, EmbeddedAgentMeta } from "./types.js";

export type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";

type Route = { provider: string; model: string };

export async function compactNativeCliSession(params: {
  replyOperation?: ReplyOperation;
  onCommitGranted?: () => void;
  onTranscriptCommitted?: () => void;
  runtime: string | undefined;
  compactParams: CompactEmbeddedAgentSessionParams;
  runControlOperation?: (run: (entry?: InternalSessionEntry) => Promise<void>) => Promise<void>;
}): Promise<EmbeddedAgentCompactResult | undefined> {
  const runtime = normalizeOptionalAgentRuntimeId(params.runtime);
  if (!runtime || params.compactParams.trigger !== "manual") {
    return undefined;
  }
  const backend = resolveCliBackendConfig(runtime, params.compactParams.config, {
    agentId: params.compactParams.agentId,
  });
  if (!backend?.ownsNativeCompaction) {
    return undefined;
  }
  const manualCompaction = backend.manualCompaction;
  if (!manualCompaction) {
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" owns compaction but does not support manual compaction.`,
    );
  }
  const cliSessionBinding = params.compactParams.cliSessionBinding;
  const cliSessionId = (cliSessionBinding?.sessionId ?? params.compactParams.cliSessionId)?.trim();
  if (!cliSessionId) {
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" cannot manually compact without a resumable native session.`,
    );
  }
  const { runCliAgent } = await import("../cli-runner.js");
  const runId = `${params.compactParams.runId ?? params.compactParams.sessionId}:native-compact`;
  const sessionAgentId = resolveSessionAgentIds({
    sessionKey: params.compactParams.sessionKey,
    config: params.compactParams.config,
    agentId: params.compactParams.agentId,
  }).sessionAgentId;
  const config = params.compactParams.config ?? {};
  const agentDir = params.compactParams.agentDir ?? resolveAgentDir(config, sessionAgentId);
  const claudeBinding = backend.id === "claude-cli" ? cliSessionBinding : undefined;
  const explicitClaudePin =
    claudeBinding && params.compactParams.authProfileIdSource !== "auto"
      ? params.compactParams.authProfileId
      : undefined;
  let forwardedAuthProfileId = cliSessionBinding?.authProfileId;
  if ((!forwardedAuthProfileId || explicitClaudePin) && params.compactParams.authProfileId) {
    if (
      cliBackendAcceptsAuthProfileForwarding({
        provider: runtime,
        config,
        agentId: params.compactParams.agentId,
      })
    ) {
      try {
        forwardedAuthProfileId = await runCompactionStage(params.compactParams, () =>
          resolveCliExecutionAuthProfileId({
            cliExecutionProvider: runtime,
            authProfileProvider: params.compactParams.provider ?? DEFAULT_PROVIDER,
            config,
            agentDir,
            selected: {
              authProfileId: params.compactParams.authProfileId,
              authProfileIdSource: params.compactParams.authProfileIdSource,
            },
            sessionBinding: cliSessionBinding,
          }),
        );
      } catch (err) {
        if (err instanceof CliExecutionAuthProfileError) {
          const recovery = buildProviderAuthRecoveryHint({
            provider: params.compactParams.provider ?? DEFAULT_PROVIDER,
            config,
            workspaceDir: params.compactParams.workspaceDir,
          });
          return buildCompactionFailureResult(
            `CLI backend "${runtime}" cannot compact with the selected account: ${err.message} ${recovery} Or select an available account with /model, then run /compact again.`,
          );
        }
        throw err;
      }
    } else {
      forwardedAuthProfileId = params.compactParams.authProfileId;
    }
  }
  if (claudeBinding && (claudeBinding.forkNextResume || explicitClaudePin)) {
    const authEpoch = await runCompactionStage(params.compactParams, () =>
      resolveCliAuthEpoch({
        provider: runtime,
        agentDir,
        authProfileId: forwardedAuthProfileId,
      }),
    );
    if (
      resolveCliSessionAuthMismatch({
        binding: claudeBinding,
        authProfileId: forwardedAuthProfileId,
        authEpoch,
        authEpochVersion: CLI_AUTH_EPOCH_VERSION,
      })
    ) {
      return buildCompactionFailureResult(
        claudeBinding.forkNextResume
          ? "This fork uses a different Claude account from its parent. Send a message in this fork first, then run /compact again."
          : "This Claude session belongs to a different account. Send a message with the selected account first, then run /compact again.",
      );
    }
  }
  const preparedRunAdmission = prepareSystemAgentRunAdmission(
    params.compactParams.config ?? {},
    runId,
    sessionAgentId,
    "agents.native-compaction",
  );
  let compactedMeta: EmbeddedAgentMeta | undefined;
  try {
    const dispatch = async (
      entry: InternalSessionEntry | undefined,
      abortSignal: AbortSignal | undefined,
      observer: Pick<
        Parameters<typeof persistCliCompactionCheckpoint>[0],
        "onCommitGranted" | "onCommitted"
      >,
    ) => {
      const target = params.compactParams.sessionTarget;
      const forkOnResume = cliSessionBinding?.forkNextResume === true;
      const skillsSnapshot = await hydratePersistedCompactionSkillsSnapshot(
        params.compactParams,
        sessionAgentId,
      );
      abortSignal?.throwIfAborted();
      const result = await runCliAgent({
        replyOperation: params.replyOperation,
        preparedRunAdmission,
        sessionId: params.compactParams.sessionId,
        sessionKey: params.compactParams.sessionKey,
        sessionFile: params.compactParams.sessionFile,
        agentId: params.compactParams.agentId,
        workspaceDir: params.compactParams.workspaceDir,
        cwd: params.compactParams.cwd,
        agentDir: params.compactParams.agentDir,
        config: params.compactParams.config,
        prompt: manualCompaction.buildPrompt(params.compactParams.customInstructions),
        provider: runtime,
        modelProvider: params.compactParams.provider,
        model: params.compactParams.model,
        thinkLevel: params.compactParams.thinkLevel,
        timeoutMs: resolveCompactionTimeoutMs(params.compactParams.config),
        runId,
        cliSessionId,
        forkCliSessionOnResume: forkOnResume,
        ...(forkOnResume && target?.storePath && target.sessionKey
          ? buildCliSessionForkRunParams({
              agentId: sessionAgentId,
              provider: runtime,
              sessionKey: target.sessionKey,
              storePath: target.storePath,
              expectedSession: entry,
              expectedCliSessionId: cliSessionId,
              abortSignal,
            })
          : {}),
        ...(cliSessionBinding ? { cliSessionBinding } : {}),
        ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
        ...(params.compactParams.sessionEntry
          ? { sessionEntry: params.compactParams.sessionEntry }
          : {}),
        contextWindow: params.compactParams.sessionEntry?.contextWindow,
        chatType: params.compactParams.chatType,
        agentAccountId: params.compactParams.agentAccountId,
        conversationToolPolicy: params.compactParams.conversationToolPolicy,
        messageChannel: params.compactParams.messageChannel,
        messageProvider: params.compactParams.messageProvider,
        skillsSnapshot,
        toolOverrides: params.compactParams.toolOverrides,
        ownerNumbers: params.compactParams.ownerNumbers,
        sourceReplyDeliveryMode: params.compactParams.sourceReplyDeliveryMode,
        extraSystemPrompt: params.compactParams.extraSystemPrompt,
        bootstrapWorkspaceDir: params.compactParams.bootstrapWorkspaceDir,
        trigger: "manual",
        controlOperation: "compact",
        disableCliLiveSession: true,
        cleanupCliLiveSessionOnRunEnd: true,
        allowEmptyAssistantReplyAsSilent: true,
        abortSignal,
      });
      abortSignal?.throwIfAborted();
      compactedMeta = result.meta.agentMeta;
      if (compactedMeta?.compactionCount === 0) {
        return;
      }
      if (entry && target?.storePath && target.sessionKey && compactedMeta?.cliSessionBinding) {
        await persistCliCompactionCheckpoint({
          ...observer,
          agentId: sessionAgentId,
          provider: runtime,
          storePath: target.storePath,
          sessionKey: target.sessionKey,
          expectedSession: entry,
          binding: compactedMeta.cliSessionBinding,
          assertCommitAllowed: () => abortSignal?.throwIfAborted(),
        });
      }
    };
    const runControlOperation = (entry?: InternalSessionEntry) =>
      runCompactionWriteStage<void>(
        params.compactParams,
        (signal, observer) => dispatch(entry, signal, observer),
        {
          onCommitGranted: params.onCommitGranted,
          onCommitted: params.onTranscriptCommitted,
        },
      );
    await (params.runControlOperation
      ? params.runControlOperation(runControlOperation)
      : runControlOperation());
  } catch (err) {
    const signal = params.compactParams.abortSignal;
    if (
      (signal?.aborted && (isAbortError(err) || err === signal.reason)) ||
      (err instanceof Error && err.message === "Compaction timed out")
    ) {
      throw err;
    }
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" failed to compact its native session: ${formatErrorMessage(err)}`,
    );
  } finally {
    preparedRunAdmission.close();
  }
  if (compactedMeta?.compactionCount === 0) {
    return { ok: true, compacted: false, reason: compactedMeta.compactionSkipReason };
  }
  const tokensBefore = compactedMeta?.compactionTokensBefore;
  return {
    ok: true,
    compacted: true,
    reason: `CLI backend "${runtime}" compacted its native session.`,
    ...(tokensBefore !== undefined
      ? { result: { tokensBefore, tokensAfter: compactedMeta?.compactionTokensAfter } }
      : {}),
  };
}

function resolveCompactionFallbacksOverride(
  params: CompactEmbeddedAgentSessionParams,
  seedCompaction: CompactionAppendPersistenceAsync | undefined,
): string[] | undefined {
  if (seedCompaction || params.modelSelectionLocked) {
    return [];
  }
  return (
    params.modelFallbacksOverride ??
    resolveRunModelFallbacksOverride({
      cfg: params.config,
      sessionKey: params.sessionKey,
    })
  );
}

export async function compactEmbeddedAgentSessionDirect(
  paramsInput: CompactEmbeddedAgentSessionRuntimeParams,
  seedCompaction?: CompactionAppendPersistenceAsync,
): Promise<EmbeddedAgentCompactResult> {
  const paramsBase = applyAgentRunSessionTargetIdentity(paramsInput);
  const parentSignal = getAsyncWorkSignal();
  const accountingRecorder = readCompactionAccountingRecorder(
    paramsBase.contextEngineRuntimeContext,
  );
  const memoryTranscript = accountingRecorder?.memoryTranscript;
  const preparedSession = accountingRecorder?.preparedSession;
  memoryTranscript?.assertActive();
  const runSessionTarget =
    memoryTranscript?.sessionTarget ??
    preparedSession?.sessionTarget ??
    (await resolveAgentRunSessionTarget({
      ...paramsBase,
      missingSessionKey: "resolve-existing",
    }));
  const assertReadCurrent = () => {
    parentSignal?.throwIfAborted();
    paramsBase.abortSignal?.throwIfAborted();
    memoryTranscript?.assertActive();
  };
  const entry =
    preparedSession?.entry ??
    (await readSessionEntryReadOnlyInWorker(
      { ...runSessionTarget, readConsistency: "latest" },
      assertReadCurrent,
    ));
  assertReadCurrent();
  const lockedHarnessRuntime = resolveSessionPinnedHarnessId(entry);
  const requestedParams: CompactEmbeddedAgentSessionRuntimeParams & { sessionFile: string } = {
    ...paramsBase,
    pluginExecutionAuthority:
      accountingRecorder?.operatorAuthority ?? paramsBase.pluginExecutionAuthority,
    sessionEntry: entry ? projectExecutionSessionEntry(entry) : undefined,
    agentHarnessId: lockedHarnessRuntime ?? paramsBase.agentHarnessId,
    modelSelectionLocked: entry?.modelSelectionLocked ?? paramsBase.modelSelectionLocked,
    agentId: runSessionTarget.agentId,
    sessionId: runSessionTarget.sessionId,
    sessionKey: runSessionTarget.sessionKey,
    sessionTarget: {
      agentId: runSessionTarget.agentId,
      sessionId: runSessionTarget.sessionId,
      sessionKey: runSessionTarget.sessionKey,
      storePath: runSessionTarget.storePath,
      ...(paramsBase.sessionTarget?.threadId !== undefined
        ? { threadId: paramsBase.sessionTarget.threadId }
        : {}),
    },
    sessionFile: runSessionTarget.sessionKey,
  };
  const requestedAgentIds = resolveSessionAgentIds({
    sessionKey: requestedParams.sessionKey,
    config: requestedParams.config,
    agentId: requestedParams.agentId,
  });
  const requestedAgentDir =
    requestedParams.agentDir ??
    resolveAgentDir(requestedParams.config ?? {}, requestedAgentIds.sessionAgentId);
  const requestedWorkspaceDir = resolveUserPath(requestedParams.workspaceDir);
  const canonicalWorkspaceDir = resolveUserPath(
    resolveAgentWorkspaceDir(requestedParams.config ?? {}, requestedAgentIds.sessionAgentId),
  );
  const runtimeSelection = resolveCompactionRuntimeSelection({
    ...requestedParams,
    modelId: requestedParams.model,
    boundHarnessRuntime: requestedParams.agentHarnessId,
    preparedRuntimePlan: requestedParams.runtimePlan,
  });
  const nativeCliResult = await compactNativeCliSession({
    replyOperation:
      resolveSessionControllerOperationForSignal(paramsInput.abortSignal) ??
      getCurrentSessionControllerOwner(),
    runtime: runtimeSelection.selectedHarnessRuntime,
    runControlOperation: (run) => run(entry),
    compactParams: {
      ...requestedParams,
      agentDir: requestedAgentDir,
      workspaceDir: requestedWorkspaceDir,
    },
  });
  if (nativeCliResult) {
    return nativeCliResult;
  }
  if (lockedHarnessRuntime && lockedHarnessRuntime !== "openclaw" && !seedCompaction) {
    return buildCompactionFailureResult(
      `Model selection is locked to native agent harness "${lockedHarnessRuntime}"; generic compaction is unavailable.`,
      { reason: "model_selection_locked" },
    );
  }
  const sharedRuntimeWorkspace = resolveSharedPluginRuntimeWorkspace(
    {
      ...requestedParams,
      workspaceDir: requestedWorkspaceDir,
      agentId: requestedAgentIds.sessionAgentId,
      isCanonicalWorkspace: requestedWorkspaceDir === canonicalWorkspaceDir,
    },
    () =>
      loadPluginMetadataSnapshot({
        config: requestedParams.config ?? {},
        workspaceDir: requestedWorkspaceDir,
        env: process.env,
      }),
  );
  return await runForegroundCompactionWork(async (owner) => {
    const preparedModelRuntimeLease = await runOutsidePluginRuntimeGenerationScope(() =>
      acquireAgentRunPreparedModelRuntime(
        {
          config: requestedParams.config ?? {},
          agentId: requestedAgentIds.sessionAgentId,
          agentDir: requestedAgentDir,
          workspaceDir: sharedRuntimeWorkspace?.workspaceDir ?? requestedWorkspaceDir,
          preserveWorkspaceDirOnRefresh:
            !sharedRuntimeWorkspace && requestedWorkspaceDir !== canonicalWorkspaceDir,
          ...(requestedParams.allowGatewaySubagentBinding
            ? { allowGatewaySubagentBinding: true }
            : {}),
        },
        {
          abortSignal: requestedParams.abortSignal,
          deriveRuntimePluginSelections: ({ config, metadataSnapshot }) => {
            const selected = resolveCompactionRuntimeSelection({
              ...requestedParams,
              config,
              modelId: requestedParams.model,
              boundHarnessRuntime: requestedParams.agentHarnessId,
              preparedRuntimePlan: requestedParams.runtimePlan,
              manifestPlugins: metadataSnapshot,
              allowPluginNormalization: false,
            });
            const pluginPlanCandidates = resolveModelCandidateChain({
              cfg: config,
              agentId: requestedAgentIds.sessionAgentId,
              manifestPlugins: metadataSnapshot,
              allowPluginNormalization: false,
              provider: selected.provider,
              model: selected.modelId,
              requestedRouteResolution: "resolved",
              fallbacksOverride: resolveCompactionFallbacksOverride(
                { ...requestedParams, config },
                seedCompaction,
              ),
            });
            return [
              {
                provider: selected.provider,
                modelId: selected.modelId,
                ...(selected.selectedHarnessRuntime
                  ? { runtime: selected.selectedHarnessRuntime }
                  : {}),
                agentId: requestedAgentIds.sessionAgentId,
              },
              ...pluginPlanCandidates
                .filter(
                  (candidate) =>
                    candidate.provider !== selected.provider ||
                    candidate.model !== selected.modelId,
                )
                .map((candidate) => ({
                  provider: candidate.provider,
                  modelId: candidate.model,
                  agentId: requestedAgentIds.sessionAgentId,
                })),
            ];
          },
        },
      ),
    );
    owner.adoptLease(preparedModelRuntimeLease);
    try {
      const preparedModelRuntimeOwnerSnapshot = preparedModelRuntimeLease.snapshot;
      const preparedConfig = preparedModelRuntimeOwnerSnapshot.config;
      const preparedWorkspaceDir = sharedRuntimeWorkspace
        ? requestedWorkspaceDir
        : (preparedModelRuntimeOwnerSnapshot.workspaceDir ?? requestedWorkspaceDir);
      const projects = await prepareAgentPromptProjects({
        config: preparedConfig,
        workspaceDir: preparedWorkspaceDir,
        cwd: requestedParams.cwd,
        sessionId: requestedParams.sessionId,
      });
      const preparedModelRuntime = Object.freeze({
        ...preparedModelRuntimeOwnerSnapshot,
        config: preparedConfig,
        ...projects,
      });
      const params: PreparedCompactEmbeddedAgentSessionParams = {
        ...requestedParams,
        config: preparedConfig,
        agentId: preparedModelRuntime.agentId ?? requestedAgentIds.sessionAgentId,
        agentDir: preparedModelRuntime.agentDir,
        workspaceDir: preparedWorkspaceDir,
        preparedModelRuntime,
        seedCompaction,
      };
      const compactPrepared = async () => {
        const fallbacksOverride = resolveCompactionFallbacksOverride(params, seedCompaction);
        const fallbacks =
          fallbacksOverride ??
          resolveAgentModelFallbackValues(params.config?.agents?.defaults?.model);
        const primaryFailure = accountingRecorder?.primaryFailure;
        if (fallbacks.length === 0) {
          if (primaryFailure) {
            throw primaryFailure;
          }
          return await compactEmbeddedAgentSessionDirectOnce(params);
        }
        const resolvedCompactionTarget = resolveEmbeddedCompactionTarget({
          provider: params.provider,
          modelId: params.model,
          authProfileId: params.authProfileId,
        });
        const primaryProvider = resolvedCompactionTarget.provider;
        const primaryModel = resolvedCompactionTarget.model;
        if (!primaryProvider || !primaryModel) {
          throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
        }
        const requestedPrimaryProvider = params.provider?.trim() || DEFAULT_PROVIDER;
        const resolveAuthProvider = (provider: string) =>
          resolveProviderIdForAuth(provider, {
            config: params.config,
            metadataSnapshot: preparedModelRuntime.metadataSnapshot,
          });
        const primaryAuthProviders = new Set(
          [primaryProvider, requestedPrimaryProvider].map(resolveAuthProvider),
        );
        const fallbackAgentId = resolveSessionAgentIds({
          sessionKey: params.sandboxSessionKey ?? params.sessionKey,
          config: params.config,
          agentId: params.sandboxAgentId ?? params.agentId,
        }).sessionAgentId;
        const fallbackContext = {
          cfg: params.config,
          agentId: fallbackAgentId,
          manifestPlugins: preparedModelRuntime.metadataSnapshot,
          provider: primaryProvider,
          model: primaryModel,
          requestedRouteResolution: "resolved" as const,
          fallbacksOverride,
        };
        const candidates = resolveModelCandidateChain(fallbackContext);
        const resolvedPrimaryCandidate = candidates[0];
        const sameRoute = (left: Route, right: Route) =>
          left.provider === right.provider && left.model === right.model;
        const runCandidate = async (
          { provider, model }: Route,
          configuredFallbackProfileId?: string,
        ) => {
          const isPrimaryCandidate =
            !configuredFallbackProfileId &&
            resolvedPrimaryCandidate !== undefined &&
            sameRoute({ provider, model }, resolvedPrimaryCandidate);
          if (isPrimaryCandidate && primaryFailure) {
            throw primaryFailure;
          }
          const preservesPrimaryAuth =
            (!configuredFallbackProfileId || params.authProfileIdSource === "user") &&
            (isPrimaryCandidate || primaryAuthProviders.has(resolveAuthProvider(provider)));
          const authProfileId = preservesPrimaryAuth
            ? params.authProfileId
            : configuredFallbackProfileId;
          return await compactEmbeddedAgentSessionDirectOnce({
            ...params,
            provider,
            model,
            agentHarnessId: isPrimaryCandidate ? params.agentHarnessId : undefined,
            requestedRouteResolution: isPrimaryCandidate ? undefined : "resolved",
            authProfileId,
            authProfileIdSource: preservesPrimaryAuth
              ? params.authProfileIdSource
              : configuredFallbackProfileId
                ? "user"
                : undefined,
            runtimeAuthPlan: isPrimaryCandidate ? params.runtimeAuthPlan : undefined,
            runtimePlan: isPrimaryCandidate ? params.runtimePlan : undefined,
          });
        };
        const fallbackSessionKey =
          params.sandboxSessionKey ?? params.sessionKey ?? params.sessionId;
        const fallbackResult = await runWithModelFallback<EmbeddedAgentCompactResult>({
          ...fallbackContext,
          ...(primaryFailure ? { operatorAuthority: params.pluginExecutionAuthority } : {}),
          runId: params.runId ?? params.sessionId,
          agentDir: params.agentDir,
          sessionId: params.sessionId,
          sessionKey: fallbackSessionKey,
          userLockedAuthProfileId:
            params.authProfileIdSource === "user" ? params.authProfileId : undefined,
          abortSignal: params.abortSignal,
          prepareAgentHarnessRuntime: async ({ provider, model, agentHarnessRuntimeOverride }) => {
            await ensureSelectedAgentHarnessPlugin({
              config: params.config,
              provider,
              modelId: model,
              agentId: fallbackAgentId,
              sessionKey: fallbackSessionKey,
              agentHarnessRuntimeOverride,
              workspaceDir: params.workspaceDir,
              pluginRegistry: preparedModelRuntime.pluginRegistry!,
            });
          },
          classifyResult: ({ result, provider, model }) => {
            const reason = result.ok ? undefined : result.reason?.trim();
            if (!reason) {
              return null;
            }
            const failureError = Object.assign(new Error(result.failure?.rawError ?? reason), {
              status: result.failure?.status,
              code: result.failure?.code,
            });
            const failoverError = coerceToFailoverError(failureError, { provider, model });
            return failoverError ? { error: failoverError } : null;
          },
          run: async (provider, model, options) =>
            await runCandidate({ provider, model }, options?.configuredFallbackProfileId),
        });
        return fallbackResult.result;
      };
      return await preparedModelRuntimeLease.run(() =>
        withPluginRuntimeGenerationScope(preparedModelRuntime, () => {
          owner.captureContext();
          return compactPrepared();
        }),
      );
    } catch (err) {
      const failure = describeCompactionFailure(err);
      return buildCompactionFailureResult(
        isFallbackSummaryError(err) ? err.message : formatErrorMessage(err),
        failure.reason
          ? {
              reason: failure.reason,
              status: failure.status,
              code: failure.code,
              rawError: failure.rawError ?? failure.message,
            }
          : undefined,
      );
    }
  }, requestedParams.abortSignal);
}
