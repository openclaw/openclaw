import { isNativeAppUiClient } from "../../packages/gateway-protocol/src/client-info.js";
import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

export type HttpDeviceLoginResolver = (
  identity: Readonly<PairedDeviceTokenIdentity>,
) => string | undefined;

export function createNativeAppDeviceLoginResolver(
  clients: ReadonlySet<GatewayWsClient>,
): HttpDeviceLoginResolver {
  return (identity) => {
    for (const client of clients) {
      const grant = client.internal?.operatorDeviceTokenIdentity;
      if (
        grant?.deviceId === identity.deviceId &&
        grant.key === identity.key &&
        !client.invalidated &&
        isNativeAppUiClient(client.connect.client) &&
        client.authPolicy?.verifiedIdentity
      ) {
        return client.authPolicy.verifiedIdentity;
      }
    }
    return undefined;
  };
}
