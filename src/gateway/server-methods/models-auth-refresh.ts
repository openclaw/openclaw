import {
  ErrorCodes,
  errorShape,
  validateModelsAuthRefreshParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { mergeAuthProfileStores } from "../../agents/auth-profiles/persisted.js";
import { listRuntimeLocalProfileIds } from "../../agents/auth-profiles/runtime-snapshot-owner.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/runtime-snapshots.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import {
  ensureAuthProfileStoreAsync,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store-runtime.js";
import { isSharedMainAuthProfileAgentDir } from "../../agents/auth-profiles/store.js";
import type {
  AuthProfileStore,
  RuntimeAuthProfileStore,
} from "../../agents/auth-profiles/types.js";
import { clearTransientCooldowns } from "../../agents/auth-profiles/usage-state.js";
import {
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "../../agents/model-auth-provider-config.js";
import { resolveProviderAuthAliasMap } from "../../agents/provider-auth-aliases.js";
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

/** The shared rows with this agent's own order and profiles over them, as the auth-store owner composes them. */
function composeLocalOverShared(
  shared: AuthProfileStore,
  published: AuthProfileStore,
  localIds: readonly string[] | undefined,
): AuthProfileStore {
  const runtime = published as RuntimeAuthProfileStore;
  const orderKeys = new Set(runtime.runtimeLocalOrderProviderIds ?? []);
  const order = Object.fromEntries(
    Object.entries(published.order ?? {}).filter(([provider]) => orderKeys.has(provider)),
  );
  const profiles = Object.fromEntries(
    (localIds ?? []).flatMap((id) =>
      published.profiles[id] ? [[id, published.profiles[id]]] : [],
    ),
  );
  const local: RuntimeAuthProfileStore = {
    version: published.version,
    profiles,
    ...(Object.keys(order).length > 0 ? { order } : {}),
    runtimeLocalProfileIds: [...(localIds ?? [])],
  };
  // The published rows fill what the shared store lacks; fresh shared rows beat stale ones.
  return mergeAuthProfileStores(mergeAuthProfileStores(published, shared), local);
}

/** Rate-limit gates are keyed by secret, so name every one this agent can send with. */
async function releaseAgentRateLimitGates(
  config: OpenClawConfig,
  agentDir: string | undefined,
  assertCurrent: () => void,
): Promise<void> {
  const store = await ensureAuthProfileStoreAsync(agentDir, { config, syncExternalCli: false });
  const profileTargets = [...selectProfileIds(config, store)].flatMap((profileId) => {
    const profile = store.profiles[profileId];
    const credential =
      profile?.type === "api_key"
        ? profile.key
        : profile?.type === "token"
          ? profile.token
          : profile?.access;
    if (!profile || !credential) {
      return [];
    }
    // A routed model keeps its own provider id on the gate while its key is stored under the
    // route's credential provider; the endpoint-aware alias map names those models.
    const routed = Object.entries(resolveProviderAuthAliasMap({ config }))
      .filter(([alias, target]) => target === profile.provider && alias !== profile.provider)
      .map(([alias]) => alias);
    return [profile.provider, ...routed].map((provider) => ({ provider, credential }));
  });
  // Config and env keys have no profile and record no health for throttling, so ask every
  // configured provider and every provider that currently holds a gate.
  const providers = new Set([
    ...Object.keys(config.models?.providers ?? {}),
    ...listProviderRateLimitGateProviders(),
  ]);
  const inlineTargets = [...providers].flatMap((provider) =>
    // The published config holds resolved secret refs, so read it as its own source.
    [
      resolveUsableCustomProviderApiKey({ cfg: config, sourceConfig: config, provider })?.apiKey,
      resolveConfigAwareEnvApiKey(config, provider)?.apiKey,
    ].flatMap((credential) => (credential ? [{ provider, credential }] : [])),
  );
  assertCurrent();
  clearProviderRateLimitGates([...profileTargets, ...inlineTargets]);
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
          // The auth-store owner publishes which profile ids this agent's own store holds.
          const localIds = (published as RuntimeAuthProfileStore).runtimeLocalProfileIds
            ? listRuntimeLocalProfileIds(published)
            : undefined;
          if (localAgentDir && !localIds) {
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.UNAVAILABLE,
                `Auth store ownership for agent "${scope.agentId}" could not be established; nothing was changed. Retry the refresh.`,
              ),
            );
            return;
          }
          // Clear shared store cooldowns first so inherited credentials recover
          let sharedCleared = false;
          const sharedResult = await updateAuthProfileStoreWithLock({
            sharedStoreWrite: true,
            assertCurrent,
            updater: (store) => {
              // Select from the rows being written: the published snapshot can predate them.
              const ids = selectProfileIds(
                config,
                composeLocalOverShared(store, published, localIds),
              );
              // A local profile hides the shared one with the same id, which is then another account.
              for (const id of localIds ?? []) {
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
