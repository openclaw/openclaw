import fs from "node:fs/promises";
import type { ThinkLevel, ThinkingCatalogEntry } from "../../auto-reply/thinking.js";
import {
  createDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { generateSecureToken } from "../../infra/secure-random.js";
import {
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../../plugins/provider-auth-authority.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { prepareProviderRuntimeAuth } from "../../plugins/provider-runtime.js";
import { getRemoteSkillEligibility } from "../../skills/runtime/remote.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import { resolveSkillSnapshotExecutionFileHost } from "../../skills/runtime/skill-snapshot-provenance.js";
import { resolveUserPath } from "../../utils.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import {
  isCompactionSummaryRefusal,
  type CompactionSummaryRefusalMode,
} from "../compaction-summary-refusal.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { MissingProviderAuthError } from "../model-auth.js";
import { projectModelThinkingCompat } from "../model-catalog-lookup.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import { applyPreparedRuntimeAuthToModel } from "../provider-request-config.js";
import { protectPreparedProviderRuntimeAuth } from "../provider-runtime-auth-protection.js";
import { unwrapSecretSentinelsForProviderEgress } from "../provider-secret-egress.js";
import { materializePreparedRuntimeModel } from "../runtime-plan/materialize-model.js";
import {
  resolvePreparedRuntimeAuthAttempts,
  resolvePreparedRuntimeModelAuth,
} from "../runtime-plan/resolve-auth.js";
import { resolveSandboxContext } from "../sandbox/context.js";
import { withSandboxRuntimeStatusInWorker } from "../sandbox/runtime-status.js";
import type { SandboxContext } from "../sandbox/types.js";
import type { CompactionAppendPersistenceAsync } from "../sessions/session-compaction-persistence.js";
import { classifyCompactionReason, describeCompactionFailure } from "./compact-reasons.js";
import type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";
import { resolveEmbeddedCompactionThinkingLevel } from "./compaction-runtime-context.js";
import {
  prepareCompactionHarnessAuth,
  resolveCompactionRuntimeSelection,
} from "./compaction-runtime-preparation.js";
import { log } from "./logger.js";
import { resolveTieredModel } from "./model-resolution.js";
import { resolveModelAsync } from "./model.js";
import type { EmbeddedAgentCompactResult } from "./types.js";

export type PreparedCompactEmbeddedAgentSessionParams = CompactEmbeddedAgentSessionParams & {
  pluginExecutionAuthority?: import("../admitted-run-context.js").AdmittedRunOperatorAuthority;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  requestedRouteResolution?: "resolved";
  seedCompaction?: CompactionAppendPersistenceAsync;
  sandbox?: SandboxContext | null;
  summaryRefusal?: CompactionSummaryRefusalMode;
};

// Persistence intentionally drops runtime catalogs. Restore them before sandbox
// selection and delivery, while already-prepared turns keep their exact snapshot.
export async function hydratePersistedCompactionSkillsSnapshot(
  params: CompactEmbeddedAgentSessionParams,
  sessionAgentId: string,
) {
  const persistedSnapshot = params.skillsSnapshot;
  if (
    !persistedSnapshot ||
    persistedSnapshot.resolvedSkills !== undefined ||
    !(
      persistedSnapshot.prompt.trim() ||
      persistedSnapshot.discoverySkills?.length ||
      persistedSnapshot.librarySelections?.length
    )
  ) {
    return persistedSnapshot;
  }
  const skillRoots = persistedSnapshot.skillRoots;
  const { snapshot } = await resolveReusableWorkspaceSkillSnapshot({
    workspaceDir:
      skillRoots?.agentWorkspaceDir ??
      (params.config && hasAgentRosterProperty(params.config)
        ? resolveAgentWorkspaceDir(params.config, sessionAgentId)
        : (params.bootstrapWorkspaceDir ?? resolveUserPath(params.workspaceDir))),
    executionWorkspaceDir: skillRoots?.executionWorkspaceDir,
    executionWorkspaceFileHost: resolveSkillSnapshotExecutionFileHost(persistedSnapshot),
    config: params.config ?? {},
    agentId: sessionAgentId,
    existingSnapshot: persistedSnapshot,
    skillFilter: persistedSnapshot.skillFilter,
    skillOverrides: persistedSnapshot.skillOverrides,
    resolveEligibility: () => ({
      nodeSkills: persistedSnapshot.nodeSkillsEligibility,
      remote: getRemoteSkillEligibility({
        advertiseExecNode: persistedSnapshot.nodeSkillsEligibility?.canExec === true,
      }),
    }),
    watch: false,
    assertCurrent: () => params.abortSignal?.throwIfAborted(),
  });
  return snapshot;
}

export async function prepareDirectCompactionAttempt(
  params: PreparedCompactEmbeddedAgentSessionParams,
) {
  const startedAt = Date.now();
  const diagId =
    params.diagId?.trim() || `cmp-${Date.now().toString(36)}-${generateSecureToken(4)}`;
  const trigger = params.trigger ?? "manual";
  const attempt = params.attempt ?? 1;
  const maxAttempts = params.maxAttempts ?? 1;
  const runId = params.runId ?? params.sessionId;
  // Parent compaction model-call spans to the active run/harness trace when one
  // exists, otherwise start a fresh root. Compaction emits no intermediate span
  // of its own (unlike the run lifecycle, which backs its run trace with a
  // run.started span), so a child trace here would orphan the model call under a
  // phantom parent. The :compaction: runId/callId already distinguishes the span.
  const compactionModelCallTrace = freezeDiagnosticTraceContext(
    getActiveDiagnosticTraceContext() ?? createDiagnosticTraceContext(),
  );
  const diagnosticCompactionRunId = `${runId}:compaction:${diagId}`;
  let diagnosticModelCallSeq = 0;
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId);
  const {
    runtimePolicySessionKey,
    runtimePolicyAgentId,
    boundHarnessRuntime,
    selectedHarnessRuntimeOverride,
    runtimeModelAuth: { plan: reusableRuntimeAuthPlan, authProfileId, modelAuth: initialModelAuth },
    provider,
    runtimeProvider,
    contextConfigProvider,
    modelId,
  } = resolveCompactionRuntimeSelection({
    ...params,
    modelId: params.model,
    boundHarnessRuntime: params.agentHarnessId,
    preparedRuntimePlan: params.runtimePlan,
    providerMetadataOwners: params.preparedModelRuntime.metadataSnapshot?.owners,
  });
  // Keep the configured provider for harness policy, while auth/model loading below can
  // route OpenAI compaction through Codex OAuth when that runtime owns the session credentials.
  // Ensure the policy-selected harness plugin so selection can pick implicit codex.
  await ensureSelectedAgentHarnessPlugin({
    config: params.config,
    provider,
    modelId,
    agentId: runtimePolicyAgentId,
    sessionKey: runtimePolicySessionKey,
    agentHarnessId: boundHarnessRuntime,
    agentHarnessRuntimeOverride: selectedHarnessRuntimeOverride,
    workspaceDir: resolvedWorkspace,
    pluginRegistry: params.preparedModelRuntime.pluginRegistry!,
  });
  const fail = (
    reason: string,
    err?: unknown,
    explicitReasonClass?: "compaction_model_unresolved",
  ): EmbeddedAgentCompactResult => {
    const failureReason = explicitReasonClass ?? classifyCompactionReason(reason);
    const failure = err ? describeCompactionFailure(err) : undefined;
    log.warn(
      `[compaction-diag] end runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
        `diagId=${diagId} trigger=${trigger} provider=${provider}/${modelId} ` +
        `attempt=${attempt} maxAttempts=${maxAttempts} outcome=failed reason=${failureReason} ` +
        `durationMs=${Date.now() - startedAt}`,
    );
    return {
      ok: false,
      compacted: false,
      reason,
      failure: failure
        ? {
            reason: failure.reason,
            status: failure.status,
            code: failure.code,
            rawError: failure.rawError ?? failure.message,
            ...(isCompactionSummaryRefusal(err) ? { summaryRefused: true as const } : {}),
          }
        : undefined,
    };
  };
  const preparedModelRuntime = params.preparedModelRuntime;
  const { resolution: modelResolution } = await resolveTieredModel({
    abortSignal: params.abortSignal,
    provider: runtimeProvider,
    modelId,
    requestedRouteResolution: params.requestedRouteResolution,
    agentDir,
    config: params.config,
    workspaceDir: resolvedWorkspace,
    ...initialModelAuth,
    preparedModelRuntime,
  });
  const { model, error, authStorage, modelRegistry } = modelResolution;
  if (!model) {
    const reason = error ?? `Unknown model: ${runtimeProvider}/${modelId}`;
    return {
      ok: false as const,
      result: fail(reason, undefined, "compaction_model_unresolved"),
    };
  }
  // Overrides stay unset when no bound/planned/explicit harness resolved so auth-aware
  // selection can pick the credential-owning harness (codex for ChatGPT OAuth); native
  // transcript compaction stays gated on the selected prepared harness.
  const harnessAuth = await prepareCompactionHarnessAuth({
    ...params,
    provider,
    metadataProvider: runtimeProvider,
    modelId,
    model,
    reusableRuntimeAuthPlan,
    agentDir,
    workspaceDir: resolvedWorkspace,
    authProfileId,
    runtimePolicyAgentId,
    runtimePolicySessionKey,
    agentHarnessId: boundHarnessRuntime,
    agentHarnessRuntimeOverride: selectedHarnessRuntimeOverride,
  });
  if (!harnessAuth.ok) {
    params.abortSignal?.throwIfAborted();
    return {
      ok: false as const,
      result: fail(formatErrorMessage(harnessAuth.error), harnessAuth.error),
    };
  }
  const {
    runtimeAuthProfileStore,
    runtimeAuthPreparation,
    selectedPreparedHarness,
    providerUsesProfileScopedModelMetadata,
  } = harnessAuth;
  const preparedHarnessRuntime = selectedPreparedHarness.id;
  let resolvedAuthAttempt;
  try {
    resolvedAuthAttempt = await resolvePreparedRuntimeAuthAttempts({
      attempts: runtimeAuthPreparation.attempts,
      store: runtimeAuthProfileStore,
      modelId,
      model,
      materializeModel: async (materializeParams) =>
        (await materializePreparedRuntimeModel<ProviderRuntimeModel>({
          ...materializeParams,
          provider,
          modelId,
          config: params.config,
          workspaceDir: resolvedWorkspace,
          metadataSnapshot: preparedModelRuntime.metadataSnapshot,
          resolveModel: ({ config, authProfileId: profileId, authProfileMode }) =>
            resolveModelAsync(runtimeProvider, modelId, agentDir, config, {
              abortSignal: params.abortSignal,
              authStorage,
              modelRegistry,
              preparedModelRuntime,
              workspaceDir: resolvedWorkspace,
              modelIdSource: params.requestedRouteResolution === "resolved" ? "selected" : "input",
              skipAgentDiscovery: true,
              allowBundledStaticCatalogFallback: true,
              authProfileId: profileId,
              authProfileMode,
            }),
        })) ?? materializeParams.model,
      forceCredentialScopedDirectModelResolve: providerUsesProfileScopedModelMetadata,
      resolveAuth: async ({ attempt: preparedAttempt, model: attemptModel }) =>
        await resolvePreparedRuntimeModelAuth({
          plan: preparedAttempt.plan,
          model: attemptModel,
          cfg: params.config,
          store: runtimeAuthProfileStore,
          agentDir,
          workspaceDir: resolvedWorkspace,
          ...(preparedAttempt.allowAuthProfileFallback !== undefined
            ? { allowAuthProfileFallback: preparedAttempt.allowAuthProfileFallback }
            : {}),
          secretSentinels: true,
        }),
      errorMessage: `Prepared compaction auth attempts could not be resolved for ${provider}/${modelId}.`,
    });
    params.abortSignal?.throwIfAborted();
  } catch (err) {
    return { ok: false as const, result: fail(formatErrorMessage(err), err) };
  }
  const apiKeyInfo = resolvedAuthAttempt.auth;
  let runtimeModel: ProviderRuntimeModel = attachProviderAuthAuthority(
    resolvedAuthAttempt.model,
    getProviderAuthAuthority(apiKeyInfo),
  );
  let runtimeApiKey = apiKeyInfo.apiKey;
  const resolvedRuntimeAuthPlan = resolvedAuthAttempt.plan;
  let hasRuntimeAuthExchange = false;
  try {
    if (apiKeyInfo.apiKey) {
      const runtimeAuth = await prepareProviderRuntimeAuth({
        provider: runtimeModel.provider,
        config: params.config,
        workspaceDir: resolvedWorkspace,
        env: process.env,
        context: {
          config: params.config,
          agentDir,
          workspaceDir: resolvedWorkspace,
          env: process.env,
          provider: runtimeModel.provider,
          modelId,
          model: runtimeModel,
          apiKey: unwrapSecretSentinelsForProviderEgress(
            apiKeyInfo.apiKey,
            "provider runtime auth exchange",
          ),
          authMode: apiKeyInfo.mode,
          profileId: apiKeyInfo.profileId,
        },
      });
      params.abortSignal?.throwIfAborted();
      const preparedAuth = protectPreparedProviderRuntimeAuth({
        provider: runtimeModel.provider,
        preparedAuth: runtimeAuth,
      });
      runtimeModel = applyPreparedRuntimeAuthToModel(runtimeModel, preparedAuth);
      runtimeApiKey = preparedAuth?.apiKey ?? apiKeyInfo.apiKey;
      hasRuntimeAuthExchange = Boolean(preparedAuth?.apiKey);
      if (!runtimeApiKey) {
        throw new Error(`Provider "${runtimeModel.provider}" runtime auth returned no apiKey.`);
      }
      authStorage.setRuntimeApiKey(runtimeModel.provider, runtimeApiKey);
    } else if (apiKeyInfo.mode !== "aws-sdk") {
      throw new MissingProviderAuthError(runtimeModel.provider, apiKeyInfo);
    }
  } catch (err) {
    return { ok: false as const, result: fail(formatErrorMessage(err), err) };
  }
  const thinkingCompat = projectModelThinkingCompat(runtimeModel.compat);
  const thinkingCatalogEntry = {
    provider: runtimeModel.provider,
    id: runtimeModel.id,
    api: runtimeModel.api,
    reasoning: runtimeModel.reasoning,
    ...(runtimeModel.thinkingLevelMap ? { thinkingLevelMap: runtimeModel.thinkingLevelMap } : {}),
    params: runtimeModel.params,
    ...(thinkingCompat ? { compat: thinkingCompat } : {}),
  } satisfies ThinkingCatalogEntry;
  const thinkLevel = resolveEmbeddedCompactionThinkingLevel({
    config: params.config,
    provider: runtimeModel.provider,
    modelId: runtimeModel.id,
    inheritedLevel: params.thinkLevel,
    compactionThinkingDefault: runtimeModel.compactionThinkingDefault,
    catalog: [thinkingCatalogEntry],
    agentId: runtimePolicyAgentId,
    sessionKey: runtimePolicySessionKey,
    agentRuntime: preparedHarnessRuntime,
  });

  await fs.mkdir(resolvedWorkspace, { recursive: true });
  const sessionKey = params.sessionKey?.trim() || params.sessionId;
  const sandboxSessionKey = params.sandboxSessionKey?.trim() || sessionKey;
  const sandboxAgentId =
    params.sandboxAgentId ?? (sandboxSessionKey === sessionKey ? sessionAgentId : undefined);
  const assertCurrent = () => params.abortSignal?.throwIfAborted();
  const skillsSnapshot = await hydratePersistedCompactionSkillsSnapshot(params, sessionAgentId);
  assertCurrent();
  const sandbox =
    params.sandbox === undefined
      ? await withSandboxRuntimeStatusInWorker(
          { cfg: params.config, agentId: sandboxAgentId, sessionKey: sandboxSessionKey },
          { env: process.env, cwd: process.cwd(), assertCurrent },
          async (preparedRuntimeStatus) =>
            resolveSandboxContext({
              config: params.config,
              agentId: sandboxAgentId,
              execOverrides: params.execOverrides,
              sessionKey: sandboxSessionKey,
              workspaceDir: resolvedWorkspace,
              skillsSnapshot,
              assertCurrent,
              preparedRuntimeStatus,
            }),
        )
      : params.sandbox;
  const releaseSandbox = () => {
    if (params.sandbox === undefined) {
      sandbox?.[Symbol.dispose]?.();
    }
  };
  try {
    const effectiveWorkspace =
      sandbox?.enabled && sandbox.workspaceAccess !== "rw"
        ? sandbox.workspaceDir
        : resolvedWorkspace;
    const requestedCwd = params.cwd ? resolveUserPath(params.cwd) : undefined;
    if (sandbox?.enabled && requestedCwd && requestedCwd !== resolvedWorkspace) {
      throw new Error(
        "cwd override is not supported for sandboxed embedded compaction runs; omit cwd or use the agent workspace as cwd",
      );
    }
    const effectiveCwd = sandbox?.enabled
      ? effectiveWorkspace
      : (requestedCwd ?? effectiveWorkspace);
    await fs.mkdir(effectiveWorkspace, { recursive: true });
    return {
      ok: true as const,
      value: {
        params: { ...params, skillsSnapshot },
        diagId,
        trigger,
        attempt,
        maxAttempts,
        runId,
        compactionModelCallTrace,
        diagnosticCompactionRunId,
        nextDiagnosticModelCallId: () =>
          `${diagnosticCompactionRunId}:model:${(diagnosticModelCallSeq += 1)}`,
        agentDir,
        provider,
        contextConfigProvider,
        modelId,
        preparedHarnessRuntime,
        thinkLevel,
        attemptedThinking: new Set<ThinkLevel>(),
        fail,
        authStorage,
        modelRegistry,
        runtimeModel,
        apiKeyInfo,
        runtimeApiKey,
        resolvedRuntimeAuthPlan,
        hasRuntimeAuthExchange,
        resolvedWorkspace,
        sandboxSessionKey,
        sandboxAgentId,
        sandbox,
        effectiveWorkspace,
        effectiveCwd,
        sessionAgentId,
        releaseSandbox,
      },
    };
  } catch (preparationError) {
    releaseSandbox();
    throw preparationError;
  }
}

export type DirectCompactionPreparation = Extract<
  Awaited<ReturnType<typeof prepareDirectCompactionAttempt>>,
  { ok: true }
>["value"];
