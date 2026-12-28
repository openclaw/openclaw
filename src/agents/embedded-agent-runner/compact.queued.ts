import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { projectExecutionSessionEntry } from "../../config/sessions/session-entry-projection.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import {
  evaluateContextEngineHostSupport,
  OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
} from "../../context-engine/host-compat.js";
import { ensureContextEnginesInitialized } from "../../context-engine/init.js";
import {
  resolveContextEngine,
  resolveContextEngineOwnerPluginId,
} from "../../context-engine/registry.js";
import { buildContextEngineRuntimeSettings } from "../../context-engine/runtime-settings.js";
import type { ContextEngineRuntimeContext } from "../../context-engine/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import {
  runOutsidePluginRuntimeGenerationScope,
  withPluginRuntimeGenerationScope,
} from "../../plugins/runtime/generation-scope.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  captureSessionTarget,
  getCurrentSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import {
  resolveSessionControllerOperationForSignal,
  getSessionControllerOperation,
  getSessionControllerEntryForOperation,
} from "../../sessions/session-controller.state.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { resolveUserPath } from "../../utils.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { isRecoverableNativeHarnessBindingFailure } from "../harness/compaction-recovery.js";
import { maybeCompactAgentHarnessSession } from "../harness/compaction.js";
import { retainAgentHarnessCompactionSource } from "../harness/host-source-authority.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { acquireAgentRunPreparedModelRuntime } from "../prepared-model-runtime.js";
import { resolveAgentRunSessionTarget } from "../run-session-target.js";
import { materializePreparedRuntimeModel } from "../runtime-plan/materialize-model.js";
import type { SandboxContext } from "../sandbox/types.js";
import { beginForegroundSessionMaintenance } from "../session-maintenance/coordinator.js";
import { prepareSessionPlacementSandbox } from "../session-placement-admission.js";
import { buildCompactionFailureResult } from "./compact-reasons.js";
import {
  runForegroundCompactionWork,
  withQueuedCompactionTurn,
} from "./compact.foreground-work.js";
import { compactNativeCliSession } from "./compact.js";
import { attachManualCompactionRun } from "./compact.manual-run.js";
import {
  createQueuedCompactionAbortedResult,
  projectQueuedCompactionSessionTarget,
  executeQueuedContextEngineCompaction,
  runPrimaryNativeCompactionInLanes,
  withQueuedCompactionCancellationResult,
} from "./compact.queued-execution.js";
import type {
  CompactEmbeddedAgentSessionParams,
  QueuedCompactionHostOptions,
} from "./compact.types.js";
import {
  buildEmbeddedCompactionRuntimeContext,
  resolveCompactionContextTokenBudget,
} from "./compaction-runtime-context.js";
import {
  prepareCompactionHarnessAuth,
  resolveCompactionRuntimeSelection,
} from "./compaction-runtime-preparation.js";
import { runCompactionStage } from "./compaction-safety-timeout.js";
import type { acceptCompactionSuccessor } from "./compaction-successor.js";
import { resolveContextEngineCapabilities } from "./context-engine-capabilities.js";
import { log } from "./logger.js";
import { resolveTieredModel } from "./model-resolution.js";
import { resolveModelAsync } from "./model.js";
import type { EmbeddedAgentCompactResult } from "./types.js";

type QueuedCompactionParams = CompactEmbeddedAgentSessionParams & {
  sessionTarget: SessionTranscriptRuntimeTarget;
  sandbox?: SandboxContext | null;
};

function lockedCompactionRuntimeFailure(runtime?: string): EmbeddedAgentCompactResult {
  return buildCompactionFailureResult(
    runtime
      ? `Model selection is locked to native agent harness "${runtime}", but native compaction is unavailable.`
      : "Model selection is locked but the persisted agent harness is unavailable.",
    { reason: "model_selection_locked" },
  );
}

const manualCompactionActiveRunFailure = (): EmbeddedAgentCompactResult => ({
  ok: false,
  compacted: false,
  reason: "manual compaction unavailable while another embedded run is active",
  failure: { reason: "active_run" },
});

function assertQueuedCompactionPreparationActive(
  params: CompactEmbeddedAgentSessionParams,
  host: QueuedCompactionHostOptions,
): void {
  params.abortSignal?.throwIfAborted();
  host.assertActive?.();
}

export async function compactQueuedEmbeddedAgentSession(
  input: CompactEmbeddedAgentSessionParams,
  options: QueuedCompactionHostOptions,
): Promise<EmbeddedAgentCompactResult> {
  const ambient = getCurrentSessionControllerOwner();
  const sourceOperation =
    options.replyOperation ??
    resolveSessionControllerOperationForSignal(input.abortSignal) ??
    (ambient && ambient.key === input.sessionKey && ambient.hasOwnedSessionId(input.sessionId)
      ? ambient
      : undefined);
  return await runWithAsyncWorkResources(async (onAcquired) => {
    const releaseSource = retainAgentHarnessCompactionSource(options.sourceAuthority);
    onAcquired({ release: releaseSource, releaseBeforeResultWhenIdle: true });
    const sourceAuthority = options.sourceAuthority;
    const assertHostActive = options.assertActive;
    const host = {
      ...options,
      assertActive: composeSessionSourceAssertion([assertHostActive, sourceAuthority.assertActive]),
    };
    const signals = [input.abortSignal, sourceAuthority.operatorAuthority?.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const params = {
      ...input,
      ...(signals.length > 0 ? { abortSignal: AbortSignal.any(signals) } : {}),
    };
    const contextEngineAgentId =
      normalizeOptionalString(params.contextEngineAgentId) ??
      normalizeOptionalString(params.agentId);
    const contextEngineSessionKey =
      normalizeOptionalString(params.sessionKey) ??
      normalizeOptionalString(params.sessionTarget?.sessionKey);
    const runtimeTarget =
      host.preparedSession?.sessionTarget ??
      (await runCompactionStage(params, () =>
        resolveAgentRunSessionTarget({
          ...params,
          missingSessionKey: "resolve-existing",
        }),
      ));
    const controllerStorePath = params.sessionTarget?.storePath ?? runtimeTarget.storePath;
    if (
      params.trigger === "manual" &&
      !sourceOperation &&
      getSessionControllerOperation(
        runtimeTarget.sessionKey,
        captureSessionTarget({
          storeScope: controllerStorePath,
          sessionKey: runtimeTarget.sessionKey,
          agentId: runtimeTarget.agentId,
          incarnation: runtimeTarget.sessionId,
        }),
      )
    ) {
      return manualCompactionActiveRunFailure();
    }
    return await withQueuedCompactionCancellationResult(params, () =>
      withQueuedCompactionTurn(
        {
          ...runtimeTarget,
          storePath: controllerStorePath,
          replyOperation: sourceOperation,
          abortSignal: params.abortSignal,
          requester: options.requester,
        },
        async (operation, operationSignal, onSettled) => {
          host.replyOperation = operation;
          host.onCommitGranted = () => {
            options.onCommitGranted?.();
            if (!sourceOperation) {
              operation?.freezeAbort();
            }
          };
          host.onTranscriptCommitted = () => {
            options.onTranscriptCommitted?.();
            if (!sourceOperation) {
              operation?.freezeAbort();
            }
          };
          const onCommitted = host.onCommitted;
          host.onCommitted = (accepted) => {
            operation?.updateSessionId(accepted.sessionId);
            host.onTranscriptCommitted?.();
            onCommitted?.(accepted);
          };
          const turn = {
            ...params,
            abortSignal: params.abortSignal
              ? AbortSignal.any([operationSignal, params.abortSignal])
              : operationSignal,
          };
          const releaseForeground =
            params.trigger === "manual"
              ? await runCompactionStage(
                  turn,
                  (signal) => beginForegroundSessionMaintenance(runtimeTarget.sessionKey, signal),
                  (release) => release(),
                )
              : undefined;
          if (releaseForeground) {
            onSettled(releaseForeground);
          }
          const entry =
            host.preparedSession?.entry ??
            (await runCompactionStage(turn, () =>
              readSessionEntryReadOnlyInWorker(
                { ...runtimeTarget, readConsistency: "latest" },
                () => {
                  operationSignal.throwIfAborted();
                  assertQueuedCompactionPreparationActive(params, host);
                },
              ),
            ));
          operationSignal.throwIfAborted();
          assertQueuedCompactionPreparationActive(params, host);
          const expectedEntry = {
            sessionId: runtimeTarget.sessionId,
            lifecycleRevision: entry?.lifecycleRevision,
            activeWriterRunId: entry?.activeWriterRunId,
          };
          const resolvedParams = {
            ...turn,
            sessionEntry: entry ? projectExecutionSessionEntry(entry) : undefined,
            agentHarnessId: resolveSessionPinnedHarnessId(entry) ?? params.agentHarnessId,
            modelSelectionLocked: entry?.modelSelectionLocked ?? params.modelSelectionLocked,
            agentId: runtimeTarget.agentId,
            sessionId: runtimeTarget.sessionId,
            sessionKey: runtimeTarget.sessionKey,
            sessionTarget: runtimeTarget,
            sessionFile: runtimeTarget.sessionKey,
            spawnedBy: normalizeOptionalString(params.spawnedBy) ?? entry?.spawnedBy,
            contextEngineAgentId,
          };
          let activeParams = resolvedParams;
          if (resolvedParams.trigger === "manual") {
            const attachment = operation
              ? getSessionControllerEntryForOperation(operation).attachment
              : undefined;
            if (attachment && "handle" in attachment) {
              return manualCompactionActiveRunFailure();
            }
            activeParams = {
              ...resolvedParams,
              abortSignal: attachManualCompactionRun(resolvedParams, operation, onSettled),
            };
          }
          const run = () =>
            compactEmbeddedAgentSessionImpl(
              activeParams,
              expectedEntry,
              host,
              contextEngineSessionKey,
            );
          return await withQueuedCompactionCancellationResult(activeParams, () =>
            activeParams.compactionDeadlineAt === undefined ? run() : runOutsideAsyncWorkScope(run),
          );
        },
      ),
    );
  });
}

async function compactEmbeddedAgentSessionImpl(
  inputParams: QueuedCompactionParams,
  expectedEntry: Parameters<typeof acceptCompactionSuccessor>[0]["expectedEntry"],
  sourceHost: QueuedCompactionHostOptions,
  contextEngineSessionKey?: string,
): Promise<EmbeddedAgentCompactResult> {
  return await runForegroundCompactionWork(async (owner) => {
    if (inputParams.abortSignal?.aborted) {
      return createQueuedCompactionAbortedResult();
    }
    sourceHost.assertActive?.();
    const runtimeTarget = inputParams.sessionTarget;
    const agentIds = resolveSessionAgentIds({
      sessionKey: runtimeTarget.sessionKey,
      config: inputParams.config,
      agentId: runtimeTarget.agentId,
    });
    const initialAgentDir =
      inputParams.agentDir ?? resolveAgentDir(inputParams.config ?? {}, agentIds.sessionAgentId);
    const resolvedWorkspaceDir = resolveUserPath(inputParams.workspaceDir);
    using placement =
      inputParams.sandbox === undefined
        ? await runCompactionStage(
            inputParams,
            () =>
              prepareSessionPlacementSandbox({
                agentId: runtimeTarget.agentId,
                config: inputParams.config,
                sessionId: runtimeTarget.sessionId,
                sessionKey: runtimeTarget.sessionKey,
                workspaceDir: resolvedWorkspaceDir,
              }),
            (late) => late?.[Symbol.dispose](),
          )
        : null;
    const assertActive = composeSessionSourceAssertion(
      [sourceHost.assertActive],
      (assertSource) => {
        assertSource();
        placement?.assertCurrent();
      },
    );
    const host = {
      ...sourceHost,
      assertActive,
      sourceAuthority: {
        ...sourceHost.sourceAuthority,
        assertActive: composeSessionSourceAssertion([
          sourceHost.sourceAuthority.assertActive,
          assertActive,
        ]),
      },
    };
    const placementSandbox = placement?.sandbox;
    assertQueuedCompactionPreparationActive(inputParams, host);
    const requestedSelection = {
      ...inputParams,
      modelId: inputParams.model,
      boundHarnessRuntime: inputParams.agentHarnessId,
      preparedRuntimePlan: inputParams.runtimePlan,
      selectedHarnessRuntime: resolveSessionPinnedHarnessId(inputParams.sessionEntry),
    };
    const runtimeSelection = resolveCompactionRuntimeSelection(requestedSelection);
    const nativeCliResult = await compactNativeCliSession({
      runtime: runtimeSelection.selectedHarnessRuntime,
      onCommitGranted: host.onCommitGranted,
      onTranscriptCommitted: host.onTranscriptCommitted,
      replyOperation: host.replyOperation,
      compactParams: {
        ...inputParams,
        agentDir: initialAgentDir,
        workspaceDir: resolvedWorkspaceDir,
      },
      runControlOperation: (run) =>
        runPrimaryNativeCompactionInLanes(inputParams, expectedEntry, host, run),
    });
    if (nativeCliResult) {
      return nativeCliResult;
    }
    assertQueuedCompactionPreparationActive(inputParams, host);
    const lease = await runCompactionStage(
      inputParams,
      (signal) =>
        runOutsidePluginRuntimeGenerationScope(() =>
          acquireAgentRunPreparedModelRuntime(
            {
              config: inputParams.config ?? {},
              agentId: agentIds.sessionAgentId,
              agentDir: initialAgentDir,
              workspaceDir: resolvedWorkspaceDir,
              ...(inputParams.allowGatewaySubagentBinding
                ? { allowGatewaySubagentBinding: true }
                : {}),
            },
            {
              abortSignal: signal,
              deriveRuntimePluginSelections: ({ config, metadataSnapshot }) => {
                const selected = resolveCompactionRuntimeSelection({
                  ...requestedSelection,
                  config,
                  manifestPlugins: metadataSnapshot,
                  allowPluginNormalization: false,
                });
                return [
                  {
                    provider: selected.provider,
                    modelId: selected.modelId,
                    runtime: selected.selectedHarnessRuntime,
                    agentId: agentIds.sessionAgentId,
                  },
                ];
              },
            },
          ),
        ),
      (late) => late[Symbol.asyncDispose](),
    );
    owner.adoptLease(lease);
    const admittedParams = {
      ...inputParams,
      ...(placementSandbox ? { sandbox: placementSandbox } : {}),
      memorySandboxed: (placementSandbox ?? inputParams.sandbox)?.enabled === true,
      config: lease.snapshot.config,
      agentDir: lease.snapshot.agentDir,
    };
    assertQueuedCompactionPreparationActive(inputParams, host);
    const runPreparedCompaction = async (): Promise<EmbeddedAgentCompactResult> => {
      owner.captureContext();
      await runCompactionStage(inputParams, () => ensureContextEnginesInitialized());
      const contextEngine = await owner.resolveEngine(() =>
        runCompactionStage(
          admittedParams,
          () =>
            resolveContextEngine(admittedParams.config, {
              agentDir: admittedParams.agentDir,
              workspaceDir: resolvedWorkspaceDir,
            }),
          (late) => late.dispose?.(),
        ),
      );
      assertQueuedCompactionPreparationActive(admittedParams, host);
      const params = admittedParams;
      const agentDir = params.agentDir;
      const preparedModelRuntime = lease.snapshot;
      const lockedHarnessRuntime = resolveSessionPinnedHarnessId(params.sessionEntry);
      if (lockedHarnessRuntime === "auto") {
        return lockedCompactionRuntimeFailure();
      }
      const {
        runtimePolicySessionKey,
        runtimePolicyAgentId,
        boundHarnessRuntime,
        selectedHarnessRuntime,
        target: resolvedCompactionTarget,
        runtimeModelAuth: { plan: reusableRuntimeAuthPlan, modelAuth: initialModelAuth },
        provider: ceProvider,
        runtimeProvider: ceRuntimeProvider,
        contextConfigProvider: ceContextConfigProvider,
        modelId: ceModelId,
        attemptNativeHarnessCompaction: selectedNativeHarnessCompaction,
      } = resolveCompactionRuntimeSelection({
        ...params,
        modelId: params.model,
        boundHarnessRuntime: params.agentHarnessId,
        preparedRuntimePlan: params.runtimePlan,
        selectedHarnessRuntime: lockedHarnessRuntime,
      });
      const lockedNativeHarness = Boolean(
        lockedHarnessRuntime && lockedHarnessRuntime !== "openclaw",
      );
      await runCompactionStage(inputParams, () =>
        ensureSelectedAgentHarnessPlugin({
          config: params.config,
          provider: ceProvider,
          modelId: ceModelId,
          agentId: runtimePolicyAgentId,
          sessionKey: runtimePolicySessionKey,
          agentHarnessId: boundHarnessRuntime,
          agentHarnessRuntimeOverride: selectedHarnessRuntime,
          workspaceDir: resolvedWorkspaceDir,
          pluginRegistry: requireActivePluginRegistry(),
        }),
      );
      assertQueuedCompactionPreparationActive(params, host);
      const { resolution: modelResolution } = await runCompactionStage(inputParams, (signal) =>
        resolveTieredModel({
          abortSignal: signal,
          provider: ceRuntimeProvider,
          modelId: ceModelId,
          agentDir,
          config: params.config,
          workspaceDir: resolvedWorkspaceDir,
          ...initialModelAuth,
          preparedModelRuntime,
        }),
      );
      assertQueuedCompactionPreparationActive(params, host);
      const { model: ceRuntimeModel, authStorage, modelRegistry } = modelResolution;
      const preparedAuth =
        contextEngine.info.ownsCompaction || selectedNativeHarnessCompaction
          ? await runCompactionStage(inputParams, () =>
              prepareCompactionHarnessAuth({
                ...params,
                provider: ceProvider,
                metadataProvider: ceRuntimeProvider,
                modelId: ceModelId,
                model: ceRuntimeModel,
                reusableRuntimeAuthPlan,
                agentDir,
                workspaceDir: resolvedWorkspaceDir,
                authProfileId: resolvedCompactionTarget.authProfileId,
                runtimePolicyAgentId,
                runtimePolicySessionKey,
                agentHarnessRuntimeOverride: selectedHarnessRuntime,
                convergenceErrorPrefix: "Prepared queued compaction",
              }),
            )
          : undefined;
      assertQueuedCompactionPreparationActive(params, host);
      if (preparedAuth?.ok === false) {
        return buildCompactionFailureResult(formatErrorMessage(preparedAuth.error));
      }
      const preparedHarnessRuntime =
        preparedAuth?.selectedPreparedHarness.id ?? selectedHarnessRuntime;
      const attemptNativeHarnessCompaction =
        selectedNativeHarnessCompaction && preparedHarnessRuntime !== "openclaw";
      const runtimeAuthPlan = preparedAuth?.runtimeAuthPreparation.plan ?? reusableRuntimeAuthPlan;
      const effectiveRuntimeModel = runtimeAuthPlan
        ? await runCompactionStage(inputParams, (signal) =>
            materializePreparedRuntimeModel<ProviderRuntimeModel>({
              plan: runtimeAuthPlan,
              provider: ceProvider,
              modelId: ceModelId,
              config: params.config,
              workspaceDir: resolvedWorkspaceDir,
              metadataSnapshot: preparedModelRuntime.metadataSnapshot,
              model: ceRuntimeModel,
              forceResolve:
                preparedAuth?.providerUsesProfileScopedModelMetadata &&
                Boolean(runtimeAuthPlan.selectedAuthMode),
              resolveModel: async ({ config, authProfileId, authProfileMode }) => {
                const resolved = await resolveModelAsync(
                  ceRuntimeProvider,
                  ceModelId,
                  agentDir,
                  config,
                  {
                    abortSignal: signal,
                    authStorage,
                    modelRegistry,
                    preparedModelRuntime,
                    skipAgentDiscovery: true,
                    allowBundledStaticCatalogFallback: true,
                    workspaceDir: resolvedWorkspaceDir,
                    authProfileId,
                    authProfileMode,
                  },
                );
                assertQueuedCompactionPreparationActive(params, host);
                return resolved;
              },
            }),
          )
        : ceRuntimeModel;
      assertQueuedCompactionPreparationActive(params, host);
      const preparedParams: QueuedCompactionParams = {
        ...params,
        provider: ceProvider,
        model: ceModelId,
        agentHarnessId: preparedHarnessRuntime,
        ...(reusableRuntimeAuthPlan
          ? {
              authProfileId: runtimeAuthPlan?.forwardedAuthProfileId,
              authProfileIdSource: runtimeAuthPlan?.forwardedAuthProfileSource,
              runtimeAuthPlan,
            }
          : {
              authProfileId: resolvedCompactionTarget.authProfileId,
              authProfileIdSource: resolvedCompactionTarget.authProfileId
                ? params.authProfileIdSource
                : undefined,
              runtimeAuthPlan: undefined,
              runtimePlan: undefined,
            }),
      };
      const contextTokenBudget = resolveCompactionContextTokenBudget({
        config: params.config,
        provider: ceContextConfigProvider,
        modelId: ceModelId,
        model: effectiveRuntimeModel,
        requestedTokenBudget: params.contextTokenBudget,
      });
      const { sessionFile: _sessionFile, contextEngineAgentId, ...runtimeParams } = preparedParams;
      const contextEngineRuntimeContext: ContextEngineRuntimeContext = {
        ...runtimeParams,
        sessionTarget: projectQueuedCompactionSessionTarget(preparedParams),
        ...buildEmbeddedCompactionRuntimeContext({
          ...preparedParams,
          agentDir,
          modelId: preparedParams.model,
          harnessRuntime: preparedHarnessRuntime,
        }),
        ...resolveContextEngineCapabilities({
          config: preparedParams.config,
          sessionKey: contextEngineSessionKey ?? preparedParams.sessionKey,
          explicitAgentId: contextEngineAgentId,
          authProfileId: preparedParams.authProfileId,
          contextEnginePluginId: resolveContextEngineOwnerPluginId(contextEngine),
          purpose: "context-engine.compaction",
        }),
        tokenBudget: contextTokenBudget,
        currentTokenCount: preparedParams.currentTokenCount,
      };
      const contextEngineRuntimeSettings = buildContextEngineRuntimeSettings({
        contextEngineHost: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
        provider: ceProvider,
        requestedModel: params.model,
        resolvedModel: ceModelId,
        selectedContextEngineId: contextEngine.info.id,
        contextEngineSelectionSource: contextEngine.info.id === "legacy" ? "default" : "configured",
        promptTokenBudget: contextTokenBudget,
      });
      const contextEngineOwnsCompaction =
        contextEngine.info.ownsCompaction === true &&
        evaluateContextEngineHostSupport({
          contextEngineInfo: contextEngine.info,
          operation: "agent-run",
          host: {
            id: `agent-harness:${preparedHarnessRuntime}`,
            label: `agent harness "${preparedHarnessRuntime}"`,
            capabilities: preparedAuth?.selectedPreparedHarness.contextEngineHostCapabilities ?? [],
          },
        }).ok;
      const harnessResult =
        attemptNativeHarnessCompaction && (!contextEngineOwnsCompaction || lockedNativeHarness)
          ? await runPrimaryNativeCompactionInLanes(
              preparedParams,
              expectedEntry,
              host,
              async () => {
                if (params.abortSignal?.aborted) {
                  return createQueuedCompactionAbortedResult();
                }
                return await maybeCompactAgentHarnessSession(
                  {
                    ...preparedParams,
                    runtimeModel: effectiveRuntimeModel,
                    contextEngine,
                    contextTokenBudget,
                    contextEngineRuntimeContext,
                  },
                  {
                    preparedModelRuntime,
                    sourceAuthority: host.sourceAuthority,
                    onTranscriptCommitted: host.onTranscriptCommitted,
                  },
                );
              },
            )
          : undefined;
      if (lockedNativeHarness) {
        return harnessResult ?? lockedCompactionRuntimeFailure(selectedHarnessRuntime);
      }
      if (harnessResult) {
        if (!isRecoverableNativeHarnessBindingFailure(harnessResult)) {
          return { ...harnessResult, compactionKind: "native-harness" };
        }
        log.warn(
          `native harness compaction could not use its session binding; falling back to context engine: ${harnessResult.reason ?? "unknown"}`,
        );
      }
      if (params.abortSignal?.aborted) {
        return createQueuedCompactionAbortedResult();
      }
      host.assertActive?.();
      return await executeQueuedContextEngineCompaction({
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
      });
    };
    return await lease.run(() =>
      withPluginRuntimeGenerationScope(lease.snapshot, runPreparedCompaction),
    );
  });
}
