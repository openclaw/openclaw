import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";

export const getGatewayExtensionRelayModule = createLazyRuntimeModule(
  () => import("./extension-relay/gateway-relay-route.js"),
);

export const getExtensionRelayModule = createLazyRuntimeModule(
  () => import("./extension-relay/relay-lifecycle.js"),
);
