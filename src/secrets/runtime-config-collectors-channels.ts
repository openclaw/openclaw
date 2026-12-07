/** Collects channel contract secret assignments during runtime preparation. */
import { getBootstrapChannelSecrets } from "../channels/plugins/bootstrap-registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import {
  inspectChannelSecretContractApi,
  loadChannelSecretContractApi,
} from "./channel-contract-api.js";
import type { ResolverContext, SecretDefaults } from "./runtime-shared.js";

/** Collects SecretRef assignments declared by active channel/plugin channel contracts. */
export async function collectChannelConfigAssignments(params: {
  config: OpenClawConfig;
  /** Defaults from the source config, used before assignment writes mutate config. */
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
  inspectChannelContracts?: boolean;
  /** Optional installed plugin roots for external channel contract loading. */
  loadablePluginOrigins?: ReadonlyMap<string, PluginOrigin>;
}): Promise<void> {
  const channelIds = Object.keys(params.config.channels ?? {}).filter((id) => id !== "defaults");
  if (channelIds.length === 0) {
    return;
  }
  for (const channelId of channelIds) {
    const request = {
      channelId,
      config: params.config,
      env: params.context.env,
      manifestRegistry: params.context.manifestRegistry,
      loadablePluginOrigins: params.loadablePluginOrigins,
    };
    const contract = params.inspectChannelContracts
      ? await inspectChannelSecretContractApi(request)
      : loadChannelSecretContractApi(request);
    const collectRuntimeConfigAssignments =
      contract?.collectRuntimeConfigAssignments ??
      getBootstrapChannelSecrets(channelId)?.collectRuntimeConfigAssignments;
    // Bootstrap contracts cover built-in channels before plugin contract loading is available.
    collectRuntimeConfigAssignments?.(params);
  }
}
