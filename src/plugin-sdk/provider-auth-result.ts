import { asDateTimestampMs } from "../../packages/normalization-core/src/number-coercion.js";
import { buildAuthProfileId } from "../agents/auth-profiles/identity.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { normalizeConfiguredProviderCatalogModelId } from "../agents/model-selection-normalize.js";
import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelRefForConfig,
  normalizeAgentModelSelectionForConfig,
} from "../config/model-input.js";
import type { ProviderAuthResult } from "../plugins/types.js";

type AuthConfigPatch = NonNullable<ProviderAuthResult["configPatch"]>;
type AuthProviderConfig = NonNullable<NonNullable<AuthConfigPatch["models"]>["providers"]>[string];

function normalizeProviderConfigModelIdsForAuthResult(
  provider: string,
  providerConfig: AuthProviderConfig,
): AuthProviderConfig {
  const models = providerConfig.models;
  if (!Array.isArray(models) || models.length === 0) {
    return providerConfig;
  }

  let mutated = false;
  const nextModels = models.map((model) => {
    const id = normalizeConfiguredProviderCatalogModelId(provider, model.id);
    if (id === model.id) {
      return model;
    }
    mutated = true;
    return Object.assign({}, model, { id });
  });
  return mutated ? { ...providerConfig, models: nextModels } : providerConfig;
}

function normalizeProviderAuthConfigPatchModelRefs(patch: AuthConfigPatch): AuthConfigPatch {
  let next = patch;
  const defaults = patch.agents?.defaults;
  if (defaults) {
    let nextDefaults = defaults;
    if (defaults.model !== undefined) {
      const model = normalizeAgentModelSelectionForConfig(defaults.model);
      if (model !== defaults.model) {
        nextDefaults = { ...nextDefaults, model: model as typeof defaults.model };
      }
    }
    if (defaults.models) {
      const models = normalizeAgentModelMapForConfig(defaults.models);
      if (models !== defaults.models) {
        nextDefaults = { ...nextDefaults, models };
      }
    }
    if (nextDefaults !== defaults) {
      next = {
        ...next,
        agents: {
          ...next.agents,
          defaults: nextDefaults,
        },
      };
    }
  }

  const providers = patch.models?.providers;
  if (!providers) {
    return next;
  }

  let mutated = false;
  const nextProviders = { ...providers };
  for (const [provider, providerConfig] of Object.entries(providers)) {
    const normalized = normalizeProviderConfigModelIdsForAuthResult(provider, providerConfig);
    if (normalized === providerConfig) {
      continue;
    }
    nextProviders[provider] = normalized;
    mutated = true;
  }

  return mutated
    ? {
        ...next,
        models: {
          ...next.models,
          providers: nextProviders,
        },
      }
    : next;
}

export function buildOauthProviderAuthResult(params: {
  providerId: string;
  defaultModel: string;
  access: string;
  refresh?: string | null;
  expires?: number | null;
  email?: string | null;
  displayName?: string | null;
  profileName?: string | null;
  profilePrefix?: string;
  credentialExtra?: Record<string, unknown>;
  configPatch?: AuthConfigPatch;
  notes?: string[];
}): ProviderAuthResult {
  const email = params.email ?? undefined;
  const displayName = params.displayName ?? undefined;
  const defaultModel = normalizeAgentModelRefForConfig(params.defaultModel);
  const profileId = buildAuthProfileId({
    providerId: params.providerId,
    profilePrefix: params.profilePrefix,
    profileName: params.profileName ?? email,
  });
  const expires = asDateTimestampMs(params.expires);

  const credential: AuthProfileCredential = {
    type: "oauth",
    provider: params.providerId,
    access: params.access,
    ...(params.refresh ? { refresh: params.refresh } : {}),
    ...(expires !== undefined ? { expires } : {}),
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
    ...params.credentialExtra,
  } as AuthProfileCredential;

  return {
    profiles: [{ profileId, credential }],
    configPatch: normalizeProviderAuthConfigPatchModelRefs(
      params.configPatch ?? {
        agents: {
          defaults: {
            models: {
              [defaultModel]: {},
            },
          },
        },
      },
    ),
    defaultModel,
    notes: params.notes,
  };
}
