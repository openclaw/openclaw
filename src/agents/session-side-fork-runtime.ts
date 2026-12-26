import {
  buildReplyUsageState,
  recordReplyUsageState,
} from "../auto-reply/reply/reply-usage-state.js";
import type { SessionEntry as StoredSessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitTrustedDiagnosticEvent, isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import type { Model } from "../llm/types.js";
import { resolveModelCostConfig } from "../model-catalog/usage-pricing.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { estimateAggregateUsageCostAsync } from "../utils/usage-format.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { createEmptyAuthProfileStore } from "./auth-profiles/runtime-snapshot-owner.js";
import { resolveSessionAuthSelection } from "./auth-profiles/session-override.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { reconcileAuthProfileQuotaBlocks } from "./auth-profiles/usage.js";
import { createNativeModelOwnedRuntimeModel } from "./defaults.js";
import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import { loadRunAuthProfileStore } from "./embedded-agent-runner/run/auth-plan.js";
import {
  preparePluginHarnessToolPolicies,
  resolvePluginHarnessPolicyToolsAllow,
} from "./harness/execution-environment.js";
import { readSessionRuntimeOwnershipAsync } from "./harness/session-runtime-ownership.js";
import type {
  AgentHarness,
  AgentHarnessSessionRuntimeOwnership,
  AgentHarnessSideQuestionParamsV2,
} from "./harness/types.js";
import {
  acquirePublishedPreparedModelRuntime,
  type PreparedModelRuntimeSnapshot,
  type PreparedModelRuntimeStores,
} from "./prepared-model-runtime.js";
import { buildAgentRuntimeAuthPlan } from "./runtime-plan/auth.js";
import { materializePreparedRuntimeModel } from "./runtime-plan/materialize-model.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";
import {
  resolvePreparedRuntimeAuthAttempts,
  resolvePreparedRuntimeModelAuth,
} from "./runtime-plan/resolve-auth.js";
import type { AgentRuntimeAuthPlan } from "./runtime-plan/types.js";
import type { SandboxContext } from "./sandbox/types.js";
import type { SessionForkRequester } from "./session-fork-requester.js";
import { hasBillableUsage, toDiagnosticUsage, type NormalizedUsage } from "./usage.js";

export async function prepareSideForkRuntimeAuth(params: {
  cfg: OpenClawConfig;
  model: Model;
  agentId?: string;
  agentDir: string;
  workspaceDir?: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  harnessId?: string;
  harnessAuthBootstrap?: AgentHarness["authBootstrap"];
  inheritedAuthDir?: string;
}) {
  const { model } = params;
  const { store, preferredProfileId } = await loadRunAuthProfileStore({
    provider: model.provider,
    modelId: model.id,
    modelApi: model.api,
    config: params.cfg,
    agentId: params.agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    authProfileId: params.authProfileId,
    authProfileIdSource: params.authProfileIdSource,
    inheritedAuthDir: params.inheritedAuthDir,
    pluginHarnessOwnsTransport: Boolean(params.harnessId && params.harnessId !== "openclaw"),
  });
  const authParams = {
    provider: model.provider,
    modelId: model.id,
    modelApi: model.api,
    modelBaseUrl: model.baseUrl,
    config: params.cfg,
    agentId: params.agentId,
    agentDir: params.agentDir,
    env: process.env,
    workspaceDir: params.workspaceDir,
    authProfileStore: store,
    sessionAuthProfileId: preferredProfileId,
    sessionAuthProfileSource: params.authProfileIdSource,
    harnessId: params.harnessId,
    harnessRuntime: params.harnessId,
    harnessAuthBootstrap: params.harnessAuthBootstrap,
  } satisfies Parameters<typeof prepareAgentRuntimeAuth>[0];
  await reconcileAuthProfileQuotaBlocks(authParams);
  return { store, preparation: prepareAgentRuntimeAuth(authParams) };
}

type SideForkRuntimeAuthPreparation = ReturnType<typeof prepareAgentRuntimeAuth>;

type SideForkRuntimeModelMaterialization = {
  abortSignal?: AbortSignal;
  provider: string;
  modelId: string;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  authStorage: PreparedModelRuntimeStores["authStorage"];
  modelRegistry: PreparedModelRuntimeStores["modelRegistry"];
};

async function materializeSideForkRuntimeModel(
  params: SideForkRuntimeModelMaterialization & {
    plan: AgentRuntimeAuthPlan;
    model: Model;
    forceResolve?: boolean;
  },
): Promise<Model> {
  const { agentDir, config: cfg, workspaceDir } = params.preparedModelRuntime;
  return (
    (await materializePreparedRuntimeModel({
      plan: params.plan,
      provider: params.provider,
      modelId: params.modelId,
      config: cfg,
      workspaceDir,
      metadataSnapshot: params.preparedModelRuntime.metadataSnapshot,
      model: params.model,
      forceResolve: params.forceResolve,
      resolveModel: ({ config, authProfileId, authProfileMode }) =>
        resolveModelAsync(params.provider, params.modelId, agentDir, config, {
          abortSignal: params.abortSignal,
          modelIdSource: "selected",
          authStorage: params.authStorage,
          modelRegistry: params.modelRegistry,
          skipAgentDiscovery: true,
          allowBundledStaticCatalogFallback: true,
          preparedModelRuntime: params.preparedModelRuntime,
          workspaceDir,
          authProfileId,
          authProfileMode,
        }),
    })) ?? params.model
  );
}

export async function resolveSideForkPreparedRuntimeAuth(
  params: SideForkRuntimeModelMaterialization & {
    preparation: SideForkRuntimeAuthPreparation;
    model: Model;
    authProfileStore: AuthProfileStore;
  },
) {
  const { agentDir, config: cfg, workspaceDir } = params.preparedModelRuntime;
  return resolvePreparedRuntimeAuthAttempts({
    attempts: params.preparation.attempts,
    store: params.authProfileStore,
    modelId: params.modelId,
    model: params.model,
    materializeModel: ({ plan, model, forceResolve }) =>
      materializeSideForkRuntimeModel({ ...params, plan, model, forceResolve }),
    resolveAuth: async ({ attempt, model }) =>
      await resolvePreparedRuntimeModelAuth({
        plan: attempt.plan,
        model,
        cfg,
        store: params.authProfileStore,
        agentDir,
        workspaceDir,
        ...(attempt.allowAuthProfileFallback !== undefined
          ? { allowAuthProfileFallback: attempt.allowAuthProfileFallback }
          : {}),
        secretSentinels: true,
      }),
    errorMessage: "Side fork prepared auth attempts could not be resolved.",
  });
}

export async function resolveRuntimeModel(params: {
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  provider: string;
  model: string;
  agentId: string;
  sessionEntry?: StoredSessionEntry;
  sessionKey?: string;
  isNewSession: boolean;
  harnessId?: string;
  harnessAuthBootstrap?: AgentHarness["authBootstrap"];
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
}): Promise<{
  model: Model;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  authProfileStore: AuthProfileStore;
  runtimeAuthPreparation: SideForkRuntimeAuthPreparation;
  authStorage: PreparedModelRuntimeStores["authStorage"];
  modelRegistry: PreparedModelRuntimeStores["modelRegistry"];
  nativeOwnership?: AgentHarnessSessionRuntimeOwnership;
}> {
  const preparedModelRuntime = params.preparedModelRuntime;
  const { config: cfg, agentDir, workspaceDir } = preparedModelRuntime;
  const nativeOwnership = await readSessionRuntimeOwnershipAsync({ ...params, config: cfg });
  const modelRef = nativeOwnership?.modelRef ?? params;
  const { authStorage, modelRegistry } = preparedModelRuntime.createStores();
  const withoutOpenClawAuth = (provider: string, modelId: string) => {
    const plan = buildAgentRuntimeAuthPlan({
      provider,
      modelId,
      config: cfg,
      workspaceDir,
      metadataSnapshot: preparedModelRuntime.metadataSnapshot,
      harnessId: params.harnessId,
      allowHarnessAuthProfileForwarding: false,
    });
    const runtimeAuthPreparation: SideForkRuntimeAuthPreparation = {
      plan,
      attempts: [{ kind: "implicit", plan }],
    };
    return {
      authProfileStore: createEmptyAuthProfileStore(),
      runtimeAuthPreparation,
      authStorage,
      modelRegistry,
    };
  };
  if (nativeOwnership?.auth === "native") {
    return {
      ...withoutOpenClawAuth(modelRef.provider, modelRef.model),
      model: createNativeModelOwnedRuntimeModel({
        provider: modelRef.provider,
        modelId: modelRef.model,
      }),
      nativeOwnership,
    };
  }
  const resolution = await resolveModelAsync(modelRef.provider, modelRef.model, agentDir, cfg, {
    abortSignal: params.abortSignal,
    authStorage,
    modelRegistry,
    preparedModelRuntime,
    workspaceDir,
    skipAgentDiscovery: true,
    allowBundledStaticCatalogFallback: true,
    preferBundledStaticCatalogTransport: Boolean(
      params.harnessId && params.harnessId !== "openclaw",
    ),
  });
  let model = resolution.model;
  if (!model) {
    throw new Error(resolution.error ?? `Unknown model: ${modelRef.provider}/${modelRef.model}`);
  }
  const runtimeProvider = model.provider;
  const runtimeModelId = model.id;

  const authSelection = await resolveSessionAuthSelection({
    cfg,
    provider: runtimeProvider,
    modelId: runtimeModelId,
    agentId: params.agentId,
    agentDir,
    sessionEntry: params.sessionEntry,
    sessionKey: params.sessionKey,
    isNewSession: params.isNewSession,
  });
  if (authSelection?.nativeLogin) {
    return {
      ...withoutOpenClawAuth(runtimeProvider, runtimeModelId),
      model,
      authProfileId: authSelection.profileId,
      authProfileIdSource: authSelection.source,
      nativeOwnership,
    };
  }
  const { store: authProfileStore, preparation: runtimeAuthPreparation } =
    await prepareSideForkRuntimeAuth({
      cfg,
      model,
      agentId: params.agentId,
      agentDir,
      workspaceDir,
      authProfileId: authSelection?.profileId,
      authProfileIdSource: authSelection?.source,
      harnessId: params.harnessId,
      harnessAuthBootstrap: params.harnessAuthBootstrap,
      inheritedAuthDir: preparedModelRuntime.inheritedAuthDir,
    });
  model = await materializeSideForkRuntimeModel({
    abortSignal: params.abortSignal,
    provider: runtimeProvider,
    modelId: runtimeModelId,
    preparedModelRuntime,
    authStorage,
    modelRegistry,
    plan: runtimeAuthPreparation.plan,
    model,
  });
  return {
    model,
    authProfileId: runtimeAuthPreparation.plan.forwardedAuthProfileId,
    authProfileIdSource: runtimeAuthPreparation.plan.forwardedAuthProfileSource,
    authProfileStore,
    runtimeAuthPreparation,
    authStorage,
    modelRegistry,
    nativeOwnership,
  };
}

export type SessionSideForkParams = Omit<
  AgentHarnessSideQuestionParamsV2,
  | "hostCapabilities"
  | "sandbox"
  | "preparedModelRuntime"
  | "runtimeModel"
  | "preparedRuntimeAuth"
  | "expectedSessionRuntimeOwnership"
  | "preparedWebSearchPolicy"
  | "sessionId"
  | "sessionFile"
  | "agentId"
  | "workspaceDir"
  | "toolsAllow"
  | "toolCalls"
  | "authProfileId"
  | "authProfileIdSource"
  | "prepareIsolatedSideQuestion"
> & {
  agentId: string;
  /** Owner label for the OpenClaw fork run (for example `btw` or `plugin:<id>`). */
  owner: string;
  /**
   * User message the OpenClaw fork appends to the session history. A `sideQuestion` is wrapped as a
   * /btw question, with the prompt of the session's in-progress run as reference text.
   */
  prompt: string | { sideQuestion: string };
  /** Tools the fork must be allowed to run; the fork is refused when policy denies one. */
  tools: readonly string[];
  /** Tools the fork may run when the requester's tool policy allows them. */
  optionalTools?: readonly string[];
  /**
   * `latest-turn` forks on the model that served the session's latest turn (plugin forks). By
   * default the fork runs on `provider`/`model`, the caller's current selection.
   */
  forkModel?: "latest-turn";
  sideForkHistory?: "recent";
  /** Side questions from independent chats may run concurrently within the background budget. */
  concurrentOwner?: true;
  /**
   * Side effects stay off: the embedded fork runs read-only with session reads scoped to this
   * session, and native harnesses, whose own tools cannot be narrowed to the optional read-only
   * list, get no tool calls.
   */
  readOnly?: true;
  /** The person picked this model; refuse instead of running a runtime that keeps its own model. */
  explicitModel?: true;
  requester?: SessionForkRequester;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  allowGatewaySubagentBinding?: boolean;
  authorityRunId?: string;
};

export async function prepareSideForkHarnessToolPolicies(
  params: SessionSideForkParams & {
    sessionId: string;
    runtimeModel: Model;
    nativeOwnership?: AgentHarnessSessionRuntimeOwnership;
    sandbox: SandboxContext | null;
  },
) {
  const policies = await preparePluginHarnessToolPolicies(
    {
      ...params,
      config: params.cfg,
      provider: params.runtimeModel.provider,
      modelId: params.runtimeModel.id,
    },
    undefined,
    undefined,
    params.nativeOwnership
      ? (params.nativeOwnership.modelRef ?? null)
      : { provider: params.runtimeModel.provider, model: params.runtimeModel.id },
  );
  return {
    toolsAllow: resolvePluginHarnessPolicyToolsAllow(policies),
    webSearchPolicy: policies.webSearchPolicy,
  };
}

export async function withSideForkPreparedRuntime<T>(
  input: Parameters<typeof acquirePublishedPreparedModelRuntime>[0],
  run: (snapshot: PreparedModelRuntimeSnapshot) => Promise<T>,
): Promise<T> {
  return await runWithAsyncWorkResources(async (onAcquired, captureWorkContext) => {
    const lease = await acquirePublishedPreparedModelRuntime(input);
    onAcquired({ release: () => lease[Symbol.asyncDispose]() });
    return lease.run(() =>
      withPluginRuntimeGenerationScope(lease.snapshot, () => {
        captureWorkContext();
        return run(lease.snapshot);
      }),
    );
  });
}

/**
 * Publishes a side answer's usage for the inbound run's reply hooks. Set `diagnostics: false` when
 * the run that produced the answer already emitted its model-usage diagnostic.
 */
export async function recordSideForkUsage(
  params: SessionSideForkParams,
  input: {
    model: Pick<Model, "provider" | "id">;
    agentId: string;
    sessionId: string;
    diagnostics?: false;
  },
  usage?: NormalizedUsage,
): Promise<void> {
  if (!hasBillableUsage(usage)) {
    return;
  }
  const { model, agentId, sessionId } = input;
  const usageState = buildReplyUsageState({
    config: params.cfg,
    turnUsd: await estimateAggregateUsageCostAsync({
      usage,
      prepareCost: () =>
        resolveModelCostConfig({
          provider: model.provider,
          model: model.id,
          config: params.cfg,
          agentDir: params.agentDir,
        }),
    }),
    agentId,
    sessionId,
    provider: model.provider,
    model: model.id,
    chatType: params.chatType,
    usage,
  });
  recordReplyUsageState(params.opts?.runId, usageState);
  if (input.diagnostics !== false && isDiagnosticsEnabled(params.cfg)) {
    emitTrustedDiagnosticEvent({
      type: "model.usage",
      sessionKey: params.sessionKey,
      sessionId,
      channel: params.messageChannel,
      agentId,
      provider: model.provider,
      model: model.id,
      usage: toDiagnosticUsage(usage),
      costUsd: usageState.turnUsd,
    });
  }
}
