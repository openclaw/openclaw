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
import type { CompactionSummaryRefusalMode } from "../compaction-summary-refusal.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { coerceToFailoverError, hasModelFallbackStop } from "../failover-error.js";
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
import { resolveCompactionTimeoutMs } from "./compaction-safety-timeout.js";
import {
  hydratePersistedCompactionSkillsSnapshot,
  type PreparedCompactEmbeddedAgentSessionParams,
} from "./direct-compaction-preparation.js";
import { compactEmbeddedAgentSessionDirectOnce } from "./direct-compaction.js";
import { log } from "./logger.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import { resolveSharedPluginRuntimeWorkspace } from "./run/prepared-runtime-context.js";
import type { EmbeddedAgentCompactResult, EmbeddedAgentMeta } from "./types.js";

export type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";

type Route = { provider: string; model: string };

export async function compactNativeCliSession(params: {
  replyOperation?: ReplyOperation;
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
  // The session pin names the model provider's credential (for example the auto-selected
  // "anthropic:default" API key). Reply turns convert it for the CLI child; compaction must too,
  // or the native session is compacted on the metered key instead of the backend's own login.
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
        forwardedAuthProfileId = await resolveCliExecutionAuthProfileId({
          cliExecutionProvider: runtime,
          authProfileProvider: params.compactParams.provider ?? DEFAULT_PROVIDER,
          config,
          agentDir,
          selected: {
            authProfileId: params.compactParams.authProfileId,
            authProfileIdSource: params.compactParams.authProfileIdSource,
          },
          sessionBinding: cliSessionBinding,
        });
      } catch (err) {
        if (err instanceof CliExecutionAuthProfileError) {
          // Never substitute another account; tell the user how to restore or switch it.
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
  // The successor ID can be durable before settlement replaces the parent's account.
  if (claudeBinding && (claudeBinding.forkNextResume || explicitClaudePin)) {
    const authEpoch = await resolveCliAuthEpoch({
      provider: runtime,
      agentDir,
      authProfileId: forwardedAuthProfileId,
    });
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
  // Native compaction is session maintenance: any member who may send can trigger it, and the
  // triggering turn may already have ended. Its control operation refuses OpenClaw tool calls,
  // so it runs as System work and lends no authority to whoever triggered it.
  const preparedRunAdmission = prepareSystemAgentRunAdmission(
    params.compactParams.config ?? {},
    runId,
    sessionAgentId,
    "agents.native-compaction",
  );
  let compactedMeta: EmbeddedAgentMeta | undefined;
  try {
    const runControlOperation = async (entry?: InternalSessionEntry) => {
      const target = params.compactParams.sessionTarget;
      const forkOnResume = cliSessionBinding?.forkNextResume === true;
      const skillsSnapshot = await hydratePersistedCompactionSkillsSnapshot(
        params.compactParams,
        sessionAgentId,
      );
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
              abortSignal: params.compactParams.abortSignal,
            })
          : {}),
        ...(cliSessionBinding ? { cliSessionBinding } : {}),
        ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
        ...(params.compactParams.sessionEntry
          ? { sessionEntry: params.compactParams.sessionEntry }
          : {}),
        contextWindow: params.compactParams.sessionEntry?.contextWindow,
        // Forward the turn's prompt inputs so the compact control op rebuilds
        // the same request prefix (system prompt, MCP, skills) and the provider
        // cache hits instead of rewriting history at cache-write price.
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
        // Queued execution retires the warm process before this control turn rewrites history.
        // Also join any resources retained by the control turn before reporting completion.
        cleanupCliLiveSessionOnRunEnd: true,
        allowEmptyAssistantReplyAsSilent: true,
        abortSignal: params.compactParams.abortSignal,
      });
      compactedMeta = result.meta.agentMeta;
      if (compactedMeta?.compactionCount === 0) {
        return; // The transcript was not rewritten; its checkpoint is still current.
      }
      if (entry && target?.storePath && target.sessionKey && compactedMeta?.cliSessionBinding) {
        await persistCliCompactionCheckpoint({
          agentId: sessionAgentId,
          provider: runtime,
          storePath: target.storePath,
          sessionKey: target.sessionKey,
          expectedSession: entry,
          binding: compactedMeta.cliSessionBinding,
          assertCommitAllowed: () => params.compactParams.abortSignal?.throwIfAborted(),
        });
      }
    };
    await (params.runControlOperation
      ? params.runControlOperation(runControlOperation)
      : runControlOperation());
  } catch (err) {
    const signal = params.compactParams.abortSignal;
    if (signal?.aborted && (isAbortError(err) || err === signal.reason)) {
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
  // Sizes come from the backend's own compaction record, when it reports one.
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
): string[] | undefined {
  if (params.modelSelectionLocked) {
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

/**
 * Core compaction logic without lane queueing.
 * Use this when already inside a session/global lane to avoid deadlocks.
 */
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
    // SQLite resolves storage identity; the request still owns thread routing.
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
  // Native control operations reuse the backend's existing authenticated session.
  // Run them before generic model preparation so subscription-only CLI sessions do
  // not incorrectly require an OpenClaw model API credential.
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
    // Compaction admits new work even when an engine restores a predecessor context.
    // Keep caller authority, but select metadata from the committed inventory.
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
              fallbacksOverride: seedCompaction
                ? []
                : resolveCompactionFallbacksOverride({ ...requestedParams, config }),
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
      // Fallback policy and every attempt consume the same generation as model/auth discovery.
      // A reload may have committed while session targeting was resolved above.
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
        if (
          seedCompaction ||
          params.config?.agents?.defaults?.compaction?.model?.trim() ||
          (
            resolveCompactionFallbacksOverride(params) ??
            resolveAgentModelFallbackValues(params.config?.agents?.defaults?.model)
          ).length === 0
        ) {
          return await compactEmbeddedAgentSessionDirectOnce(params);
        }
        const resolvedCompactionTarget = resolveEmbeddedCompactionTarget({
          config: params.config,
          provider: params.provider,
          modelId: params.model,
          authProfileId: params.authProfileId,
          modelSelectionLocked: params.modelSelectionLocked,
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
        const fallbacksOverride = resolveCompactionFallbacksOverride(params);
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
        // A refusal is one route's decision: arm one summary retry on the next distinct route.
        const refusalFallbackArmed = candidates.some(
          (candidate) =>
            resolvedPrimaryCandidate && !sameRoute(candidate, resolvedPrimaryCandidate),
        );
        let refusedRoute: (Route & { configuredFallbackProfileId?: string }) | undefined;
        const runCandidate = async (
          { provider, model }: Route,
          summaryRefusal: CompactionSummaryRefusalMode | undefined,
          configuredFallbackProfileId?: string,
        ) => {
          const isPrimaryCandidate =
            !configuredFallbackProfileId &&
            resolvedPrimaryCandidate !== undefined &&
            sameRoute({ provider, model }, resolvedPrimaryCandidate);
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
            // The primary attempt retains its already prepared atomic plan. An
            // actual fallback may change runtime/auth class and must rebuild it.
            runtimeAuthPlan: isPrimaryCandidate ? params.runtimeAuthPlan : undefined,
            runtimePlan: isPrimaryCandidate ? params.runtimePlan : undefined,
            summaryRefusal,
          });
        };
        const fallbackSessionKey =
          params.sandboxSessionKey ?? params.sessionKey ?? params.sessionId;
        const fallbackResult = await runWithModelFallback<EmbeddedAgentCompactResult>({
          ...fallbackContext,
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
            if (result.failure?.summaryRefused) {
              // Not a route failure: no cooldown, and the retry below owns the next route.
              return null;
            }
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
          run: async (provider, model, options) => {
            const configuredFallbackProfileId = options?.configuredFallbackProfileId;
            const result = await runCandidate(
              { provider, model },
              refusalFallbackArmed ? "defer" : undefined,
              configuredFallbackProfileId,
            );
            if (result.failure?.summaryRefused) {
              refusedRoute = { provider, model, configuredFallbackProfileId };
            }
            return result;
          },
        });
        const refused = refusedRoute;
        if (!refused) {
          return fallbackResult.result;
        }
        const refusedIndex = candidates.findIndex(
          (candidate) =>
            sameRoute(candidate, refused) &&
            candidate.configuredFallbackProfileId === refused.configuredFallbackProfileId,
        );
        const next = candidates
          .slice(refusedIndex + 1)
          .find((candidate) => !sameRoute(candidate, refused));
        if (next) {
          log.warn(
            `[compaction] summary refused by ${refused.provider}/${refused.model}; ` +
              `retrying the summary once on ${next.provider}/${next.model}`,
          );
          // Setup can throw (for example, a harness that rejects the fallback model). Nothing
          // was committed yet, so any non-terminal failure still owes the refusal floor.
          const retry = await runCandidate(
            next,
            "fallback",
            next.configuredFallbackProfileId,
          ).catch((error: unknown) => {
            if (params.abortSignal?.aborted || hasModelFallbackStop(error)) {
              throw error;
            }
            return buildCompactionFailureResult(formatErrorMessage(error));
          });
          if (retry.ok || params.abortSignal?.aborted) {
            return retry;
          }
          log.warn(
            `[compaction] fallback summary route ${next.provider}/${next.model} failed; ` +
              `committing the refusal floor: ${retry.reason ?? "unknown"}`,
          );
        }
        return await runCandidate(refused, "floor", refused.configuredFallbackProfileId);
      };
      return await preparedModelRuntimeLease.run(() =>
        withPluginRuntimeGenerationScope(preparedModelRuntime, () => {
          owner.captureContext();
          return compactPrepared();
        }),
      );
    } catch (err) {
      // Keep the failed route's provider facts; recovery retries only transient failures.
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
