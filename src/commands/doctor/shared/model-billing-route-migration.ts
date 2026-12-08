import {
  collectConfiguredModelRefs,
  visitModelSelectorRefs,
} from "@openclaw/model-catalog-core/configured-model-refs";
import {
  listAgentEntries,
  listAgentIds,
  tryResolveSoleAgentId,
} from "../../../agents/agent-scope-config.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveAgentEffectiveModelPrimary,
  resolveAgentModelFallbacksOverride,
  resolveSubagentModelConfigSelectionResult,
  resolveSubagentSpawnModelFallbacksOverride,
} from "../../../agents/agent-scope.js";
import { loadAuthProfileStoreForSecretsRuntimeAsync } from "../../../agents/auth-profiles/store-runtime.js";
import { DEFAULT_PROVIDER } from "../../../agents/defaults.js";
import { createModelAuthAvailabilityResolver } from "../../../agents/model-auth-availability.js";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../../../agents/model-selection-shared.js";
import { resolveProviderModelRouteAuthRequirement } from "../../../agents/provider-model-route-auth.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import { resolveLegacyHeartbeatAgents } from "../../doctor-heartbeat-legacy.js";
import { sanitizeDoctorNote } from "../emit-notes.js";

type AuthStores = Map<
  string | undefined,
  Awaited<ReturnType<typeof loadAuthProfileStoreForSecretsRuntimeAsync>>
>;
type ModelConsumer = { path: string; value: string; agentId?: string; consumer?: string };

function collectModelConsumers(cfg: OpenClawConfig): ModelConsumer[] {
  const agents = listAgentEntries(cfg);
  const consumers: ModelConsumer[] = collectConfiguredModelRefs(cfg).filter(
    ({ path, value }) => !path.startsWith("agents.") && !path.endsWith(`.models.${value}`),
  );
  const heartbeatAgents = new Map(
    resolveLegacyHeartbeatAgents(cfg)
      .filter((entry) => entry.heartbeat !== undefined)
      .map((entry) => [entry.agentId, entry.heartbeat]),
  );
  for (const agentId of listAgentIds(cfg)) {
    const entry = agents.find((agent) => agent.id === agentId);
    const primary = resolveAgentEffectiveModelPrimary(cfg, agentId);
    const prefix = `agents.entries.${agentId}`;
    const add = (path: string, value: string, sourcePath = path) =>
      consumers.push({ path, value, agentId, consumer: `${sourcePath} (agent ${agentId})` });
    visitModelSelectorRefs(
      {
        primary,
        fallbacks:
          resolveAgentModelFallbacksOverride(cfg, agentId) ??
          (typeof cfg.agents?.defaults?.model === "object"
            ? cfg.agents.defaults.model.fallbacks
            : undefined),
      },
      `${prefix}.model`,
      (path, value) => add(path, value),
    );
    if (heartbeatAgents.has(agentId)) {
      const heartbeatModel = heartbeatAgents.get(agentId)?.model ?? primary;
      if (heartbeatModel) {
        add(
          `${prefix}.heartbeat.model`,
          heartbeatModel,
          entry?.heartbeat?.model ? `${prefix}.heartbeat.model` : "agents.defaults.heartbeat.model",
        );
      }
    }
    const subagent = resolveSubagentModelConfigSelectionResult({ cfg, agentId });
    visitModelSelectorRefs(
      subagent?.raw ?? cfg.agents?.defaults?.model,
      `${prefix}.subagents.model`,
      (path, value, role) => {
        if (role === "primary") {
          add(
            path,
            value,
            subagent?.source === "default-subagent"
              ? path.replace(prefix, "agents.defaults")
              : path,
          );
        }
      },
    );
    for (const [index, value] of (
      resolveSubagentSpawnModelFallbacksOverride(cfg, agentId) ?? []
    ).entries()) {
      add(`${prefix}.subagents.model.fallbacks.${index}`, value);
    }
    if (entry) {
      for (const ref of collectConfiguredModelRefs({ agents: { entries: { [agentId]: entry } } })) {
        if (
          ref.capability !== "decision" &&
          !ref.path.endsWith(`.models.${ref.value}`) &&
          !ref.path.startsWith(`${prefix}.model`) &&
          ref.path !== `${prefix}.heartbeat.model` &&
          !ref.path.startsWith(`${prefix}.subagents.model`)
        ) {
          add(ref.path, ref.value);
        }
      }
    }
  }
  return consumers;
}

type BillingRoute = {
  modelRef: string;
  requirement: "api-key" | "subscription" | "native";
  profileId?: string;
  runtime?: string;
  consumer: string;
};

type RuntimeModelAuth = ReturnType<
  ReturnType<typeof createModelAuthAvailabilityResolver>["evaluateRuntimeModelAuth"]
>;

/** Only providers with catalog routes report `selectedRoute`; others bill by credential kind. */
function resolveBillingRequirement(
  auth: RuntimeModelAuth,
): BillingRoute["requirement"] | undefined {
  // The configured runtime decides this route even when Doctor cannot probe its credentials.
  // Those credentials may be a subscription login or an environment key the CLI reads itself,
  // so warnings name them as the runtime's own credentials, not as a subscription.
  if (auth.runtimeAuth?.source === "native" && !auth.selectedProfileId) {
    return "native";
  }
  if (auth.availability !== true) {
    return undefined;
  }
  // The route owner classifies credential kinds, including AWS SDK credentials as metered.
  return resolveProviderModelRouteAuthRequirement(
    auth.selectedAuthMode,
    auth.selectedRoute?.authRequirement,
  );
}

export type ModelBillingRoutes = ReadonlyMap<string, BillingRoute>;

export async function collectModelBillingRoutes(params: {
  cfg: OpenClawConfig;
  metadataSnapshot?: PluginMetadataSnapshot;
  authStores?: AuthStores;
  agentId?: string;
}): Promise<ModelBillingRoutes> {
  const { cfg, metadataSnapshot, authStores = new Map() } = params;
  const env = process.env;
  const owners = new Map<string | undefined, Awaited<ReturnType<typeof prepareOwner>>>();
  const prepareOwner = async (agentId: string | undefined) => {
    const agentDir = agentId ? resolveAgentDir(cfg, agentId, env) : undefined;
    const workspaceDir = agentId ? resolveAgentWorkspaceDir(cfg, agentId, env) : undefined;
    let authStore = authStores.get(agentDir);
    if (!authStore) {
      authStore = await loadAuthProfileStoreForSecretsRuntimeAsync(agentDir, {
        config: cfg,
        externalCli: { mode: "none" },
      });
      authStores.set(agentDir, authStore);
    }
    const options = {
      cfg,
      agentId,
      manifestPlugins: metadataSnapshot?.plugins,
      allowManifestNormalization: false,
      allowPluginNormalization: false,
    };
    const defaultProvider =
      resolveConfiguredModelRef({ ...options, defaultProvider: DEFAULT_PROVIDER })?.provider ??
      DEFAULT_PROVIDER;
    const aliasIndex = buildModelAliasIndex({ ...options, defaultProvider });
    return {
      resolve: (raw: string) =>
        resolveModelRefFromString({ ...options, raw, defaultProvider, aliasIndex })?.ref,
      auth: createModelAuthAvailabilityResolver({
        cfg,
        agentId,
        agentDir,
        workspaceDir,
        env,
        metadataSnapshot,
        externalCliProviderIds: [],
        authStore,
      }),
    };
  };
  const routes = new Map<string, BillingRoute>();
  for (const { path, value, consumer, agentId: consumerAgentId } of collectModelConsumers(cfg)) {
    const agentId = consumerAgentId ?? tryResolveSoleAgentId(cfg);
    if (params.agentId !== undefined && agentId !== params.agentId) {
      continue;
    }
    let owner = owners.get(agentId);
    if (!owner) {
      owner = await prepareOwner(agentId);
      owners.set(agentId, owner);
    }
    const parsed = splitTrailingAuthProfile(value);
    const model = owner.resolve(parsed.model);
    if (!model) {
      continue;
    }
    const auth = owner.auth.evaluateRuntimeModelAuth(model.provider, {
      modelId: model.model,
      pinnedProfileId: parsed.profile,
    });
    const requirement = resolveBillingRequirement(auth);
    if (!requirement) {
      continue;
    }
    routes.set(path, {
      consumer: consumer ?? path,
      modelRef: `${model.provider}/${model.model}`,
      requirement,
      profileId: auth.selectedProfileId,
      runtime: auth.runtimeAuth?.id,
    });
  }
  return routes;
}

/** Compare resolved billing facts; missing credentials are not evidence of a route change. */
export async function collectModelBillingRouteMigrationWarnings(params: {
  before: OpenClawConfig;
  after: OpenClawConfig;
  metadataSnapshot?: PluginMetadataSnapshot;
  authStoreChange?: { before: ModelBillingRoutes; profileId?: string; agentId?: string };
}): Promise<string[]> {
  const authStores: AuthStores = new Map();
  const { authStoreChange } = params;
  const options = {
    metadataSnapshot: params.metadataSnapshot,
    authStores,
    agentId: authStoreChange?.agentId,
  };
  const before =
    authStoreChange?.before ??
    (await collectModelBillingRoutes({ ...options, cfg: params.before }));
  const after = await collectModelBillingRoutes({ ...options, cfg: params.after });
  const describe = (route: BillingRoute) =>
    `${route.modelRef} via ${
      route.requirement === "native"
        ? `${route.runtime ?? "runtime"} own credentials`
        : route.requirement === "api-key"
          ? "metered API-key"
          : "subscription/OAuth"
    }${route.profileId ? ` profile ${route.profileId}` : ""}`;
  const warnings: string[] = [];
  for (const [consumer, previous] of before) {
    const current = after.get(consumer);
    if (
      current &&
      current.requirement !== previous.requirement &&
      (authStoreChange?.profileId === undefined || current.profileId === authStoreChange.profileId)
    ) {
      warnings.push(
        sanitizeDoctorNote(
          `Billing route changed for ${previous.consumer}: ${describe(previous)} -> ${describe(current)}. Review its model and authentication settings.`,
        ),
      );
    }
  }
  return warnings;
}
