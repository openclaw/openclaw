/** Collects channel contract secret assignments during runtime preparation. */
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import { getBootstrapChannelSecrets } from "../channels/plugins/bootstrap-registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import {
  inspectChannelSecretContractApi,
  loadChannelSecretContractApi,
} from "./channel-contract-api.js";
import type { ResolverContext, SecretDefaults } from "./runtime-shared.js";

export type ChannelContractInspection = { ambientEnvTriggers: AmbientEnvTriggerPolicy };

/** Collects SecretRef assignments declared by active channel/plugin channel contracts. */
export async function collectChannelConfigAssignments(params: {
  config: OpenClawConfig;
  /** Defaults from the source config, used before assignment writes mutate config. */
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
  inspectChannelContracts?: ChannelContractInspection;
  /** Optional installed plugin roots for external channel contract loading. */
  loadablePluginOrigins?: ReadonlyMap<string, PluginOrigin>;
}): Promise<void> {
  const channelIds = Object.keys(params.config.channels ?? {}).filter((id) => id !== "defaults");
  if (channelIds.length === 0) {
    return;
  }
  // A preferred channel replacement can disable the bundled claimant during startup.
  const registry = params.context.manifestRegistry;
  const config = params.inspectChannelContracts
    ? (await import("../config/plugin-auto-enable.js")).applyPluginAutoEnable({
        config: params.context.sourceConfig,
        env: params.context.env,
        ...(registry ? { manifestRegistry: { diagnostics: [], ...registry } } : {}),
        ambientEnvTriggers: params.inspectChannelContracts.ambientEnvTriggers,
      }).config
    : params.config;
  for (const channelId of channelIds) {
    const request = {
      channelId,
      config,
      env: params.context.env,
      manifestRegistry: params.context.manifestRegistry,
      loadablePluginOrigins: params.loadablePluginOrigins,
    };
    const contract = params.inspectChannelContracts
      ? await inspectChannelSecretContractApi(request)
      : loadChannelSecretContractApi(request);
    const collectRuntimeConfigAssignments =
      contract?.collectRuntimeConfigAssignments ??
      getBootstrapChannelSecrets(
        channelId,
        params.inspectChannelContracts ? params.context.env : undefined,
      )?.collectRuntimeConfigAssignments;
    // Bootstrap contracts cover built-in channels before plugin contract loading is available.
    collectRuntimeConfigAssignments?.(params);
  }
}
