import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentDir, resolveAgentWorkspaceDir, resolveDefaultAgentId } from "./agent-scope.js";
import { refreshAuthProfileQuotaReserves } from "./auth-profiles/quota-reserve-refresh.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveEmbeddedCliBackendDispatchEligibilityAsync } from "./embedded-agent-runner/cli-backend-dispatch-eligibility.js";
import {
  resolveAgentHarnessSelectionDecision,
  type AgentHarnessSelectionDecision,
} from "./harness/selection-decision.js";
import type { ModelCatalogDecisionParams } from "./model-catalog-decisions.js";
import {
  createModelCatalogSnapshotView,
  listModelCatalogObservedRoutes,
} from "./model-catalog-view.js";
import {
  isCliRuntimeAliasForProvider,
  resolveCliRuntimeExecutionProvider,
} from "./model-runtime-aliases.js";
import {
  canRunPreparedAgentRuntimeAuthAttempt,
  prepareAgentRuntimeAuth,
  preparedAgentRuntimeProfileAttemptHasCandidate,
} from "./runtime-plan/prepare-auth.js";
import type {
  PreparedAgentRuntimeAuthAttempt,
  AgentRuntimeAuthPlan,
} from "./runtime-plan/types.js";

export function resolveIsolatedCompletionProvider(params: {
  provider: string;
  config: OpenClawConfig;
  agentHarnessRuntimeOverride?: string;
}): { provider: string; runtimeOverride?: string } {
  const canonicalProvider = resolveCliRuntimeCanonicalProvider({
    runtime: params.provider,
    config: params.config,
    includeSetupRegistry: true,
  });
  const runtimeOverride =
    params.agentHarnessRuntimeOverride ?? (canonicalProvider ? params.provider : undefined);
  return {
    provider: canonicalProvider ?? params.provider,
    ...(runtimeOverride ? { runtimeOverride } : {}),
  };
}

export async function resolveIsolatedCompletionRoute(params: {
  config: OpenClawConfig;
  provider: string;
  model: string;
  authProfileId?: string;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  runtimeOverride?: string;
  explicitRuntimeOverride?: string;
  preparedAuthStore?: AuthProfileStore;
}): Promise<{ selection: AgentHarnessSelectionDecision; cliOwner?: string }> {
  const selection = resolveAgentHarnessSelectionDecision({
    provider: params.provider,
    modelId: params.model,
    config: params.config,
    agentId: params.agentId,
    agentHarnessRuntimeOverride: params.runtimeOverride,
  });
  const runtime = params.runtimeOverride ?? selection.policy.runtime;
  if (isCliRuntimeAliasForProvider({ runtime, provider: params.provider, cfg: params.config })) {
    return { selection, cliOwner: runtime };
  }
  if (params.explicitRuntimeOverride) {
    return { selection };
  }
  const cliOwner =
    resolveCliRuntimeExecutionProvider({
      provider: params.provider,
      cfg: params.config,
      agentId: params.agentId,
      modelId: params.model,
      authProfileId: params.authProfileId,
      preparedAuthStore: params.preparedAuthStore,
    }) ??
    (
      await resolveEmbeddedCliBackendDispatchEligibilityAsync({
        provider: params.provider,
        model: params.model,
        agentId: params.agentId,
        authProfileId: params.authProfileId,
        config: params.config,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        preparedAuthStore: params.preparedAuthStore,
      })
    )?.provider;
  if (cliOwner) {
    return { selection, cliOwner };
  }
  if (
    selection.builtIn ||
    selection.selectedReason !== "forced_plugin" ||
    selection.policy.runtimeSource !== "implicit" ||
    !selection.harness.loadModelCatalog
  ) {
    return { selection };
  }
  const harnessId = selection.harness.id;
  const { getPublishedPreparedModelCatalogOwnerSnapshot } =
    await import("./prepared-model-catalog.js");
  const catalog = await getPublishedPreparedModelCatalogOwnerSnapshot({
    config: params.config,
    agentId: params.agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
  })
    ?.loadNativeModelCatalog?.({
      provider: params.provider,
      modelId: params.model,
      runtime: harnessId,
    })
    .catch(() => undefined);
  const listed = [...(catalog?.entries ?? []), ...(catalog?.routeVariants ?? [])].filter(
    (entry) => entry.nativeRuntime === harnessId && entry.provider === params.provider,
  );
  if (listed.length === 0 || listed.some((entry) => entry.id === params.model)) {
    return { selection };
  }
  return {
    selection: resolveAgentHarnessSelectionDecision({
      provider: params.provider,
      modelId: params.model,
      config: params.config,
      agentId: params.agentId,
      agentHarnessRuntimeOverride: "openclaw",
    }),
  };
}

export type IsolatedCompletionRuntime = {
  id: string;
  kind: "api" | "cli" | "harness";
  harnessLabel?: string;
};

export function selectIsolatedHarnessAuthAttempt(
  attempt: PreparedAgentRuntimeAuthAttempt,
): PreparedAgentRuntimeAuthAttempt {
  if (attempt.kind !== "profile") {
    return attempt;
  }
  return {
    ...attempt,
    plan: {
      ...attempt.plan,
      forwardedAuthProfileId: attempt.profileId,
      forwardedAuthProfileCandidateIds: [attempt.profileId],
    },
  };
}

export function resolveIsolatedCompletionAuthorizationOwner(
  plan: AgentRuntimeAuthPlan | undefined,
) {
  return plan?.harnessAuthProvider &&
    (plan.modelRoute?.authRequirement !== "api-key" || plan.selectedAuthMode === "oauth")
    ? ("harness" as const)
    : ("host" as const);
}

export async function resolveIsolatedCompletionRuntime(params: {
  config?: OpenClawConfig;
  provider: string;
  model: string;
  authProfileId?: string;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  agentHarnessRuntimeOverride?: string;
  preparedAuth?: Pick<
    ModelCatalogDecisionParams,
    "preparedAuthStore" | "metadataSnapshot" | "snapshot"
  >;
}): Promise<IsolatedCompletionRuntime | undefined> {
  const config = params.config ?? {};
  try {
    const agentId = params.agentId ?? resolveDefaultAgentId(config);
    const { provider, runtimeOverride } = resolveIsolatedCompletionProvider({
      provider: params.provider,
      config,
      agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride,
    });
    const route = await resolveIsolatedCompletionRoute({
      config,
      provider,
      model: params.model,
      authProfileId: params.authProfileId,
      agentId,
      agentDir: params.agentDir ?? resolveAgentDir(config, agentId),
      workspaceDir: params.workspaceDir ?? resolveAgentWorkspaceDir(config, agentId),
      runtimeOverride,
      explicitRuntimeOverride: params.agentHarnessRuntimeOverride,
      preparedAuthStore: params.preparedAuth?.preparedAuthStore,
    });
    if (route.cliOwner) {
      return { id: route.cliOwner, kind: "cli" };
    }
    const { harness, selectedHarnessId } = route.selection;
    if (!harness) {
      return { id: selectedHarnessId, kind: "api" };
    }
    if (!harness.runIsolatedCompletionV2 && !harness.runIsolatedCompletion) {
      return undefined;
    }
    if (harness.resolveIsolatedCompletionRuntime) {
      let authorizationOwner: "host" | "harness" = "host";
      if (harness.runIsolatedCompletionV2 && harness.authBootstrap === "harness") {
        const prepared = params.preparedAuth;
        if (!prepared) {
          return undefined;
        }
        const variants = createModelCatalogSnapshotView(config, prepared.snapshot).variantsOf({
          provider,
          id: params.model,
        });
        if (!params.authProfileId) {
          await refreshAuthProfileQuotaReserves({
            cfg: config,
            store: prepared.preparedAuthStore,
            agentDir: params.agentDir,
            providers: [provider],
            route: { modelId: params.model },
          });
        }
        const { attempts } = prepareAgentRuntimeAuth({
          provider,
          modelId: params.model,
          observedRoutes: variants ? listModelCatalogObservedRoutes(variants) : undefined,
          config,
          agentId,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          metadataSnapshot: prepared.metadataSnapshot,
          authProfileStore: prepared.preparedAuthStore,
          sessionAuthProfileId: params.authProfileId,
          sessionAuthProfileSource: params.authProfileId ? "user" : undefined,
          ...(params.authProfileId ? { allowAuthProfileFallback: false } : {}),
          harnessId: harness.id,
          harnessRuntime: harness.id,
          harnessAuthBootstrap: harness.authBootstrap,
        });
        const selectedAttempt = attempts.find((candidate) => {
          const attempt = selectIsolatedHarnessAuthAttempt(candidate);
          return (
            canRunPreparedAgentRuntimeAuthAttempt({ attempt, priorProfileAttempted: false }) &&
            (attempt.kind !== "profile" ||
              preparedAgentRuntimeProfileAttemptHasCandidate({
                attempt,
                store: prepared.preparedAuthStore,
                modelId: params.model,
              }))
          );
        });
        if (!selectedAttempt) {
          return undefined;
        }
        authorizationOwner = resolveIsolatedCompletionAuthorizationOwner(selectedAttempt.plan);
      }
      if (harness.resolveIsolatedCompletionRuntime({ authorizationOwner }) === "openclaw") {
        return { id: "openclaw", kind: "api" };
      }
    }
    return { id: selectedHarnessId, kind: "harness", harnessLabel: harness.label };
  } catch {
    return undefined;
  }
}
