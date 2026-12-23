import type { Static } from "typebox";
import type { GatewayCompletionRouteSchema } from "../../packages/gateway-protocol/src/schema/model-runtime-options.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { formatAgentRuntimeName } from "../status/agent-runtime-label.js";
import { assertOperatorModelAllowed } from "./admitted-run-context.js";
import {
  resolveIsolatedCompletionRuntime,
  resolveIsolatedCompletionProvider,
} from "./isolated-completion-route.js";
import type { runIsolatedCompletion } from "./isolated-completion.js";
import { hasAvailableAuthForProvider } from "./model-auth.js";
import {
  prepareModelCatalogDecisions,
  type ModelCatalogDecisionParams,
} from "./model-catalog-decisions.js";
import { createModelCatalogSnapshotView } from "./model-catalog-view.js";
import type { ModelFallbackResultClassifier } from "./model-fallback-attempt.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { materializePreparedModelCatalogOwner } from "./prepared-model-catalog.js";
import {
  getPreparedModelRuntimeAuthStore,
  getPreparedModelRuntimeAuthMaterializations,
} from "./prepared-model-runtime-auth.js";
import { acquirePreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import { resolveSimpleCompletionSelectionForAgent } from "./simple-completion-selection.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";
import { resolveAutomaticUtilityRuntimeOverride } from "./utility-model.js";

export type UtilityCompletionAttempt = Pick<
  Parameters<typeof runIsolatedCompletion>[0],
  "provider" | "model" | "authProfileId" | "agentHarnessRuntimeOverride"
>;

function resolveUtilityCompletionForAgent(
  params: Parameters<typeof resolveSimpleCompletionSelectionForAgent>[0] & {
    preferredProfile?: string;
  },
) {
  const selection = resolveSimpleCompletionSelectionForAgent(params);
  if (!selection) {
    throw new Error(`No utility model configured for agent ${params.agentId}.`);
  }
  const inheritedRuntime = params.useUtilityModel
    ? resolveAutomaticUtilityRuntimeOverride({
        cfg: params.cfg,
        agentId: params.agentId,
        utilityProvider: selection.provider,
        utilityModelId: selection.modelId,
        sessionPrimary: params.sessionPrimary,
        ...(params.manifestPlugins
          ? {
              metadataSnapshot:
                "plugins" in params.manifestPlugins
                  ? params.manifestPlugins
                  : { plugins: params.manifestPlugins },
            }
          : {}),
      })
    : undefined;
  return {
    config: params.cfg,
    ...(params.sessionPrimary ? { sessionPrimary: params.sessionPrimary } : {}),
    provider: selection.provider,
    model: selection.modelId,
    authProfileId:
      selection.profileId ??
      (!params.sessionPrimary || params.sessionPrimary.primaryProvider === selection.provider
        ? params.preferredProfile
        : undefined),
    outputTextPolicy: "strict-visible" as const,
    thinkLevel: "off" as const,
    agentId: params.agentId,
    agentDir: selection.agentDir,
    ...(params.useUtilityModel ? { useUtilityModel: true as const } : {}),
    ...(inheritedRuntime ? { agentHarnessRuntimeOverride: inheritedRuntime } : {}),
  };
}

type SessionPrimary = Parameters<
  typeof resolveSimpleCompletionSelectionForAgent
>[0]["sessionPrimary"];

function inheritedUtilityProfile(
  provider: string,
  requested: { provider: string; authProfileId?: string },
  session?: SessionPrimary,
) {
  if (session?.primaryProvider === provider) {
    const profile = splitTrailingAuthProfile(session.primaryModelRef).profile;
    if (profile) {
      return profile;
    }
  }
  return provider === requested.provider ? requested.authProfileId : undefined;
}

export async function runUtilityCompletion(
  params: Parameters<typeof runIsolatedCompletion>[0] & {
    useUtilityModel?: boolean;
    sessionPrimary?: SessionPrimary;
    onAttempt?: (attempt: UtilityCompletionAttempt) => void;
    classifyResult?: ModelFallbackResultClassifier<
      Awaited<ReturnType<typeof runIsolatedCompletion>>
    >;
  },
  run?: typeof runIsolatedCompletion,
) {
  const { onAttempt, classifyResult, sessionPrimary, ...request } = params;
  const complete = run ?? (await import("./isolated-completion.js")).runIsolatedCompletion;
  const attempt = (candidate: Parameters<typeof runIsolatedCompletion>[0]) => {
    onAttempt?.(candidate);
    return complete(candidate);
  };
  const utility = params.useUtilityModel
    ? readUtilityModelSetting(params.config ?? {}, params.agentId)
    : undefined;
  const fallbacks = utility?.kind === "disabled" ? undefined : utility?.fallbacks;
  if (!fallbacks?.length) {
    if (params.useUtilityModel) {
      assertOperatorModelAllowed(params.operatorAuthority, {
        provider: params.provider,
        model: params.model,
      });
    }
    return await attempt(request);
  }
  const { runWithModelFallback } = await import("./model-fallback-runner.js");
  const cancel = new AbortController();
  const { assertCurrent } = params;
  const guarded = assertCurrent
    ? {
        assertCurrent: () => {
          try {
            assertCurrent();
          } catch (error) {
            cancel.abort(error);
            throw error;
          }
        },
      }
    : {};
  const result = await runWithModelFallback({
    cfg: params.config,
    agentId: params.agentId,
    agentDir: params.agentDir,
    provider: params.provider,
    model: params.model,
    requestedRouteResolution: "resolved",
    fallbacksOverride: fallbacks,
    abortSignal: params.abortSignal
      ? AbortSignal.any([params.abortSignal, cancel.signal])
      : cancel.signal,
    operatorAuthority: params.operatorAuthority,
    resolveAgentHarnessRuntimeOverride: (provider, model) =>
      provider === params.provider && model === params.model
        ? params.agentHarnessRuntimeOverride
        : undefined,
    skipAuthProfileRuntime: true,
    classifyResult,
    run: (provider, model, options) =>
      attempt({
        ...request,
        ...guarded,
        provider,
        model,
        ...(options?.modelRoutingProvenance.stage === "fallback"
          ? {
              authProfileId:
                options.configuredFallbackProfileId ??
                inheritedUtilityProfile(provider, params, sessionPrimary),
              agentHarnessRuntimeOverride: undefined,
            }
          : {}),
      }),
  });
  return result.result;
}

export async function prepareUtilityCompletionForAgent(
  params: Parameters<typeof resolveUtilityCompletionForAgent>[0],
) {
  const prepared = resolveUtilityCompletionForAgent(params);
  if (
    prepared.agentHarnessRuntimeOverride &&
    prepared.agentHarnessRuntimeOverride !== "claude-cli" &&
    (await hasAvailableAuthForProvider({
      provider: prepared.provider,
      cfg: params.cfg,
      modelId: prepared.model,
      agentDir: prepared.agentDir,
      preferredProfile: prepared.authProfileId,
    }))
  ) {
    delete prepared.agentHarnessRuntimeOverride;
  }
  return prepared;
}

export type UtilityCompletionRuntime = Static<typeof GatewayCompletionRouteSchema>;

export type UtilityCompletionRuntimeParams = Pick<
  ModelCatalogDecisionParams,
  | "cfg"
  | "agentId"
  | "agentDir"
  | "workspaceDir"
  | "metadataSnapshot"
  | "preparedAuthStore"
  | "preparedRuntimeAuthModes"
  | "preparedRuntimeAuthMaterializations"
  | "pluginRegistry"
  | "snapshot"
  | "isCurrent"
>;

export async function resolveUtilityCompletionRuntimeForAgent(
  params: UtilityCompletionRuntimeParams,
  preparedModel?: ReturnType<typeof resolveUtilityCompletionForAgent>,
): Promise<UtilityCompletionRuntime | undefined> {
  return await withPluginRuntimeGenerationScope(params, async () => {
    try {
      if (params.isCurrent?.() === false) {
        return undefined;
      }
      const prepared =
        preparedModel ??
        resolveUtilityCompletionForAgent({
          cfg: params.cfg,
          agentId: params.agentId,
          manifestPlugins: params.metadataSnapshot,
          useUtilityModel: true,
        });
      const { provider } = resolveIsolatedCompletionProvider(prepared);
      const entry =
        [...params.snapshot.entries, ...(params.snapshot.staticEntries ?? [])].find(
          (candidate) => candidate.provider === provider && candidate.id === prepared.model,
        ) ?? (preparedModel ? { provider, id: prepared.model, name: prepared.model } : undefined);
      if (!entry) {
        return undefined;
      }
      const variants = createModelCatalogSnapshotView(params.cfg, params.snapshot).variantsOf(
        entry,
      );
      const decisions = await prepareModelCatalogDecisions({
        ...params,
        preferredProfileId: prepared.authProfileId,
        pinnedProfileId: prepared.authProfileId,
        profileProvider: provider,
      });
      if (
        prepared.agentHarnessRuntimeOverride &&
        prepared.agentHarnessRuntimeOverride !== "claude-cli"
      ) {
        const direct = decisions.evaluateEntry(entry, variants, "openclaw");
        if (direct.availability === true) {
          delete prepared.agentHarnessRuntimeOverride;
        }
      }
      const runtime = await resolveIsolatedCompletionRuntime({
        ...prepared,
        agentDir: params.agentDir ?? prepared.agentDir,
        workspaceDir: params.workspaceDir,
        preparedAuth: params,
      });
      if (!runtime) {
        return undefined;
      }
      const host = decisions.evaluateEntry(entry, variants, runtime.id);
      const available = decisions.evaluateNative(entry, host, runtime.id);
      return (available.availability === true ||
        (preparedModel && available.unavailableReason === "cooldown")) &&
        decisions.isCurrent()
        ? {
            id: runtime.id,
            kind: runtime.kind,
            label: formatAgentRuntimeName(runtime.id, runtime.harnessLabel),
          }
        : undefined;
    } catch {
      return undefined;
    }
  });
}

export async function hasAvailableUtilityCompletionAuth(
  params: Awaited<ReturnType<typeof prepareUtilityCompletionForAgent>>,
) {
  await using lease = await acquirePreparedModelRuntimeSnapshot(params);
  return await lease.run(async () => {
    const snapshot = materializePreparedModelCatalogOwner(lease.snapshot);
    const setting = readUtilityModelSetting(params.config, params.agentId);
    const candidates = resolveModelCandidateChain({
      ...params,
      cfg: params.config,
      fallbacksOverride: setting.kind === "disabled" ? [] : setting.fallbacks,
      requestedRouteResolution: "resolved",
      manifestPlugins: snapshot.metadataSnapshot,
      allowPluginNormalization: false,
    });
    const preparedAuthStore = getPreparedModelRuntimeAuthStore(snapshot);
    if (!preparedAuthStore) {
      return true;
    }
    const runtimeParams = {
      ...snapshot,
      cfg: snapshot.config,
      agentId: params.agentId,
      snapshot: snapshot.modelCatalog,
      preparedAuthStore,
      preparedRuntimeAuthModes: snapshot.authModes,
      preparedRuntimeAuthMaterializations: getPreparedModelRuntimeAuthMaterializations(snapshot),
    };
    for (const [index, candidate] of candidates.entries()) {
      const prepared = {
        ...params,
        ...candidate,
        authProfileId:
          candidate.routeOrigin === "requested"
            ? params.authProfileId
            : (candidate.configuredFallbackProfileId ??
              inheritedUtilityProfile(candidate.provider, params, params.sessionPrimary)),
        agentHarnessRuntimeOverride: index === 0 ? params.agentHarnessRuntimeOverride : undefined,
      };
      if (await resolveUtilityCompletionRuntimeForAgent(runtimeParams, prepared)) {
        return true;
      }
    }
    return !snapshot.isCurrent();
  });
}
