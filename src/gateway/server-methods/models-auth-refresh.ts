import {
  ErrorCodes,
  errorShape,
  validateModelsAuthRefreshParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import {
  loadPersistedAuthProfileStore,
  mergeAuthProfileStores,
} from "../../agents/auth-profiles/persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/runtime-snapshots.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import {
  ensureAuthProfileStoreAsync,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store-runtime.js";
import { isSharedMainAuthProfileAgentDir } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { clearTransientCooldowns } from "../../agents/auth-profiles/usage-state.js";
import {
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "../../agents/model-auth-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  clearProviderRateLimitGates,
  listProviderRateLimitGateProviders,
} from "../../llm/provider-rate-limit.js";
import { refreshModelAuthStateAfterMutation } from "../model-auth-refresh.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import { respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

/** Profiles this agent's auth order can select. Other stored accounts are not its to reset. */
function selectProfileIds(config: OpenClawConfig, ...stores: AuthProfileStore[]): Set<string> {
  const store = stores.reduce((merged, next) => mergeAuthProfileStores(merged, next));
  const providers = new Set(
    [...Object.values(store.profiles), ...Object.values(config.auth?.profiles ?? {})].map(
      (profile) => profile.provider,
    ),
  );
  return new Set(
    [...providers].flatMap((provider) =>
      resolveAuthProfileOrder({ cfg: config, store, provider, readinessMode: "read-only" }),
    ),
  );
}

/** Rate-limit gates are keyed by secret, so name every one this agent can send with. */
async function releaseAgentRateLimitGates(
  config: OpenClawConfig,
  agentDir: string | undefined,
  assertCurrent: () => void,
): Promise<void> {
  const store = await ensureAuthProfileStoreAsync(agentDir, { config, syncExternalCli: false });
  const profileSecrets = [...selectProfileIds(config, store)].map((profileId) => {
    const profile = store.profiles[profileId];
    return profile?.type === "api_key"
      ? profile.key
      : profile?.type === "token"
        ? profile.token
        : profile?.access;
  });
  // Config and env keys have no profile and record no health for throttling, so ask every
  // configured provider and every provider that currently holds a gate.
  const providers = new Set([
    ...Object.keys(config.models?.providers ?? {}),
    ...listProviderRateLimitGateProviders(),
  ]);
  const inlineSecrets = [...providers].flatMap((provider) => [
    // The published config holds resolved secret refs, so read it as its own source.
    resolveUsableCustomProviderApiKey({ cfg: config, sourceConfig: config, provider })?.apiKey,
    resolveConfigAwareEnvApiKey(config, provider)?.apiKey,
  ]);
  assertCurrent();
  clearProviderRateLimitGates(
    [...profileSecrets, ...inlineSecrets].filter((secret): secret is string => Boolean(secret)),
  );
}

export const modelsAuthRefreshHandlers: GatewayRequestHandlers = {
  "models.authRefresh": defineValidatedGatewayHandler(
    "models.authRefresh",
    validateModelsAuthRefreshParams,
    async (options) => {
      const { params, respond, context } = options;
      const config = context.getRuntimeConfig();
      const sharedTarget = resolveSharedMainAuthLoginTarget(config, params.agentId);
      const scope = sharedTarget
        ? { ok: true as const, ...sharedTarget }
        : resolveModelAuthAgentScope(
            config,
            params.agentId === undefined || params.agentId === ""
              ? tryResolveAmbientOwnerAgentId(config)
              : params.agentId,
          );
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        // An operator request that ends while a write waits for its owner must not commit.
        const { assertCurrent } = readGatewayRequestMutationAuthority(options);
        if (params.clearTransientCooldowns) {
          const published = await ensureAuthProfileStoreAsync(scope.agentDir, {
            config,
            syncExternalCli: false,
          });
          const localAgentDir =
            scope.agentDir && !isSharedMainAuthProfileAgentDir(scope.agentDir)
              ? scope.agentDir
              : undefined;
          const local = localAgentDir ? loadPersistedAuthProfileStore(localAgentDir) : null;
          // Clear shared store cooldowns first so inherited credentials recover
          let sharedCleared = false;
          const sharedResult = await updateAuthProfileStoreWithLock({
            sharedStoreWrite: true,
            assertCurrent,
            updater: (store) => {
              // Select from the rows being written: the published snapshot can predate them.
              const ids = selectProfileIds(config, published, store, ...(local ? [local] : []));
              // A local profile hides the shared one with the same id, which is then another account.
              for (const id of Object.keys(local?.profiles ?? {})) {
                ids.delete(id);
              }
              sharedCleared = clearTransientCooldowns(store, ids);
              return sharedCleared;
            },
          });
          if (sharedResult === null) {
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.UNAVAILABLE,
                "Shared auth store is temporarily unavailable; retry the refresh.",
              ),
            );
            return;
          }
          // Clear local agent store cooldowns if agent has distinct local store
          if (localAgentDir) {
            // The shared write is already committed, so a failure here has to say so.
            const localResult = await updateAuthProfileStoreWithLock({
              agentDir: localAgentDir,
              assertCurrent,
              updater: (store) =>
                clearTransientCooldowns(
                  store,
                  selectProfileIds(config, published, sharedResult, store),
                ),
            }).catch(() => null);
            if (localResult === null) {
              respond(
                false,
                undefined,
                errorShape(
                  ErrorCodes.UNAVAILABLE,
                  `${sharedCleared ? "Shared auth store cooldowns were cleared, but the" : "The"} auth store for agent "${scope.agentId}" could not be updated. Its cooldowns and the rate-limit gates are unchanged; retry the refresh.`,
                ),
              );
              return;
            }
          }
        }
        // Explicit refresh must observe persisted changes that supplied no in-process receipt.
        clearRuntimeAuthProfileStoreSnapshots();
        await refreshModelAuthStateAfterMutation(context.getRuntimeConfig, scope.agentId);
        if (params.clearTransientCooldowns) {
          // Provider Retry-After floors also live in process; the stored reset alone admits nothing.
          // Read after the refresh so secret refs resolve from the published snapshot.
          await releaseAgentRateLimitGates(
            context.getRuntimeConfig(),
            scope.agentDir,
            assertCurrent,
          );
        }
        respond(true, { refreshed: true }, undefined);
      });
    },
  ),
};
