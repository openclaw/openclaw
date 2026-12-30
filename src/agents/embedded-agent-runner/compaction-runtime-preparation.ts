import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isAbortError } from "../../infra/abort-signal.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isDefaultAgentRuntimeId, normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import { refreshAuthProfileQuotaReserves } from "../auth-profiles/quota-reserve-refresh.js";
import { resolveAgentHarnessPolicy } from "../harness/policy.js";
import {
  selectAgentHarness,
  selectAgentHarnessForPreparedModelProviders,
} from "../harness/selection.js";
import { projectPreparedModelProvider } from "../harness/support.js";
import { resolveSharedNativeLoginRoute } from "../harness/support.js";
import type { AgentHarnessImplementation } from "../harness/types.js";
import {
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
} from "../model-auth.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../model-selection-config.js";
import { isOpenAIProvider } from "../openai-routing.js";
import {
  providerUsesCredentialScopedModelMetadata,
  resolveReusableRuntimeModelAuth,
} from "../runtime-plan/credential-scoped-model.js";
import { prepareAgentRuntimeAuth } from "../runtime-plan/prepare-auth.js";
import type {
  PreparedAgentRuntimeAuth,
  PreparedAgentRuntimeAuthAttempt,
  AgentRuntimeAuthPlan,
  AgentRuntimePlan,
} from "../runtime-plan/types.js";
import { resolveCompatibleAgentRuntimeForProvider } from "../session-runtime-compat.js";
import {
  resolveCompactionHarnessRuntime,
  resolveCompactionTargetRuntime,
  resolveEmbeddedCompactionTarget,
} from "./compaction-runtime-context.js";
import { prepareSharedNativeLoginAuth } from "./run/auth-plan.js";

export function resolveCompactionRuntimeSelection(params: {
  config?: OpenClawConfig;
  provider?: string | null;
  modelId?: string | null;
  authProfileId?: string | null;
  modelSelectionLocked?: boolean;
  sandboxSessionKey?: string | null;
  sandboxAgentId?: string;
  sessionKey?: string | null;
  agentId?: string;
  boundHarnessRuntime?: string | null;
  preparedRuntimePlan?: AgentRuntimePlan;
  runtimeAuthPlan?: AgentRuntimeAuthPlan;
  selectedHarnessRuntime?: string;
  allowPluginNormalization?: boolean;
  manifestPlugins?: ModelManifestNormalizationContext["manifestPlugins"];
}) {
  const runtimePolicySessionKey = params.sandboxSessionKey ?? params.sessionKey ?? undefined;
  const runtimePolicyAgentId =
    params.sandboxAgentId ??
    (params.sandboxSessionKey && parseAgentSessionKey(params.sandboxSessionKey)
      ? undefined
      : params.agentId);
  const policyTarget = resolveEmbeddedCompactionTarget(params);
  const policyProvider = policyTarget.provider;
  const policyModelId = policyTarget.model;
  if (!policyProvider || !policyModelId) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  const policy = resolveAgentHarnessPolicy({
    provider: policyProvider,
    modelId: policyModelId,
    config: params.config,
    agentId: runtimePolicyAgentId,
    sessionKey: runtimePolicySessionKey,
  });
  const configuredHarnessRuntime =
    policy.runtimeSource &&
    policy.runtimeSource !== "implicit" &&
    !isDefaultAgentRuntimeId(policy.runtime)
      ? policy.runtime
      : undefined;
  const boundHarnessRuntime =
    policyProvider === params.provider?.trim() && policyModelId === params.modelId?.trim()
      ? normalizeOptionalAgentRuntimeId(params.boundHarnessRuntime)
      : resolveCompatibleAgentRuntimeForProvider({
          provider: policyProvider,
          runtime: params.boundHarnessRuntime,
          cfg: params.config,
        });
  const selectedHarnessRuntime =
    params.selectedHarnessRuntime ??
    resolveCompactionHarnessRuntime({
      boundHarnessRuntime,
      preparedRuntimePlan: params.preparedRuntimePlan,
      configuredHarnessRuntime,
      provider: policyProvider,
      modelId: policyModelId,
    });
  const target = {
    ...policyTarget,
    ...resolveCompactionTargetRuntime(policyTarget.provider, selectedHarnessRuntime),
  };
  const provider = target.provider ?? policyProvider;
  const modelId = target.model ?? policyModelId;
  const selectedRuntime = normalizeOptionalAgentRuntimeId(selectedHarnessRuntime);
  return {
    attemptNativeHarnessCompaction: Boolean(
      selectedRuntime &&
      selectedRuntime !== "auto" &&
      selectedRuntime !== "openclaw" &&
      (!isOpenAIProvider(provider) || target.nativeHarnessCompaction === true),
    ),
    runtimePolicySessionKey,
    runtimePolicyAgentId,
    boundHarnessRuntime,
    selectedHarnessRuntime,
    selectedHarnessRuntimeOverride: boundHarnessRuntime ? undefined : selectedHarnessRuntime,
    target,
    runtimeModelAuth: resolveReusableRuntimeModelAuth({
      plan: params.runtimeAuthPlan ?? params.preparedRuntimePlan?.auth,
      provider,
      modelId,
      authProfileId: target.authProfileId,
    }),
    provider,
    runtimeProvider: provider,
    contextConfigProvider: provider,
    modelId,
  };
}

export async function prepareCompactionHarnessAuth(params: {
  config?: OpenClawConfig;
  provider: string;
  metadataProvider?: string;
  modelId: string;
  model?: ProviderRuntimeModel;
  reusableRuntimeAuthPlan?: AgentRuntimeAuthPlan;
  agentDir: string;
  workspaceDir: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  runtimePolicyAgentId?: string;
  runtimePolicySessionKey?: string | null;
  agentHarnessId?: string;
  agentHarnessRuntimeOverride?: string;
  convergenceErrorPrefix?: "Prepared compaction" | "Prepared queued compaction";
}): Promise<
  | {
      ok: true;
      runtimeAuthProfileStore: Awaited<ReturnType<typeof ensureAuthProfileStoreAsync>>;
      runtimeAuthPreparation: PreparedAgentRuntimeAuth;
      selectedPreparedHarness: AgentHarnessImplementation;
      providerUsesProfileScopedModelMetadata: boolean;
    }
  | { ok: false; error: unknown }
> {
  const useOpenAi = isOpenAIProvider(params.provider);
  const ensureStore = useOpenAi
    ? ensureAuthProfileStoreAsync
    : ensureAuthProfileStoreWithoutExternalProfilesAsync;
  const runtimeAuthProfileStore = await ensureStore(params.agentDir, {
    profileId: params.authProfileId ?? params.reusableRuntimeAuthPlan?.forwardedAuthProfileId,
    ...(useOpenAi ? { externalCliProviderIds: ["openai"] } : {}),
    allowKeychainPrompt: false,
  });
  const usesPickedProfile = params.authProfileIdSource === "user" && Boolean(params.authProfileId);
  const harnessSelectionParams = {
    provider: params.provider,
    modelId: params.modelId,
    config: params.config,
    agentId: params.runtimePolicyAgentId,
    sessionKey: params.runtimePolicySessionKey ?? undefined,
    agentHarnessId: params.agentHarnessId,
    agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride,
  };
  const selectPreparedHarness = (attempts: readonly PreparedAgentRuntimeAuthAttempt[]) =>
    selectAgentHarnessForPreparedModelProviders({
      ...harnessSelectionParams,
      modelProviders: attempts.map((attempt) =>
        projectPreparedModelProvider({
          model: params.model,
          plan: attempt.plan,
          attemptKind: attempt.kind,
        }),
      ),
    });
  const initialHarness = params.reusableRuntimeAuthPlan
    ? undefined
    : selectAgentHarness({
        ...harnessSelectionParams,
        modelProvider: projectPreparedModelProvider({ model: params.model }),
      });
  const usesNativeLogin =
    initialHarness !== undefined &&
    resolveSharedNativeLoginRoute({
      harness: initialHarness,
      provider: params.provider,
      modelId: params.modelId,
      config: params.config,
      agentId: params.runtimePolicyAgentId,
    }) !== undefined;
  if (!params.reusableRuntimeAuthPlan && !usesPickedProfile && !usesNativeLogin) {
    await refreshAuthProfileQuotaReserves({
      cfg: params.config,
      store: runtimeAuthProfileStore,
      agentDir: params.agentDir,
      providers: [params.provider],
      route: {
        modelId: params.modelId,
        modelApi: params.model?.api,
        modelBaseUrl: params.model?.baseUrl,
      },
    });
  }
  const prepare = (harness: AgentHarnessImplementation) => {
    try {
      return {
        ok: true as const,
        auth:
          (params.authProfileIdSource === "user" && params.authProfileId
            ? undefined
            : prepareSharedNativeLoginAuth({
                harness,
                provider: params.provider,
                modelId: params.modelId,
                config: params.config,
                agentId: params.runtimePolicyAgentId,
                workspaceDir: params.workspaceDir,
              })) ??
          prepareAgentRuntimeAuth({
            provider: params.provider,
            modelId: params.modelId,
            modelApi: params.model?.api,
            modelBaseUrl: params.model?.baseUrl,
            config: params.config,
            agentId: params.runtimePolicyAgentId,
            env: process.env,
            agentDir: params.agentDir,
            workspaceDir: params.workspaceDir,
            authProfileStore: runtimeAuthProfileStore,
            sessionAuthProfileId: params.authProfileId,
            sessionAuthProfileSource: params.authProfileIdSource,
            harnessId: harness.id,
            harnessRuntime: harness.id,
            harnessAuthBootstrap: harness.authBootstrap,
          }),
      };
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      return { ok: false as const, error };
    }
  };
  const initialAuth = params.reusableRuntimeAuthPlan
    ? {
        ok: true as const,
        auth: {
          plan: params.reusableRuntimeAuthPlan,
          attempts: [{ kind: "implicit", plan: params.reusableRuntimeAuthPlan }],
        } satisfies PreparedAgentRuntimeAuth,
      }
    : prepare(initialHarness!);
  if (!initialAuth.ok) {
    return initialAuth;
  }
  let runtimeAuthPreparation: PreparedAgentRuntimeAuth = initialAuth.auth;
  let selectedPreparedHarness = selectPreparedHarness(runtimeAuthPreparation.attempts);
  if (!params.reusableRuntimeAuthPlan && selectedPreparedHarness.id !== initialHarness?.id) {
    const preparedAuth = prepare(selectedPreparedHarness);
    if (!preparedAuth.ok) {
      return preparedAuth;
    }
    runtimeAuthPreparation = preparedAuth.auth;
    const confirmedHarness = selectPreparedHarness(runtimeAuthPreparation.attempts);
    if (confirmedHarness.id !== selectedPreparedHarness.id) {
      throw new Error(
        `${params.convergenceErrorPrefix ?? "Prepared compaction"} auth routes did not converge on one agent harness for ${params.provider}/${params.modelId}.`,
      );
    }
    selectedPreparedHarness = confirmedHarness;
  }
  return {
    ok: true,
    runtimeAuthProfileStore,
    runtimeAuthPreparation,
    selectedPreparedHarness,
    providerUsesProfileScopedModelMetadata: providerUsesCredentialScopedModelMetadata({
      ...params,
      provider: params.metadataProvider ?? params.provider,
    }),
  };
}
