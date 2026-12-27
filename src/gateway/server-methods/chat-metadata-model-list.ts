import { isDeepStrictEqual } from "node:util";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { resolveEffectiveAgentDir } from "../../agents/agent-scope-config.js";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { resolveProviderEnvAuthLookupMaps } from "../../agents/model-auth-env-vars.js";
import { hasSyntheticLocalProviderAuthConfig as hasLocalAuth } from "../../agents/model-auth-provider-config.js";
import { buildAllowedModelSet } from "../../agents/model-selection-shared.js";
import { resolveAdditionalConfiguredModelRefs } from "../../agents/model-visibility-policy.js";
import { getPendingPreparedModelRuntimeReplacement as pendingOwner } from "../../agents/prepared-model-catalog.js";
import { getPreparedModelRuntimeAuthMaterializations } from "../../agents/prepared-model-runtime-auth.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { collectConfigRuntimeEnvVars } from "../../config/config-env-values.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { CurrentReadAuthority } from "../../shared/current-read-authority.js";
import { captureOpenClawStateReadContext } from "../../state/openclaw-state-worker-context.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { listUserProfileAuthLinksAsync } from "../../state/user-model-accounts.js";
import { captureUserProfileModelAccountLinksAuthority } from "../../state/user-profile-events.js";
import { normalizeOptionalSecretInput } from "../../utils/normalize-secret-input.js";
import type { PreparedGenerationFacts } from "./chat-metadata-facts.js";
import {
  preparedRecordingCatalog,
  type GatewayModelCatalogContext,
  type PreparedModelsListRequest,
} from "./models-list-context.js";
import type { prepareModelsListResult } from "./models-list-result.js";

type SharedModelsListRequest = Omit<
  PreparedModelsListRequest,
  "requesterProfileId" | "readScope"
> & {
  readScope?: Pick<
    NonNullable<PreparedModelsListRequest["readScope"]>,
    "agentId" | "sessionKey" | "sessionEntry" | "turnModel"
  >;
};
type PreparedModels = Awaited<ReturnType<typeof prepareModelsListResult>>;

type ProviderIdentitySource = {
  config: OpenClawConfig;
  agentId: string;
  authStore: AuthProfileStore;
  providerPlugins: ReadonlyMap<string, readonly string[]>;
};

function providerIdentity(source: ProviderIdentitySource, provider: string, policy = true) {
  const { config, authStore } = source;
  const pluginIds = source.providerPlugins.get(provider) ?? [];
  const forProvider = <T>(entries: Record<string, T> | undefined) =>
    Object.entries(entries ?? {}).filter(([id]) => normalizeProviderId(id) === provider);
  const namesProvider = (ref: string) =>
    !ref.includes("/") || normalizeProviderId(ref.slice(0, ref.indexOf("/"))) === provider;
  const modelSettings = (models: Record<string, unknown> | undefined) =>
    Object.entries(models ?? {}).filter(([ref]) => namesProvider(ref));
  const { providers: _providers, ...models } = config.models ?? {};
  return {
    models,
    env: config.env,
    provider: forProvider(config.models?.providers),
    authProfiles: Object.entries(config.auth?.profiles ?? {}).filter(
      ([, profile]) => normalizeProviderId(profile.provider) === provider,
    ),
    authOrder: forProvider(config.auth?.order),
    credentials: Object.entries(authStore.profiles).filter(
      ([, profile]) => normalizeProviderId(profile.provider) === provider,
    ),
    credentialOrder: forProvider(authStore.order),
    configuredRefs: resolveAdditionalConfiguredModelRefs({
      cfg: config,
      agentId: source.agentId,
    }).filter(namesProvider),
    modelSettings: [
      modelSettings(config.agents?.defaults?.models),
      modelSettings(config.agents?.entries?.[source.agentId]?.models),
    ],
    modelPolicy: policy && [
      config.agents?.defaults?.modelPolicy,
      config.agents?.entries?.[source.agentId]?.modelPolicy,
    ],
    plugins: {
      enabled: config.plugins?.enabled,
      allow: config.plugins?.allow?.length
        ? config.plugins.allow.filter((id) => pluginIds.includes(id))
        : undefined,
      deny: config.plugins?.deny?.filter((id) => pluginIds.includes(id)),
      entries: pluginIds.map((id) => config.plugins?.entries?.[id]),
    },
  };
}

export function catalogReplacementPending(config: OpenClawConfig, agentId: string) {
  const agentDir = resolveEffectiveAgentDir(config, agentId);
  const pending = pendingOwner({ config, agentId, agentDir });
  void pending?.catch(() => undefined);
  return Boolean(pending);
}

export function retainPublishedModelsList(
  published: ModelsListResult,
  previous: ProviderIdentitySource,
  current: Omit<ProviderIdentitySource, "providerPlugins">,
): ModelsListResult {
  const kept = new Map<string, boolean>();
  const keep = (provider: string) => {
    const id = normalizeProviderId(provider);
    let result = kept.get(id);
    if (result === undefined) {
      result = isDeepStrictEqual(
        providerIdentity(previous, id),
        providerIdentity({ ...current, providerPlugins: previous.providerPlugins }, id),
      );
      kept.set(id, result);
    }
    return result;
  };
  const { models, decisionModels, providerOutcomes, pendingProviders, ...rest } = published;
  const retained = models.filter((model) => keep(model.provider));
  const recording = preparedRecordingCatalog.get(models);
  if (recording && retained.length) {
    preparedRecordingCatalog.set(retained, recording);
  }
  const fallback = rest.modelSelectionPolicy?.defaultModel;
  const selection = ({ config, agentId }: Pick<ProviderIdentitySource, "config" | "agentId">) => [
    config.agents?.defaults?.model,
    config.agents?.entries?.[agentId]?.model,
    config.agents?.defaults?.modelPolicy,
    config.agents?.entries?.[agentId]?.modelPolicy,
  ];
  if (
    !isDeepStrictEqual(selection(previous), selection(current)) ||
    (fallback &&
      !retained.some(({ provider, id }) => buildModelCatalogRef(provider, id) === fallback))
  ) {
    rest.modelSelectionPolicy = { restricted: true, defaultModel: null };
  }
  return {
    ...rest,
    models: retained,
    ...(decisionModels && {
      decisionModels: decisionModels.filter((model) => keep(model.provider)),
    }),
    ...(providerOutcomes && {
      providerOutcomes: providerOutcomes.filter((outcome) => keep(outcome.provider)),
    }),
    get pendingProviders() {
      const pending = pendingProviders?.filter(keep);
      const { config, agentId, authStore } = current;
      const scope = (cfg: OpenClawConfig) => [cfg.plugins, cfg.models?.mode];
      const shared = recording && isDeepStrictEqual(scope(config), scope(previous.config));
      if (!shared || !catalogReplacementPending(config, agentId)) {
        return pending;
      }
      const configured = config.models?.providers ?? {};
      const local = (provider: string) => hasLocalAuth({ cfg: config, provider });
      const keys = Object.keys(configured).filter((id) => configured[id]?.apiKey || local(id));
      const profiles = Object.values(authStore.profiles).map(({ provider }) => provider);
      const env = collectConfigRuntimeEnvVars(config);
      const present = (key: string) => normalizeOptionalSecretInput(process.env[key]) ?? env[key];
      const { metadataSnapshot } = recording.projector;
      const lookup = { config, metadataSnapshot, includeUntrustedWorkspacePlugins: false };
      const { envCandidateMap: vars } = resolveProviderEnvAuthLookupMaps(lookup);
      const supplied = Object.keys(vars).filter((id) => vars[id]?.some(present));
      const candidates = new Set(keys.concat(profiles, supplied).map(normalizeProviderId));
      const policy = { cfg: config, agentId, catalog: [], defaultProvider: DEFAULT_PROVIDER };
      const allowed = buildAllowedModelSet({ ...policy, manifestPlugins: metadataSnapshot });
      const providers = new Set([...allowed.allowedKeys].map((ref) => ref.split("/", 1)[0]));
      const now = { ...previous, ...current };
      const changed = (id: string) =>
        !isDeepStrictEqual(providerIdentity(previous, id, false), providerIdentity(now, id, false));
      const visible = (id: string) => allowed.allowAny || providers.has(id);
      const rotating = [...candidates].filter((id) => visible(id) && changed(id));
      return rotating.length ? [...new Set([...(pending ?? []), ...rotating])] : pending;
    },
  };
}

export function createChatMetadataModelList(params: {
  facts: PreparedGenerationFacts;
  context: GatewayModelCatalogContext;
  maxEntries: number;
}) {
  const agents = new Map(params.facts.agents.map((agent) => [agent.agentId, agent]));
  const projections = new Map<string, Promise<PreparedModels>>();
  const prepare = async (
    request: SharedModelsListRequest,
    authority?: CurrentReadAuthority,
  ): Promise<PreparedModels> => {
    const key = JSON.stringify([
      request.agentId,
      { ...request.params, sessionKey: Boolean(request.params.sessionKey) },
      request.includeManualSelection,
      request.readScope?.sessionEntry,
      request.readScope?.turnModel,
    ]);
    const existing = projections.get(key);
    if (existing) {
      const projection = await existing;
      if (projection.isCurrent()) {
        return projection;
      }
      projections.delete(key);
    }
    const facts = agents.get(request.agentId);
    if (!facts?.owner.catalogOwner || !facts.owner.isCurrent()) {
      throw new PreparedModelRuntimePublicationSupersededError(
        "Model catalog changed while preparing this result. Retry the request.",
      );
    }
    const { owner, modelCatalog, authStore, authModes } = facts;
    const catalogOwner = facts.owner.catalogOwner;
    const pending = import("./models-list-result.js").then(({ prepareModelsListResult }) =>
      prepareModelsListResult({
        ...request,
        preparationAuthority: authority,
        source: {
          kind: "published",
          owner: {
            ...owner,
            catalogOwner,
            agentId: request.agentId,
            workspaceDir: catalogOwner.workspaceDir,
            modelCatalog,
            authStore,
            authModes,
            authMaterializations: getPreparedModelRuntimeAuthMaterializations(owner),
          },
        },
        preloadedOnly: true,
      }),
    );
    projections.set(key, pending);
    pruneMapToMaxSize(projections, params.maxEntries);
    void pending.catch(() => {
      projections.delete(key);
    });
    return pending;
  };
  return {
    async read(request: PreparedModelsListRequest): Promise<PreparedModels | undefined> {
      const { requesterProfileId, readScope, ...shared } = request;
      if (readScope) {
        const entry = readScope.sessionEntry;
        if (
          !readScope.sessionKey ||
          isUserModelAuthProfileId(entry?.authProfileOverride?.trim() ?? "")
        ) {
          return undefined;
        }
        return prepare(
          {
            ...shared,
            readScope: {
              agentId: request.agentId,
              sessionKey: readScope.sessionKey,
              turnModel: readScope.turnModel,
              sessionEntry: entry && {
                modelOverride: entry.modelOverride,
                modelOverrideSource: entry.modelOverrideSource,
                providerOverride: entry.providerOverride,
                modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
                modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
                modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
                agentHarnessId: entry.agentHarnessId,
                modelSelectionLocked: entry.modelSelectionLocked,
                pluginOwnerId: entry.pluginOwnerId,
                agentRuntimeOverride: entry.agentRuntimeOverride,
                authProfileOverride: entry.authProfileOverride,
                authProfileOverrideSource: entry.authProfileOverrideSource,
                authProfileOverrideCompactionCount: entry.authProfileOverrideCompactionCount,
              },
            },
          },
          readScope,
        );
      }
      if (requesterProfileId && request.params.view !== "provider-config") {
        const authority = captureUserProfileModelAccountLinksAuthority(
          captureOpenClawStateReadContext().admission,
          requesterProfileId,
        );
        const links = await listUserProfileAuthLinksAsync(requesterProfileId);
        if (!authority()) {
          return { isCurrent: () => false, read: () => ({ models: [] }) };
        }
        if (links.length > 0) {
          return undefined;
        }
        const projection = await prepare(shared);
        return {
          isCurrent: () => authority() && projection.isCurrent(),
          read: (): ModelsListResult => ({
            ...projection.read(),
            accountSelection: { kind: "automatic", label: "Automatic account selection" },
          }),
        };
      }
      return prepare(shared);
    },
  };
}
