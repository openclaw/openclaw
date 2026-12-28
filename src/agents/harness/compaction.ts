import { randomUUID } from "node:crypto";
import type { Model } from "openclaw/plugin-sdk/llm";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertProviderAuthAuthority,
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../../plugins/provider-auth-authority.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { projectToolGrant } from "../../shared/tool-grant.js";
import { resolveUserPath } from "../../utils.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { isDefaultAgentRuntimeId, normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import type { CompactEmbeddedAgentSessionParams } from "../embedded-agent-runner/compact.types.js";
import { runCompactionStage } from "../embedded-agent-runner/compaction-safety-timeout.js";
import { resolveModelAsync } from "../embedded-agent-runner/model.js";
import type { EmbeddedAgentCompactResult } from "../embedded-agent-runner/types.js";
import {
  applySecretRefHeaderSentinels,
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
} from "../model-auth.js";
import { isCliRuntimeAliasForProvider, isCliRuntimeProvider } from "../model-runtime-aliases.js";
import { isOpenAIProvider } from "../openai-routing.js";
import { assertParticipationRuntime } from "../participation-ceiling.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import {
  unwrapModelHeaderSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "../provider-secret-egress.js";
import { materializePreparedRuntimeModel } from "../runtime-plan/materialize-model.js";
import {
  agentRuntimeAuthPlanMatchesTarget,
  prepareAgentRuntimeAuth,
} from "../runtime-plan/prepare-auth.js";
import {
  resolvePreparedRuntimeAuthAttempts,
  resolvePreparedRuntimeModelAuth,
} from "../runtime-plan/resolve-auth.js";
import type {
  PreparedAgentRuntimeAuth,
  PreparedAgentRuntimeAuthAttempt,
  AgentRuntimeAuthPlan,
} from "../runtime-plan/types.js";
import { prepareAgentHarnessNativeToolPolicies } from "./execution-environment.js";
import {
  assertCompactionSource,
  type AgentHarnessCompactionSourceAuthority,
} from "./host-source-authority.js";
import { resolveAgentHarnessPolicy as resolveConfiguredAgentHarnessPolicy } from "./policy.js";
import {
  resolveAgentHarnessOwnerPluginId,
  resolveCodexAgentHarnessNativeCompaction,
} from "./registry.js";
import { selectAgentHarness, selectAgentHarnessForPreparedModelProviders } from "./selection.js";
import { projectPreparedModelProvider } from "./support.js";
import type {
  AgentHarnessImplementation,
  AgentHarnessCompactParamsV2,
  AgentHarnessNativeCompactionRequest,
} from "./types.js";

type InternalAgentHarnessCompactionOptions = {
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  sourceAuthority: AgentHarnessCompactionSourceAuthority;
  nativeCompactionRequest?: AgentHarnessNativeCompactionRequest;
  onNativeCompactionCapabilityUsed?: () => void;
  onTranscriptCommitted?: () => void;
};
type HarnessCompactionResolvedAuth = { apiKey?: string };

const log = createSubsystemLogger("agents/harness-compaction");

function runtimePlanRequiresHostApiKey(plan?: AgentRuntimeAuthPlan): boolean {
  return plan?.modelRoute?.authRequirement === "api-key";
}

function unsupportedHarnessCompaction(harnessId: string): EmbeddedAgentCompactResult | undefined {
  return harnessId === "openclaw"
    ? undefined
    : {
        ok: false,
        compacted: false,
        reason: `Agent harness "${harnessId}" does not support compaction.`,
        failure: { reason: "unsupported_harness_compaction" },
      };
}

function resolveHarnessCompactIdentity(params: CompactEmbeddedAgentSessionParams): {
  agentDir: string;
  agentId: string;
} {
  const agentIds = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  return {
    agentDir: params.agentDir ?? resolveAgentDir(params.config ?? {}, agentIds.sessionAgentId),
    agentId: params.agentId ?? agentIds.sessionAgentId,
  };
}

function stripHarnessOwnedAuthInputs(
  params: CompactEmbeddedAgentSessionParams,
): CompactEmbeddedAgentSessionParams {
  const result = { ...params };
  delete result.resolvedApiKey;
  delete result.runtimeModel;
  return result;
}

async function resolveHarnessCompactApiKey(params: {
  agentDir: string;
  compactParams: CompactEmbeddedAgentSessionParams;
  initialHarness: AgentHarnessImplementation;
  agentId: string;
  sessionKey?: string;
  pinnedHarnessId?: string;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
}): Promise<{
  harness: AgentHarnessImplementation;
  apiKey?: string;
  runtimeModel?: Model;
  runtimeAuthPlan?: AgentRuntimeAuthPlan;
}> {
  const { agentDir, compactParams, initialHarness } = params;
  if (!compactParams.provider?.trim() || !compactParams.model?.trim()) {
    const existing = compactParams.resolvedApiKey?.trim();
    return existing ? { harness: initialHarness, apiKey: existing } : { harness: initialHarness };
  }
  const provider = compactParams.provider;
  const modelId = compactParams.model;
  const providedRuntimeAuthPlan = compactParams.runtimeAuthPlan ?? compactParams.runtimePlan?.auth;
  const reusableRuntimeAuthPlan =
    providedRuntimeAuthPlan &&
    agentRuntimeAuthPlanMatchesTarget(providedRuntimeAuthPlan, { provider, modelId })
      ? providedRuntimeAuthPlan
      : undefined;
  const workspaceDir = resolveUserPath(compactParams.workspaceDir);
  const preparedStores = params.preparedModelRuntime.createStores();
  const callerRuntimeModel = compactParams.runtimeModel;
  const fallbackResolution = (
    harness: AgentHarnessImplementation,
    runtimeModel?: Model,
    runtimeAuthPlan?: AgentRuntimeAuthPlan,
  ) => {
    const apiKey = compactParams.resolvedApiKey?.trim() || undefined;
    if (harness.authBootstrap === "harness" && !runtimeAuthPlan && apiKey) {
      throw new Error(
        `Unable to prepare a route-locked native compaction attempt for ${provider}/${modelId}; refusing harness-owned ambient auth.`,
      );
    }
    return {
      harness,
      ...(apiKey ? { apiKey } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(runtimeAuthPlan ? { runtimeAuthPlan } : {}),
    };
  };
  const selectPreparedHarness = (
    attempts: readonly PreparedAgentRuntimeAuthAttempt[],
    preparedModel?: Model,
  ) =>
    selectAgentHarnessForPreparedModelProviders({
      provider,
      modelId,
      modelProviders: attempts.map((attempt) =>
        projectPreparedModelProvider({
          model: preparedModel,
          plan: attempt.plan,
          attemptKind: attempt.kind,
        }),
      ),
      config: compactParams.config,
      agentId: parseAgentSessionKey(params.sessionKey) ? undefined : params.agentId,
      sessionKey: params.sessionKey,
      agentHarnessId: params.pinnedHarnessId,
    });
  if (reusableRuntimeAuthPlan) {
    const reusableAttempts = [{ kind: "implicit" as const, plan: reusableRuntimeAuthPlan }];
    const reusableHarness = selectPreparedHarness(reusableAttempts, callerRuntimeModel);
    if (
      (reusableHarness.authBootstrap === "harness" ||
        reusableRuntimeAuthPlan.harnessAuthProvider) &&
      !runtimePlanRequiresHostApiKey(reusableRuntimeAuthPlan)
    ) {
      return fallbackResolution(reusableHarness, callerRuntimeModel, reusableRuntimeAuthPlan);
    }
  }
  const resolvePreparedModel = ({
    config,
    authProfileId: profileId,
    authProfileMode,
  }: Parameters<Parameters<typeof materializePreparedRuntimeModel<Model>>[0]["resolveModel"]>[0]) =>
    resolveModelAsync(provider, modelId, agentDir, config, {
      abortSignal: compactParams.abortSignal,
      ...preparedStores,
      preparedModelRuntime: params.preparedModelRuntime,
      authProfileId: profileId,
      authProfileMode,
      skipAgentDiscovery: true,
      allowBundledStaticCatalogFallback: true,
      workspaceDir,
    });
  let model = callerRuntimeModel;
  if (!model) {
    try {
      model = (
        await resolveModelAsync(provider, modelId, agentDir, compactParams.config, {
          abortSignal: compactParams.abortSignal,
          ...preparedStores,
          preparedModelRuntime: params.preparedModelRuntime,
          authProfileId:
            reusableRuntimeAuthPlan?.forwardedAuthProfileId ??
            compactParams.authProfileId?.trim() ??
            undefined,
          workspaceDir,
        })
      ).model;
    } catch (error) {
      compactParams.abortSignal?.throwIfAborted();
      log.warn(
        `native compaction model resolution failed for ${provider}/${modelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallbackResolution(initialHarness);
    }
  }
  if (!model) {
    return fallbackResolution(initialHarness);
  }
  const runtimeAuthProfileStore = isOpenAIProvider(provider)
    ? await ensureAuthProfileStoreAsync(agentDir, {
        profileId: compactParams.authProfileId ?? reusableRuntimeAuthPlan?.forwardedAuthProfileId,
        externalCliProviderIds: ["openai"],
        allowKeychainPrompt: false,
      })
    : await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
        profileId: compactParams.authProfileId ?? reusableRuntimeAuthPlan?.forwardedAuthProfileId,
        allowKeychainPrompt: false,
      });
  const prepareRuntimeAuth = (harness: AgentHarnessImplementation) =>
    prepareAgentRuntimeAuth({
      provider,
      modelId,
      modelApi: model.api,
      modelBaseUrl: model.baseUrl,
      config: compactParams.config,
      agentId: params.agentId,
      env: process.env,
      agentDir,
      workspaceDir,
      authProfileStore: runtimeAuthProfileStore,
      sessionAuthProfileId: compactParams.authProfileId,
      sessionAuthProfileSource: compactParams.authProfileIdSource,
      harnessId: harness.id,
      harnessRuntime: harness.id,
      harnessAuthBootstrap: harness.authBootstrap,
    });
  let preparation: PreparedAgentRuntimeAuth;
  if (reusableRuntimeAuthPlan) {
    preparation = {
      plan: reusableRuntimeAuthPlan,
      attempts: [{ kind: "implicit", plan: reusableRuntimeAuthPlan }],
    };
  } else {
    try {
      preparation = prepareRuntimeAuth(initialHarness);
    } catch (error) {
      log.warn(
        `native compaction auth preparation failed for ${provider}/${modelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallbackResolution(initialHarness, model);
    }
  }
  let harness = params.pinnedHarnessId
    ? initialHarness
    : selectPreparedHarness(preparation.attempts, model);
  if (!params.pinnedHarnessId && !reusableRuntimeAuthPlan && harness.id !== initialHarness.id) {
    try {
      preparation = prepareRuntimeAuth(harness);
    } catch (error) {
      log.warn(
        `native compaction auth preparation failed for ${provider}/${modelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallbackResolution(harness, model);
    }
    const confirmedHarness = selectPreparedHarness(preparation.attempts, model);
    if (confirmedHarness.id !== harness.id) {
      throw new Error(
        `Prepared native compaction auth routes did not converge on one agent harness for ${provider}/${modelId}.`,
      );
    }
    harness = confirmedHarness;
  }
  const materializeModel = async (input: {
    plan: AgentRuntimeAuthPlan;
    model: Model;
    forceResolve?: boolean;
  }) => {
    const materialized = await materializePreparedRuntimeModel<Model>({
      plan: input.plan,
      provider,
      modelId,
      config: compactParams.config,
      workspaceDir,
      metadataSnapshot: params.preparedModelRuntime.metadataSnapshot,
      model: input.model,
      forceResolve: input.forceResolve,
      rejectMismatchedModel: true,
      resolveModel: resolvePreparedModel,
    });
    if (!materialized) {
      throw new Error(`Unable to materialize ${provider}/${modelId} for native compaction.`);
    }
    return applySecretRefHeaderSentinels(materialized, compactParams.config);
  };
  let resolved;
  try {
    resolved = await resolvePreparedRuntimeAuthAttempts<Model, HarnessCompactionResolvedAuth>({
      attempts: preparation.attempts,
      store: runtimeAuthProfileStore,
      modelId,
      model,
      materializeModel,
      resolveAuth: async ({ attempt, model: attemptModel }) => {
        if (
          (harness.authBootstrap === "harness" || attempt.plan.harnessAuthProvider) &&
          !runtimePlanRequiresHostApiKey(attempt.plan)
        ) {
          return { plan: attempt.plan, auth: {} };
        }
        const hasAutomaticPreparedCandidates =
          attempt.plan.forwardedAuthProfileSource === "auto" &&
          Boolean(
            attempt.plan.forwardedAuthProfileId ||
            attempt.plan.forwardedAuthProfileCandidateIds?.length,
          );
        const existing = hasAutomaticPreparedCandidates
          ? undefined
          : compactParams.resolvedApiKey?.trim();
        if (existing) {
          return {
            plan: attempt.plan,
            auth: attachProviderAuthAuthority(
              { apiKey: existing },
              getProviderAuthAuthority(callerRuntimeModel),
            ),
          };
        }
        const auth = await resolvePreparedRuntimeModelAuth({
          plan: attempt.plan,
          model: attemptModel,
          cfg: compactParams.config,
          store: runtimeAuthProfileStore,
          agentDir,
          workspaceDir,
          ...(attempt.allowAuthProfileFallback !== undefined
            ? { allowAuthProfileFallback: attempt.allowAuthProfileFallback }
            : {}),
          secretSentinels: true,
        });
        return {
          plan: auth.plan,
          auth: { ...auth.auth, apiKey: auth.auth.apiKey?.trim() || undefined },
        };
      },
      errorMessage: `Prepared native compaction auth attempts could not be resolved for ${provider}/${modelId}.`,
    });
  } catch (error) {
    compactParams.abortSignal?.throwIfAborted();
    log.warn(
      `native compaction prepared auth resolution failed for ${provider}/${modelId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return fallbackResolution(harness, model, preparation.plan);
  }
  return {
    harness,
    apiKey: resolved.auth.apiKey,
    runtimeModel: attachProviderAuthAuthority(
      resolved.model,
      getProviderAuthAuthority(resolved.auth),
    ),
    runtimeAuthPlan: resolved.plan,
  };
}

export async function maybeCompactAgentHarnessSession(
  params: CompactEmbeddedAgentSessionParams,
  options: InternalAgentHarnessCompactionOptions,
): Promise<EmbeddedAgentCompactResult | undefined> {
  let committed: EmbeddedAgentCompactResult | undefined;
  try {
    const result = await runCompactionStage(params, (abortSignal) =>
      withPluginRuntimeGenerationScope(options.preparedModelRuntime, () =>
        maybeCompactAgentHarnessSessionInGeneration(
          { ...params, abortSignal },
          options,
          (receipt) => {
            if (!committed && receipt.ok && receipt.compacted) {
              committed = receipt;
              options.onTranscriptCommitted?.();
            }
          },
        ),
      ),
    );
    return result?.ok && result.compacted ? result : (committed ?? result);
  } catch (error) {
    if (!committed) {
      throw error;
    }
    log.warn("Native compaction committed but cleanup did not finish");
    return committed;
  }
}

async function maybeCompactAgentHarnessSessionInGeneration(
  params: CompactEmbeddedAgentSessionParams,
  options: InternalAgentHarnessCompactionOptions,
  onCommitted: (receipt: EmbeddedAgentCompactResult) => void,
): Promise<EmbeddedAgentCompactResult | undefined> {
  const selectedRuntime = normalizeOptionalAgentRuntimeId(params.agentHarnessId);
  const pinnedHarnessId =
    selectedRuntime && !isDefaultAgentRuntimeId(selectedRuntime) ? selectedRuntime : undefined;
  if (
    !pinnedHarnessId &&
    params.provider &&
    isCliRuntimeProvider(params.provider, { config: params.config })
  ) {
    return undefined;
  }
  const runtimePolicySessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const runtimePolicyAgentId =
    params.sandboxAgentId ??
    (params.sandboxSessionKey && parseAgentSessionKey(params.sandboxSessionKey)
      ? undefined
      : params.agentId);
  const runtimeAuthPlan = params.runtimeAuthPlan ?? params.runtimePlan?.auth;
  const modelRoute = runtimeAuthPlan?.modelRoute;
  if (
    runtimeAuthPlan &&
    modelRoute &&
    (!params.provider ||
      !params.model ||
      !agentRuntimeAuthPlanMatchesTarget(runtimeAuthPlan, {
        provider: params.provider,
        modelId: params.model ?? "",
      }))
  ) {
    throw new Error(
      `Prepared runtime auth route ${modelRoute.provider}/${modelRoute.modelId} does not match the compaction target ${params.provider ?? "unknown"}/${params.model ?? "unknown"}.`,
    );
  }
  const runtime = resolveConfiguredAgentHarnessPolicy({
    provider: params.provider,
    modelId: params.model,
    config: params.config,
    agentId: runtimePolicyAgentId,
    sessionKey: runtimePolicySessionKey,
  }).runtime;
  if (
    isCliRuntimeAliasForProvider({
      runtime: pinnedHarnessId ?? runtime,
      provider: params.provider,
      cfg: params.config,
    })
  ) {
    return undefined;
  }
  const harnessSelectionParams = {
    provider: params.provider ?? "",
    modelId: params.model,
    config: params.config,
    agentId: runtimePolicyAgentId,
    sessionKey: runtimePolicySessionKey,
    agentHarnessId: pinnedHarnessId,
  };
  let harness = runtimeAuthPlan
    ? selectAgentHarnessForPreparedModelProviders({
        ...harnessSelectionParams,
        modelProviders: [
          projectPreparedModelProvider({
            model: params.runtimeModel,
            plan: runtimeAuthPlan,
          }),
        ],
      })
    : selectAgentHarness(harnessSelectionParams);
  const initialNativeCompaction = resolveCodexAgentHarnessNativeCompaction(harness);
  if (options.nativeCompactionRequest === "after_context_engine" && !initialNativeCompaction) {
    return undefined;
  }
  if (!options.nativeCompactionRequest && !harness.compact) {
    return unsupportedHarnessCompaction(harness.id);
  }
  const compactIdentity = resolveHarnessCompactIdentity(params);
  const sourceAuthority = options.sourceAuthority;
  assertCompactionSource(sourceAuthority);
  const signals = [params.abortSignal, sourceAuthority.operatorAuthority?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const abortSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
  const assertSourceCurrent = () => {
    abortSignal?.throwIfAborted();
    assertCompactionSource(sourceAuthority);
  };
  return await runWithAsyncWorkResources(async (onAcquired) => {
    const runId = `${params.runId ?? params.sessionId}:harness-compact:${randomUUID()}`;
    const admission = prepareSystemAgentRunAdmission(
      params.config ?? {},
      runId,
      compactIdentity.agentId,
      "agents.harness-compaction",
      assertSourceCurrent,
      sourceAuthority.operatorAuthority,
    );
    const resources: {
      host?: ReturnType<typeof createAgentHarnessHostCapabilities>;
      releaseUnqualifiedModelSource?: () => void;
    } = {};
    onAcquired({
      release: () => {
        try {
          resources.releaseUnqualifiedModelSource?.();
          resources.host?.close();
        } finally {
          admission.close();
        }
      },
      releaseBeforeResultWhenIdle: true,
    });
    const compactParams: CompactEmbeddedAgentSessionParams = {
      ...params,
      abortSignal,
      agentDir: compactIdentity.agentDir,
      agentId: compactIdentity.agentId,
    };
    const resolved = await resolveHarnessCompactApiKey({
      agentDir: compactIdentity.agentDir,
      compactParams,
      initialHarness: harness,
      agentId: compactIdentity.agentId,
      sessionKey: runtimePolicySessionKey,
      pinnedHarnessId,
      preparedModelRuntime: options.preparedModelRuntime,
    });
    assertSourceCurrent();
    harness = resolved.harness;
    assertParticipationRuntime(sourceAuthority.operatorAuthority?.participationCeiling, harness.id);
    const nativeToolPolicies = await prepareAgentHarnessNativeToolPolicies(
      {
        ...params,
        agentId: compactIdentity.agentId,
        sandboxAgentId: runtimePolicyAgentId,
        provider: params.provider ?? "",
        modelId: params.model ?? "",
      },
      harness,
    );
    const nativeToolPolicyRestricted = nativeToolPolicies.toolPolicyRestricted;
    compactParams.nativeToolSurface = nativeToolPolicyRestricted ? "host-isolated" : "unrestricted";
    if (nativeToolPolicies.safeDeniedToolNames.length > 0) {
      compactParams.pluginHarnessToolPolicySafeDeniedTools = nativeToolPolicies.safeDeniedToolNames;
    }
    const resolvedRuntimeAuthPlan = resolved.runtimeAuthPlan ?? runtimeAuthPlan;
    const nativeCompaction = resolveCodexAgentHarnessNativeCompaction(harness);
    if (options.nativeCompactionRequest === "after_context_engine" && !nativeCompaction) {
      return undefined;
    }
    if (!options.nativeCompactionRequest && !harness.compact) {
      return unsupportedHarnessCompaction(harness.id);
    }
    if (
      nativeToolPolicyRestricted &&
      harness.id !== "openclaw" &&
      harness.conversationToolPolicySupport !== "exact"
    ) {
      throw new Error(
        `Agent harness ${harness.id} cannot enforce the host-isolated tool policy required for compaction`,
      );
    }
    const harnessOwnsAuth =
      harness.authBootstrap === "harness" &&
      !runtimePlanRequiresHostApiKey(resolvedRuntimeAuthPlan);
    const resolvedApiKey = harnessOwnsAuth ? undefined : resolved.apiKey;
    const runtimeModel =
      harnessOwnsAuth && !resolvedRuntimeAuthPlan ? undefined : resolved.runtimeModel;
    const compactParamsWithResolvedAuth = resolvedRuntimeAuthPlan
      ? {
          ...compactParams,
          authProfileId: resolvedRuntimeAuthPlan.forwardedAuthProfileId,
          authProfileIdSource: resolvedRuntimeAuthPlan.forwardedAuthProfileSource,
          runtimeAuthPlan: resolvedRuntimeAuthPlan,
          ...(compactParams.runtimePlan
            ? {
                runtimePlan: {
                  ...compactParams.runtimePlan,
                  auth: resolvedRuntimeAuthPlan,
                },
              }
            : {}),
        }
      : compactParams;
    const handoffCompactParams = harnessOwnsAuth
      ? stripHarnessOwnedAuthInputs(compactParamsWithResolvedAuth)
      : compactParamsWithResolvedAuth;
    const resolvedCompactParams =
      resolvedApiKey || runtimeModel
        ? {
            ...handoffCompactParams,
            ...(resolvedApiKey
              ? {
                  resolvedApiKey: unwrapSecretSentinelsForProviderEgress(
                    resolvedApiKey,
                    "plugin harness compaction handoff",
                  ),
                }
              : {}),
            ...(runtimeModel
              ? {
                  runtimeModel: unwrapModelHeaderSentinelsForProviderEgress(
                    runtimeModel,
                    "plugin harness compaction handoff",
                  ),
                }
              : {}),
          }
        : handoffCompactParams;
    const { createAgentHarnessHostCapabilities } = await import("./host-capability.js");
    const admittedRunContext = await admission.admit("plugin-harness", harness.id);
    assertSourceCurrent();
    const { model: modelId, trigger: _compactionTrigger, ...hostAttempt } = resolvedCompactParams;
    const grant = projectToolGrant(hostAttempt.toolsAllow);
    const host = createAgentHarnessHostCapabilities({
      attempt: {
        ...hostAttempt,
        ...grant,
        modelId,
        runId,
        admittedRunContext,
      },
      pluginId: resolveAgentHarnessOwnerPluginId(harness),
      nativeModelPolicySupport: harness.nativeModelPolicySupport,
    });
    resources.host = host;
    const retainSourceAuthority = host.capabilities.retainSourceAuthority;
    if (!retainSourceAuthority) {
      throw new Error("Compaction host cannot retain its original source authority");
    }
    const unqualifiedModelSource =
      harness.nativeModelPolicySupport === "exact" ? undefined : retainSourceAuthority();
    resources.releaseUnqualifiedModelSource = unqualifiedModelSource?.release;
    const dispatchParams: AgentHarnessCompactParamsV2 = {
      ...resolvedCompactParams,
      onCompactionCommitted:
        !options.nativeCompactionRequest && params.trigger === "manual"
          ? (receipt) => {
              host.capabilities.assertActive();
              onCommitted(receipt);
            }
          : undefined,
      toolsAllow: grant.toolsAllow,
      ...(unqualifiedModelSource?.signal
        ? {
            abortSignal: AbortSignal.any([
              unqualifiedModelSource.signal,
              ...(abortSignal ? [abortSignal] : []),
            ]),
          }
        : {}),
      hostCapabilities: Object.freeze({
        kind: host.capabilities.kind,
        version: host.capabilities.version,
        assertActive: host.capabilities.assertActive,
        retainSourceAuthority,
      }),
    };
    if (sourceAuthority.prepareDispatch) {
      await sourceAuthority.prepareDispatch();
    }
    assertSourceCurrent();
    assertProviderAuthAuthority(dispatchParams.runtimeModel);
    const dispatch = async () => {
      if (options.nativeCompactionRequest) {
        if (nativeCompaction) {
          options.onNativeCompactionCapabilityUsed?.();
          return await nativeCompaction({
            ...dispatchParams,
            nativeCompactionRequest: options.nativeCompactionRequest,
          });
        }
        if (!harness.compact) {
          return undefined;
        }
      }
      return await harness.compact?.(dispatchParams);
    };
    return params.compactionDeadlineAt === undefined
      ? dispatch()
      : racePromiseWithAbortSignal(dispatch, dispatchParams.abortSignal, (signal) => signal.reason);
  });
}
