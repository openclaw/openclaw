import { readCapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigMutationOwner } from "../../lib/config/config-mutation-runner.ts";
import {
  loadPluginCatalog,
  runPluginConfigMutation,
  setPluginEnabled,
  type PluginMutationResult,
} from "../../lib/plugins/index.ts";

export async function ensureOnnx(
  runtimeConfig: ConfigMutationOwner,
  client: GatewayBrowserClient,
  isCurrent: () => boolean,
) {
  if (!isCurrent()) {
    return null;
  }
  const { plugins } = await loadPluginCatalog(client);
  const onnx = plugins.find((plugin) => plugin.id === "onnx");
  if (!isCurrent() || (onnx?.installed && onnx.enabled)) {
    return null;
  }
  const result = await runPluginConfigMutation(
    runtimeConfig,
    client,
    (current) =>
      onnx?.installed
        ? setPluginEnabled(current, "onnx", true)
        : current.request<PluginMutationResult>("plugins.install", {
            source: "official",
            pluginId: "onnx",
            enable: true,
          }),
    { canDispatch: isCurrent },
  ).catch((error: unknown) => {
    if (
      error instanceof GatewayRequestError &&
      readCapabilityConsentErrorDetails(error.details)?.pluginId === "onnx"
    ) {
      return null;
    }
    throw error;
  });
  if (!result) {
    return "review";
  }
  const { value, refreshError } = result;
  if (value.restartRequired) {
    return "restart";
  }
  if (!value.plugin.enabled) {
    return "unavailable";
  }
  return refreshError ? "refresh" : null;
}
