import {
  ErrorCodes,
  errorShape,
  validateModelsAuthRefreshParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/runtime-snapshots.js";
import { resolveSharedMainAuthLoginTarget } from "../../agents/auth-profiles/shared-login-target.js";
import {
  ensureAuthProfileStoreAsync,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store-runtime.js";
import { isSharedMainAuthProfileAgentDir } from "../../agents/auth-profiles/store.js";
import {
  clearTransientCooldowns,
  readInlineProviderApiKeyUsage,
} from "../../agents/auth-profiles/usage-state.js";
import {
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "../../agents/model-auth-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearProviderRateLimitGates } from "../../llm/provider-rate-limit.js";
import { refreshModelAuthStateAfterMutation } from "../model-auth-refresh.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import { respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

/** Rate-limit gates are keyed by secret, so name every one this agent can send with. */
async function releaseAgentRateLimitGates(
  config: OpenClawConfig,
  agentDir: string | undefined,
  assertCurrent: () => void,
): Promise<void> {
  const store = await ensureAuthProfileStoreAsync(agentDir, { config, syncExternalCli: false });
  const profileSecrets = Object.values(store.profiles).map((profile) =>
    profile.type === "api_key"
      ? profile.key
      : profile.type === "token"
        ? profile.token
        : profile.access,
  );
  // Config and env keys have no profile; their failures are recorded per provider.
  const inlineSecrets = Object.keys(config.models?.providers ?? {})
    .filter((provider) => readInlineProviderApiKeyUsage(store, provider).stats)
    .map(
      (provider) =>
        resolveUsableCustomProviderApiKey({ cfg: config, provider })?.apiKey ??
        resolveConfigAwareEnvApiKey(config, provider)?.apiKey,
    );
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
          // Clear shared store cooldowns first so inherited credentials recover
          const sharedResult = await updateAuthProfileStoreWithLock({
            sharedStoreWrite: true,
            assertCurrent,
            updater: (store) => clearTransientCooldowns(store),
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
          if (scope.agentDir && !isSharedMainAuthProfileAgentDir(scope.agentDir)) {
            const localResult = await updateAuthProfileStoreWithLock({
              agentDir: scope.agentDir,
              assertCurrent,
              updater: (store) => clearTransientCooldowns(store),
            });
            if (localResult === null) {
              respond(
                false,
                undefined,
                errorShape(
                  ErrorCodes.UNAVAILABLE,
                  `Auth store for agent "${scope.agentId}" is temporarily unavailable; retry the refresh.`,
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
