import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { listAgentIds } from "../../agents/agent-scope.js";
import {
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  externalCliDiscoveryForProviderAuth,
  isProfileInCooldown,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
} from "../../agents/auth-profiles.js";
import {
  listCandidateAuthProfileStores,
  prepareCandidateAuthProfileCredentialRead,
} from "../../agents/auth-profiles/candidate-stores.js";
import {
  isAgentKeyProfileId,
  resolveDefaultTokenProfileId,
} from "../../agents/auth-profiles/identity.js";
import {
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileOrderWithMetadata,
} from "../../agents/auth-profiles/order.js";
import { resolveSharedAuthStorePath } from "../../agents/auth-profiles/path-resolve.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { isSharedAuthProfileWrite } from "../../agents/auth-profiles/shared-store-bootstrap.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import {
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
} from "../../agents/model-auth-provider-config.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { quoteCliArg } from "../../cli/quote-cli-arg.js";
import {
  captureBillingRoutesBeforeAuthStoreWrite,
  reportCommittedBillingRouteChanges,
} from "../../config/mutate.billing-route.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { applyAuthProfileConfig } from "../../plugins/provider-auth-helpers.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import { AuthProfileCredentialPublicationPendingError } from "../../state/user-model-account-authority.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  normalizeManualAuthProvider,
  resolvePasteTokenAgentFlag,
  type TokenPasteSurface,
  validateOpenAICodexApiKeyInput,
} from "./auth-manual-input.js";
import { allowProviderModelsInConfig } from "./auth-model-policy.js";
import { loadValidConfigSnapshotOrThrow, updateConfig } from "./shared.js";

export class ProviderKeySetInConfigError extends Error {}

async function describeAccountsBeforeKey(
  cfg: OpenClawConfig,
  agent: { agentId: string; agentDir: string },
  provider: string,
  profileId: string,
): Promise<string | undefined> {
  const { profileIds, hasExplicitOrder } = resolveAuthProfileOrderWithMetadata({
    cfg,
    store: await ensureAuthProfileStoreAsync(agent.agentDir, {
      externalCli: externalCliDiscoveryForProviderAuth({ cfg, provider }),
    }),
    provider,
    readinessMode: "read-only",
  });
  const others = profileIds.filter((id) => id !== profileId);
  if (hasExplicitOrder ? profileIds[0] === profileId : others.length === 0) {
    return undefined;
  }
  const order = [profileId, ...others].map(quoteCliArg).join(" ");
  const command = formatRecoveryCommand(
    `openclaw models auth order set --provider ${quoteCliArg(provider)} --agent ${agent.agentId} ${order}`,
  );
  const reason = profileIds.includes(profileId)
    ? `${agent.agentId} can still use ${others.join(", ")} instead of this key.`
    : `${agent.agentId}'s auth order leaves out this key.`;
  return `${reason} To use this key first, stop the Gateway, run \`${command}\` and start the Gateway again.`;
}

export async function saveModelProviderApiKey(params: {
  config?: OpenClawConfig;
  provider: string;
  apiKey: string;
  profileId?: string;
  agentSelector?: string;
  tokenPasteSurface?: TokenPasteSurface;
  agentId: string;
  agentDir: string;
  keepSharedKey?: boolean;
  assertCurrent?: () => void;
}): Promise<{
  profileId: string;
  warning?: string;
  billingRouteWarnings?: string[];
  modelAccess?: string;
}> {
  const provider = normalizeManualAuthProvider(params.provider);
  const key = normalizeSecretInput(params.apiKey);
  registerSecretValueForRedaction(key);
  const validationError = !key
    ? "API key is required"
    : provider === "openai"
      ? validateOpenAICodexApiKeyInput(key, resolvePasteTokenAgentFlag(params.agentSelector), {
          tokenPasteSurface: params.tokenPasteSurface ?? "cli",
        })
      : undefined;
  if (validationError) {
    throw new Error(validationError);
  }
  const config = params.config ?? (await loadValidConfigSnapshotOrThrow()).runtimeConfig;
  const configuredKey = (cfg: OpenClawConfig) => {
    const id = findNormalizedProviderKey(cfg.models?.providers, provider);
    const connection = id ? cfg.models?.providers?.[id] : undefined;
    if (connection?.auth && connection.auth !== "api-key") {
      throw new Error(
        "This connection uses another sign-in method. Use its sign-in option instead.",
      );
    }
    return id;
  };
  const configuredBinding = (cfg: OpenClawConfig, providerId: string) => {
    const { providerConfig, ref } = resolveProviderConfigSecretInput(cfg, providerId);
    return ref ?? providerConfig?.apiKey;
  };
  const hasOwnStore =
    params.agentId !== LEGACY_IMPLICIT_AGENT_ID &&
    listAgentIds(config).length > 1 &&
    !isSharedAuthProfileWrite({
      agentDir: params.agentDir,
      allowExplicitMain: true,
      env: process.env,
    });
  const forOneAgent = hasOwnStore && !params.profileId;
  const agentOnly = forOneAgent && params.keepSharedKey === true;
  const configuredId = params.profileId ? undefined : configuredKey(config);
  if (agentOnly && configuredId && configuredBinding(config, configuredId) !== undefined) {
    throw new ProviderKeySetInConfigError(
      `Nothing was saved. The ${provider} key is set in config for all agents. Change it in Settings → Models`,
    );
  }
  const storedProvider = resolveProviderIdForAuth(provider, { config, storedCredential: true });
  if (agentOnly && storedProvider !== resolveProviderIdForAuth(provider, { config })) {
    throw new ProviderKeySetInConfigError(
      `Nothing was saved. This endpoint requires a shared connection binding for ${provider}. Set the key for all agents in Settings → Models.`,
    );
  }
  const connectionId = agentOnly ? undefined : configuredId;
  const connectionBinding =
    connectionId === undefined ? undefined : configuredBinding(config, connectionId);
  const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  const configuredReference = connectionId
    ? resolveProviderEntryApiKeyProfileReference({ cfg: config, provider: connectionId, store })
    : undefined;
  const matchesProvider = (credential: AuthProfileCredential) =>
    normalizeProviderId(credential.provider) === provider ||
    isStoredCredentialCompatibleWithAuthProvider({
      cfg: config,
      provider,
      credential,
      // An endpoint alias can rotate another provider's key only through its saved binding.
      authAliasLookupParams: { storedCredential: configuredReference?.kind !== "profile" },
    });
  const validateCurrentCredential = (existing: AuthProfileCredential | undefined) => {
    if (existing?.type === "api_key" && existing.keyRef) {
      throw new Error(
        "This API-key profile uses an external secret reference. Remove that saved sign-in before storing an inline key.",
      );
    }
    if (existing && (existing.type !== "api_key" || !matchesProvider(existing))) {
      throw new Error(
        "The API-key profile belongs to another sign-in. Manage that saved sign-in first.",
      );
    }
  };
  const accounts = resolveAuthProfileOrderWithMetadata({ cfg: config, store, provider });
  const replaceableIds = connectionId
    ? []
    : accounts.profileIds.filter((id) => {
        const credential = store.profiles[id];
        return credential?.type === "api_key" && !credential.keyRef;
      });
  const agentKeyId =
    forOneAgent && !connectionId
      ? Object.keys(store.profiles).find(
          (id) => isAgentKeyProfileId(id) && matchesProvider(store.profiles[id]!),
        )
      : undefined;
  let replacementId = agentKeyId ?? replaceableIds[0];
  for (const id of agentOnly && !agentKeyId ? replaceableIds : []) {
    if (
      await resolvePersistedAuthProfileOwnerAgentDirAsync({
        agentDir: params.agentDir,
        profileId: id,
      })
    ) {
      replacementId = id;
      break;
    }
  }
  const configuredProfileId =
    configuredReference?.kind === "profile" || configuredReference?.kind === "profile-incompatible"
      ? configuredReference.profileId
      : undefined;
  const existingId =
    params.profileId ??
    configuredProfileId ??
    replacementId ??
    resolveDefaultTokenProfileId(provider);
  if (isUserModelAuthProfileId(existingId)) {
    throw new Error(
      "Personal model accounts are managed in Settings → Profile → Connected accounts.",
    );
  }
  const ownerDir = connectionId
    ? undefined
    : store.profiles[existingId]
      ? await resolvePersistedAuthProfileOwnerAgentDirAsync({
          agentDir: params.agentDir,
          profileId: existingId,
        })
      : params.agentDir;
  const saved = store.profiles[existingId];
  const agentKey = agentOnly || (forOneAgent && !connectionId && ownerDir !== undefined);
  if (agentKey) {
    validateCurrentCredential(saved);
  }
  const listedMode = config.auth?.profiles?.[existingId]?.mode;
  const keepsId =
    existingId === agentKeyId ||
    (listedMode
      ? listedMode === "api_key"
      : accounts.hasExplicitOrder ||
        (saved !== undefined && accounts.profileIds.every((id) => id === existingId)));
  const profileId = agentKey && !keepsId ? `${provider}:agent-key-${randomUUID()}` : existingId;
  const authProvider = store.profiles[profileId]?.provider ?? storedProvider;
  const agentDir = agentKey ? params.agentDir : ownerDir;
  const replacesOwnKey = hasOwnStore && saved !== undefined && ownerDir !== undefined;
  const listProfile = (cfg: OpenClawConfig) =>
    agentKey || replacesOwnKey
      ? cfg
      : applyAuthProfileConfig(cfg, {
          ...cfg.auth?.profiles?.[profileId],
          profileId,
          provider: authProvider,
          mode: "api_key",
        });
  const localCandidates = connectionId
    ? (await listCandidateAuthProfileStores({ cfg: config })).filter(
        (candidate) =>
          candidate.databasePath !==
          resolvePathViaExistingAncestorSync(resolveSharedAuthStorePath()),
      )
    : [];
  const readLocalCredentials = await Promise.all(
    localCandidates.map((candidate) =>
      prepareCandidateAuthProfileCredentialRead(candidate, profileId),
    ),
  );
  const validateSharedBinding = () => {
    if (readLocalCredentials.some((reader) => reader.readCurrentCredential())) {
      throw new Error(
        "An agent already overrides this shared key. Remove that agent's override before replacing the shared key.",
      );
    }
  };
  const validateReplacement = (existing: AuthProfileCredential | undefined) => {
    params.assertCurrent?.();
    validateSharedBinding();
    validateCurrentCredential(existing);
    if (existing && normalizeProviderId(existing.provider) !== normalizeProviderId(authProvider)) {
      throw new Error(
        "The saved provider changed during the key update. Reopen the connection and try again.",
      );
    }
  };
  const withCurrentCredentials = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof AuthProfileCredentialPublicationPendingError)) {
          throw error;
        }
        await error.waitUntilCurrent();
        params.assertCurrent?.();
      }
    }
  };
  const keyExists = store.profiles[profileId] !== undefined;
  const reactivatesKey = keyExists && isProfileInCooldown(store, profileId);
  const previousRoutes =
    !keyExists || reactivatesKey || !config.auth?.profiles?.[profileId]
      ? await captureBillingRoutesBeforeAuthStoreWrite(config)
      : undefined;
  await withCurrentCredentials(async () => {
    validateReplacement(store.profiles[profileId]);
    await upsertAuthProfileWithLockOrThrow({
      profileId,
      credential: { type: "api_key", provider: authProvider, key },
      agentDir,
      preserveApiKeyMetadata: true,
      resetFailureState: true,
      validateCurrentCredential: validateReplacement,
      assertCurrent: params.assertCurrent,
    });
  });
  const billingRouteWarnings =
    previousRoutes && previousRoutes.size > 0
      ? await reportCommittedBillingRouteChanges({
          before: config,
          after: listProfile(config),
          authStoreChange: { before: previousRoutes, profileId },
        })
      : [];
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
  );
  let configChanged = false;
  let modelAccess: string | undefined;
  const savedConfig = await updateConfig(
    (current) =>
      withCurrentCredentials(() => {
        validateSharedBinding();
        params.assertCurrent?.();
        const id = params.profileId || agentOnly ? undefined : configuredKey(current);
        if (
          !params.profileId &&
          (id !== connectionId ||
            (id !== undefined &&
              !isDeepStrictEqual(configuredBinding(current, id), connectionBinding)))
        ) {
          throw new Error(
            "The provider connection changed during the key update. Reopen the connection and save the key again",
          );
        }
        let next = listProfile(current);
        if (id && next.models?.providers?.[id]) {
          next = {
            ...next,
            models: {
              ...next.models,
              providers: {
                ...next.models.providers,
                [id]: { ...next.models.providers[id], apiKey: profileId },
              },
            },
          };
        }
        next = structuredClone(next);
        modelAccess = allowProviderModelsInConfig(next, params.agentId, provider);
        configChanged = !isDeepStrictEqual(current, next);
        return next;
      }),
    undefined,
    params.assertCurrent,
    attachRuntimeConfigWriteApplication({ assertCurrent: params.assertCurrent }, application),
  ).catch((error: unknown) => {
    throw new Error(
      "API key saved, but provider settings could not be applied: " +
        (error instanceof Error ? error.message : String(error)) +
        ". Reopen Models and save the key again.",
      { cause: error },
    );
  });
  const applyWarning =
    configChanged && !(application.claimed && (await application.result) === "applied")
      ? `API key saved, but the Gateway has not confirmed applying the provider settings. Run \`${formatRecoveryCommand("openclaw gateway restart")}\` to apply them.`
      : undefined;
  const warning = [
    agentOnly && (!saved || ownerDir === undefined)
      ? `Saved for ${params.agentId} only.`
      : undefined,
    agentOnly
      ? await describeAccountsBeforeKey(savedConfig, params, provider, profileId)
      : undefined,
    applyWarning,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    profileId,
    ...(warning ? { warning } : {}),
    ...(billingRouteWarnings.length > 0 ? { billingRouteWarnings } : {}),
    ...(modelAccess ? { modelAccess } : {}),
  };
}
