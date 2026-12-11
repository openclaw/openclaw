import { SLIM_HELLO_BOOTSTRAP_KEYS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { HelloOk } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayAuthMethod } from "../../auth-policy.types.js";

type GatewayHello = Omit<HelloOk, "auth"> & {
  auth: Omit<HelloOk["auth"], "method"> & { method?: GatewayAuthMethod };
};

// Surface capability URLs and all authorization data stay in the final frame.
export function projectSlimHello(hello: GatewayHello) {
  const { type, protocol, server, auth, policy, pluginSurfaceUrls } = hello;
  const authorization = {
    type,
    protocol,
    server,
    auth,
    policy,
    ...(pluginSurfaceUrls ? { pluginSurfaceUrls } : {}),
    bootstrapPending: true as const,
  };
  const bootstrap = Object.fromEntries(
    SLIM_HELLO_BOOTSTRAP_KEYS.flatMap((key) =>
      hello[key] === undefined ? [] : [[key, hello[key]]],
    ),
  );
  return { authorization, bootstrap };
}
