import { getGatewaySessionMessageSubscriptionCoordinator as getCoordinator } from "@openclaw/gateway-client/browser";
import { subscriptionHistoryFor } from "../../api/gateway-connect-plan.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { areUiSessionKeysEquivalent } from "./session-key.ts";

export {
  releaseGatewaySessionMessageSubscription,
  resetGatewaySessionMessageSubscriptionCoordinator,
} from "@openclaw/gateway-client/browser";

type SubscriptionOptions = NonNullable<Parameters<ReturnType<typeof getCoordinator>["acquire"]>[1]>;

export function getGatewaySessionMessageSubscriptionCoordinator(client: GatewayBrowserClient) {
  return getCoordinator(client, { keysEquivalent: areUiSessionKeysEquivalent });
}

export function acquireSessionMessages(
  client: GatewayBrowserClient,
  key: string,
  options: SubscriptionOptions,
) {
  return getGatewaySessionMessageSubscriptionCoordinator(client).acquire(key, {
    ...options,
    initialHistory: subscriptionHistoryFor(client, options.initialHistory),
  });
}
