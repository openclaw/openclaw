import type { ModelApi } from "../../../config/model-config-vocabulary.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { isUserModelAuthProfileId } from "../../../state/user-model-account-id.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agent-runtime-id.js";
import { resolveAgentDir } from "../../agent-scope-config.js";
import { ensureAuthProfileStoreWithoutExternalProfilesAsync } from "../../auth-profiles.js";
import { resolveRunEntryCliRuntime } from "../../embedded-agent-runner/run-entry-runtime.js";
import { createModelAuthAvailabilityResolver } from "../../model-auth-availability.js";
import type { ModelAuthAvailabilityEvaluation } from "../../model-auth-availability.types.js";
import { findModelInCatalog } from "../../model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../model-catalog.types.js";
import {
  getPublishedPreparedModelCatalogOwnerSnapshot,
  materializePreparedModelCatalogOwner,
} from "../../prepared-model-catalog.js";
import {
  getPreparedModelRuntimeAuthMaterializations,
  getPreparedModelRuntimeAuthStore,
} from "../../prepared-model-runtime-auth.js";
import { resolveEffectiveAgentRuntime } from "../../thinking-runtime.js";

const log = createSubsystemLogger("agents/spawn-billing-route");

export type SpawnResolvedAuth =
  | "api-key"
  | "oauth"
  | "token"
  | "native"
  | "unavailable"
  | "unknown";

export type SpawnBillingRoute = {
  resolvedRuntime: string;
  resolvedAuth: SpawnResolvedAuth;
  resolvedAuthProfile?: string;
};

function describeSpawnAuth(
  evaluation: Pick<
    ModelAuthAvailabilityEvaluation,
    "availability" | "selectedAuthMode" | "selectedProfileId" | "runtimeAuth"
  >,
  options: { cliBackend?: boolean } = {},
): Pick<SpawnBillingRoute, "resolvedAuth" | "resolvedAuthProfile"> {
  if (evaluation.availability === false) {
    return { resolvedAuth: "unavailable" };
  }
  if (evaluation.availability !== true) {
    return { resolvedAuth: "unknown" };
  }
  const profile = evaluation.selectedProfileId;
  const mode = evaluation.selectedAuthMode?.replaceAll("_", "-");
  const kindless = evaluation.runtimeAuth && !profile && options.cliBackend;
  const resolvedAuth: SpawnResolvedAuth =
    !kindless && (mode === "api-key" || mode === "oauth" || mode === "token")
      ? mode
      : evaluation.runtimeAuth || mode === "native-command"
        ? "native"
        : "unknown";
  return {
    resolvedAuth,
    ...(profile
      ? { resolvedAuthProfile: isUserModelAuthProfileId(profile) ? "personal account" : profile }
      : {}),
  };
}

type SpawnModelTransport = { api?: ModelApi; baseUrl?: string };

function resolveSpawnModelTransport(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
  owner?: { modelCatalog?: { entries: readonly ModelCatalogEntry[] } };
}): SpawnModelTransport {
  const entry = params.owner?.modelCatalog
    ? findModelInCatalog(params.owner.modelCatalog.entries, params.provider, params.model)
    : undefined;
  const configured = params.cfg.models?.providers?.[params.provider];
  const definition = configured?.models?.find((candidate) => candidate.id === params.model);
  const api = entry?.api ?? definition?.api ?? configured?.api;
  const baseUrl = entry?.baseUrl ?? configured?.baseUrl;
  return {
    ...(api ? { api } : {}),
    ...(typeof baseUrl === "string" && baseUrl ? { baseUrl } : {}),
  };
}

async function resolveSpawnRuntime(params: {
  cfg: OpenClawConfig;
  agentId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  transport: SpawnModelTransport;
}): Promise<{ id: string; cliBackend: boolean }> {
  const { cfg, agentId, provider, model } = params;
  const cli = resolveRunEntryCliRuntime({
    config: cfg,
    provider,
    model,
    agentId,
    authProfileId: params.authProfileId,
  });
  if (cli.useCliExecution) {
    return { id: cli.cliExecutionProvider, cliBackend: true };
  }
  try {
    const { selectAgentHarness } = await import("../../harness/selection.js");
    const harness = selectAgentHarness({
      provider,
      modelId: model,
      config: cfg,
      agentId,
      modelProvider: params.transport,
    });
    return { id: harness.id, cliBackend: false };
  } catch {
    const id = resolveEffectiveAgentRuntime({
      cfg,
      provider,
      modelId: model,
      modelApi: params.transport.api,
      modelBaseUrl: params.transport.baseUrl,
      agentId,
      mode: "execution",
    });
    return { id, cliBackend: false };
  }
}

type PreparedOwner = ReturnType<typeof materializePreparedModelCatalogOwner>;

async function evaluatePreparedSpawnAuth(params: {
  owner: PreparedOwner;
  preparedAuthStore: NonNullable<ReturnType<typeof getPreparedModelRuntimeAuthStore>>;
  agentId: string;
  provider: string;
  model: string;
  runtimeId: string;
  authProfileId?: string;
  transport: SpawnModelTransport;
}) {
  const { owner, provider, model, runtimeId } = params;
  const { prepareModelCatalogDecisions } = await import("../../model-catalog-decisions.js");
  const decisions = await prepareModelCatalogDecisions({
    cfg: owner.config,
    agentId: params.agentId,
    agentDir: owner.agentDir,
    workspaceDir: owner.workspaceDir,
    snapshot: owner.modelCatalog,
    metadataSnapshot: owner.metadataSnapshot,
    preparedAuthStore: params.preparedAuthStore,
    preparedRuntimeAuthModes: owner.authModes,
    preparedRuntimeAuthMaterializations: getPreparedModelRuntimeAuthMaterializations(owner),
    pluginRegistry: owner.pluginRegistry,
    observationConfig: owner.observationConfig,
    isCurrent: owner.isCurrent,
    ...(params.authProfileId
      ? { preferredProfileId: params.authProfileId, pinnedProfileId: params.authProfileId }
      : {}),
    profileProvider: provider,
  });
  const entry = findModelInCatalog(decisions.snapshot.entries, provider, model);
  const variants = decisions.snapshot.routeVariants.filter(
    (row) => row.provider === provider && row.id === model,
  );
  const host = decisions.evaluateEntry(
    entry ?? { provider, id: model, ...params.transport },
    variants.length ? variants : entry ? [entry] : undefined,
    runtimeId,
  );
  return entry ? decisions.evaluateNative(entry, host, runtimeId) : host;
}

export async function resolveSpawnBillingRoute(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  provider: string;
  model: string;
  authProfileId?: string;
}): Promise<SpawnBillingRoute> {
  const { cfg, agentId, provider, model } = params;
  const agentDir = resolveAgentDir(cfg, agentId);
  let owner: ReturnType<typeof materializePreparedModelCatalogOwner> | undefined;
  try {
    const prepared = getPublishedPreparedModelCatalogOwnerSnapshot({
      config: cfg,
      agentId,
      agentDir,
      workspaceDir: params.workspaceDir,
    });
    owner = prepared ? materializePreparedModelCatalogOwner(prepared) : undefined;
  } catch (error) {
    log.warn(
      `spawn billing route without prepared facts for ${provider}/${model}: ${String(error)}`,
    );
  }
  const transport = resolveSpawnModelTransport({ cfg, provider, model, owner });
  const runtime = await resolveSpawnRuntime({ ...params, transport });
  const resolvedRuntime = runtime.id;
  try {
    const preparedAuthStore = owner && getPreparedModelRuntimeAuthStore(owner);
    const evaluation =
      owner && preparedAuthStore
        ? await evaluatePreparedSpawnAuth({
            owner,
            preparedAuthStore,
            agentId,
            provider,
            model,
            runtimeId: resolvedRuntime,
            authProfileId: params.authProfileId,
            transport,
          })
        : createModelAuthAvailabilityResolver({
            cfg,
            agentId,
            agentDir,
            workspaceDir: params.workspaceDir,
            authStore: await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
              allowKeychainPrompt: false,
            }),
            externalCliProviderIds: [],
            ...(owner
              ? {
                  metadataSnapshot: owner.metadataSnapshot,
                  preparedRuntimeAuthModes: owner.authModes,
                }
              : {}),
          }).evaluateRuntimeModelAuth(provider, {
            modelId: model,
            runtimeId: resolvedRuntime,
            pinnedProfileId: params.authProfileId,
            ...transport,
          });
    if (
      !preparedAuthStore &&
      evaluation.availability === false &&
      resolvedRuntime !== OPENCLAW_AGENT_RUNTIME_ID
    ) {
      return { resolvedRuntime, resolvedAuth: "unknown" };
    }
    return {
      resolvedRuntime,
      ...describeSpawnAuth(evaluation, { cliBackend: runtime.cliBackend }),
    };
  } catch (error) {
    log.warn(`spawn billing route unresolved for ${provider}/${model}: ${String(error)}`);
    return { resolvedRuntime, resolvedAuth: "unknown" };
  }
}
