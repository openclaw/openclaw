import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { loadCurrentDeviceAuthToken } from "../lib/nodes/device-storage.ts";
import { readBootRecord } from "./boot-record.ts";
import type { ApplicationGatewayConnection } from "./gateway.ts";

export function readCredentialBootRecord(
  connection: Pick<
    ApplicationGatewayConnection,
    "gatewayUrl" | "token" | "bootstrapToken" | "password"
  >,
) {
  return !connection.bootstrapToken && !connection.password
    ? readBootRecord(gatewayCredentialScope(connection.gatewayUrl), (method) =>
        method === "token"
          ? connection.token
          : connection.token.trim()
            ? null
            : method === "device-token"
              ? loadCurrentDeviceAuthToken(connection.gatewayUrl)
              : "",
      )
    : null;
}
