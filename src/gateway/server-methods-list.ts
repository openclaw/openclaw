import { listLoadedChannelPlugins } from "../channels/plugins/registry-loaded.js";
import { listCoreAdvertisedGatewayMethodNames } from "./methods/core-method-policy.js";

export function listGatewayMethods(): string[] {
  const coreMethods = listCoreAdvertisedGatewayMethodNames();
  const methods: string[] = [];
  for (const plugin of listLoadedChannelPlugins()) {
    methods.push(...(plugin.gatewayMethods ?? []));
    for (const descriptor of plugin.gatewayMethodDescriptors ?? []) {
      methods.push(descriptor.name);
    }
  }
  return Array.from(new Set([...coreMethods, ...methods]));
}
