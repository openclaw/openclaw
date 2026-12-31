import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import {
  getPluginRegistryGatewayChannelRegistration,
  getPluginRegistryGatewayOwner,
  isPluginRegistryGatewayViewOf,
} from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getPluginRuntimeLoadContext } from "../../plugins/runtime/load-context.js";
import { findChannelRegistration } from "../plugins/registry-loader.js";

type AdmittingGatewayDeliveryInput = {
  registry: PluginRegistry;
  cfg: OpenClawConfig;
  channel: string;
  prepareRuntimeHandoff?: (cfg: OpenClawConfig) => OpenClawConfig;
};

export async function runAdmittingGatewayDelivery<T>(
  input: AdmittingGatewayDeliveryInput,
  deliver: (cfg: OpenClawConfig, assertCurrent?: () => void) => Promise<T>,
): Promise<T> {
  const { registry } = input;
  const owner = getPluginRegistryGatewayOwner(registry);
  if (!owner) {
    return await deliver(input.cfg);
  }
  const currentForDelivery = owner.currentForDelivery ?? owner.current;
  const current = currentForDelivery();
  const reject = (message: string): never => {
    throw new PlatformMessageNotDispatchedError(message, {
      cause: new Error(message),
      retryable: false,
    });
  };
  if (!current) {
    return reject("The Gateway that admitted this reply is closing.");
  }
  const assertCurrent = () => {
    if (currentForDelivery() !== current) {
      reject("The reply delivery runtime changed before sending.");
    }
  };
  if (current === registry || isPluginRegistryGatewayViewOf(registry, current)) {
    return await runOutsidePluginRuntimeGenerationScope(() =>
      withPluginRuntimeRegistryScope(current, () => deliver(input.cfg, assertCurrent)),
    );
  }
  const cfg = getPluginRuntimeLoadContext(current)?.rawConfig;
  const channel = findChannelRegistration(current, input.channel);
  const admittedChannel = getPluginRegistryGatewayChannelRegistration(registry, input.channel);
  const admittedConfig = admittedChannel?.config;
  const retainedChannel =
    channel &&
    admittedChannel?.pluginId === channel.pluginId &&
    admittedChannel.plugin === channel.plugin;
  if (
    !cfg ||
    !admittedConfig ||
    !isDeepStrictEqual(cfg.channels?.[input.channel], admittedConfig.channels?.[input.channel]) ||
    !isDeepStrictEqual(cfg.channels?.defaults, admittedConfig.channels?.defaults) ||
    !channel ||
    !retainedChannel ||
    !isDeepStrictEqual(
      cfg.plugins?.entries?.[channel.pluginId],
      admittedConfig.plugins?.entries?.[channel.pluginId],
    )
  ) {
    return reject("The reply channel changed; delivery was not started.");
  }
  const prepareRuntimeHandoff = input.prepareRuntimeHandoff;
  return await runOutsidePluginRuntimeGenerationScope(() =>
    withPluginRuntimeRegistryScope(current, () => {
      const preparedCfg = prepareRuntimeHandoff ? prepareRuntimeHandoff(cfg) : cfg;
      assertCurrent();
      return deliver(preparedCfg, assertCurrent);
    }),
  );
}
