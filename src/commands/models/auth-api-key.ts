import { isDeepStrictEqual } from "node:util";
import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { resolveMutableAgentEntry } from "../../agents/agent-scope-config.js";
import {
  resolveAgentModelFallbacksOverride,
  setAgentEffectiveModelPrimary,
} from "../../agents/agent-scope.js";
import {
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  isProfileInCooldown,
  resolveAuthProfileOrder,
  resolveExplicitAuthOrderSelection,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
} from "../../agents/auth-profiles.js";
import {
  listCandidateAuthProfileStores,
  prepareCandidateAuthProfileCredentialRead,
} from "../../agents/auth-profiles/candidate-stores.js";
import { resolveDefaultTokenProfileId } from "../../agents/auth-profiles/identity.js";
import { resolveSharedAuthStorePath } from "../../agents/auth-profiles/path-resolve.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { isSharedAuthProfileWrite } from "../../agents/auth-profiles/shared-store-bootstrap.js";
import { prepareAuthProfileWriteEnvironment } from "../../agents/auth-profiles/sqlite.js";
import { getScopedAuthProfileEnv } from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import {
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
} from "../../agents/model-auth-provider-config.js";
import { resolveConfiguredModelFallbacks } from "../../agents/model-selection-config.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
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
import { AuthProfileCredentialPublicationPendingError } from "../../state/user-model-account-authority.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  apiKeyPasteRefusal,
  apiKeySelectionCommands,
  apiKeySelectionModel,
  assertApiKeyPasteAllowed,
} from "./auth-api-key-input.js";
import {
  normalizeManualAuthProvider,
  validateOpenAICodexApiKeyInput,
} from "./auth-manual-input.js";
import { allowProviderModelsInConfig } from "./auth-model-policy.js";
import { loadValidConfigSnapshotOrThrow, updateConfig } from "./shared.js";

export async function saveModelProviderApiKey(params: {
  config?: OpenClawConfig;
  provider: string;
  apiKey: string;
  profileId?: string;
  refusePinnedKey?: true;
  agentId: string;
  agentDir: string;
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
      ? validateOpenAICodexApiKeyInput(key)
      : undefined;
  if (validationError) {
    throw new Error(validationError);
  }
  const config = params.config ?? (await loadValidConfigSnapshotOrThrow()).runtimeConfig;
  const sharedWrite = isSharedAuthProfileWrite({
    agentDir: params.agentDir,
    allowExplicitMain: true,
    env: prepareAuthProfileWriteEnvironment({ env: getScopedAuthProfileEnv() }),
  });
  const validateCurrentCredential = (existing: AuthProfileCredential | undefined) => {
    if (existing?.type === "api_key" && existing.keyRef) {
      throw new Error(
        "This API-key profile uses an external secret reference. Remove that saved sign-in before storing an inline key.",
      );
    }
    if (
      existing &&
      (existing.type !== "api_key" || normalizeProviderId(existing.provider) !== provider)
    ) {
      throw new Error(
        "The API-key profile belongs to another sign-in. Manage that saved sign-in first.",
      );
    }
  };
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
  const connectionId = params.profileId ? undefined : configuredKey(config);
  const connectionBinding =
    connectionId === undefined ? undefined : configuredBinding(config, connectionId);
  const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  const replacementId =
    !connectionId || !sharedWrite
      ? resolveAuthProfileOrder({ cfg: config, store, provider }).find((id) => {
          const credential = store.profiles[id];
          return credential?.type === "api_key" && !credential.keyRef;
        })
      : undefined;
  const configuredReference = connectionId
    ? resolveProviderEntryApiKeyProfileReference({ cfg: config, provider: connectionId, store })
    : undefined;
  const configuredProfileId =
    configuredReference?.kind === "profile" || configuredReference?.kind === "profile-incompatible"
      ? configuredReference.profileId
      : undefined;
  const target = { ...params, config, provider, profileIds: Object.keys(store.profiles) };
  const pinned = apiKeyPasteRefusal(target);
  const selectedModel = pinned ? apiKeySelectionModel(target) : undefined;
  if (pinned && params.refusePinnedKey) {
    assertApiKeyPasteAllowed(target);
  }
  if (pinned && !selectedModel) {
    throw new Error(
      `A shared key is set for ${JSON.stringify(provider)}. Nothing was saved. Choose a ${provider} model for ${JSON.stringify(params.agentId)}, then save its private key.`,
    );
  }
  const profileId =
    params.profileId ??
    configuredProfileId ??
    replacementId ??
    resolveDefaultTokenProfileId(provider);
  if (isUserModelAuthProfileId(profileId)) {
    throw new Error(
      "Personal model accounts are managed in Settings → Profile → Connected accounts.",
    );
  }
  const keyExists = store.profiles[profileId] !== undefined;
  const profileOwnerAgentDir = keyExists
    ? await resolvePersistedAuthProfileOwnerAgentDirAsync({
        agentDir: params.agentDir,
        profileId,
      })
    : sharedWrite
      ? undefined
      : params.agentDir;
  const agentDir = params.profileId
    ? profileOwnerAgentDir
    : sharedWrite
      ? undefined
      : params.agentDir;
  const createsLocalOverride = agentDir !== undefined && profileOwnerAgentDir === undefined;
  const updatesSharedConnection = connectionId !== undefined && agentDir === undefined;
  const localCandidates = updatesSharedConnection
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
  const reactivatesKey = keyExists && isProfileInCooldown(store, profileId);
  const previousRoutes =
    !keyExists || reactivatesKey || createsLocalOverride
      ? await captureBillingRoutesBeforeAuthStoreWrite(config)
      : undefined;
  let changedEligibility = false;
  await withCurrentCredentials(async () => {
    validateReplacement(store.profiles[profileId]);
    await upsertAuthProfileWithLockOrThrow({
      profileId,
      credential: { type: "api_key", provider, key },
      agentDir,
      preserveApiKeyMetadata: true,
      resetFailureState: true,
      validateCurrentCredential: (existing) => {
        validateReplacement(existing);
        changedEligibility = existing === undefined || reactivatesKey;
      },
      assertCurrent: params.assertCurrent,
    });
  });
  const billingRouteWarnings =
    changedEligibility && previousRoutes && previousRoutes.size > 0
      ? await reportCommittedBillingRouteChanges({
          before: config,
          after: config,
          authStoreChange: { before: previousRoutes, profileId },
        })
      : [];
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
  );
  let configChanged = false;
  let modelAccess: string | undefined;
  let selectionWarning: string | undefined;
  await updateConfig(
    (current) =>
      withCurrentCredentials(() => {
        validateSharedBinding();
        params.assertCurrent?.();
        const id = params.profileId ? undefined : configuredKey(current);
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
        if (
          selectedModel &&
          apiKeySelectionModel({ ...target, config: current }) !== selectedModel
        ) {
          throw new Error(
            "The agent model changed during the key update. Reopen Models before selecting the saved key.",
          );
        }
        let next = applyAuthProfileConfig(current, {
          ...current.auth?.profiles?.[profileId],
          profileId,
          provider,
          mode: "api_key",
        });
        if (updatesSharedConnection && id && next.models?.providers?.[id]) {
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
        if (selectedModel) {
          const fallbacks = resolveConfiguredModelFallbacks({
            cfg: current,
            agentId: params.agentId,
          });
          const inherited =
            resolveAgentModelFallbacksOverride(current, params.agentId) === undefined;
          setAgentEffectiveModelPrimary(next, params.agentId, `${selectedModel}@${profileId}`, {
            forceAgent: true,
          });
          const agent = resolveMutableAgentEntry(next, params.agentId);
          if (agent && inherited && fallbacks.length > 0) {
            agent.model = { primary: `${selectedModel}@${profileId}`, fallbacks };
          }
        }
        modelAccess = allowProviderModelsInConfig(next, params.agentId, provider);
        configChanged = !isDeepStrictEqual(current, next);
        const { order } = resolveExplicitAuthOrderSelection({
          storeOrder: store.order,
          configuredOrder: next.auth?.order,
          providerKey: provider,
          providerAuthKey: resolveProviderIdForAuth(provider, { config: next }),
        });
        if (
          !sharedWrite &&
          !selectedModel &&
          !configuredProfileId &&
          order &&
          !order.includes(profileId)
        ) {
          const commands = apiKeySelectionCommands(
            { config: next, provider, agentId: params.agentId },
            profileId,
          );
          selectionWarning = [
            `API key saved, but the account order for ${JSON.stringify(provider)} leaves it out. To use it for ${JSON.stringify(params.agentId)}, run ${commands.length === 1 ? "this command:" : "these commands, choosing <provider/model> from the list:"}`,
            ...commands,
          ].join("\n\n");
        }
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
  const applicationWarning =
    configChanged && !(application.claimed && (await application.result) === "applied")
      ? `API key saved, but the Gateway has not confirmed applying the provider settings. Run \`${formatRecoveryCommand("openclaw gateway restart")}\` to apply them.`
      : undefined;
  const warning = [selectionWarning, applicationWarning].filter(Boolean).join("\n\n");
  return {
    profileId,
    ...(warning ? { warning } : {}),
    ...(billingRouteWarnings.length > 0 ? { billingRouteWarnings } : {}),
    ...(modelAccess ? { modelAccess } : {}),
  };
}
