import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  hasGatewayClientCap,
  isNativeAppUiClient,
} from "../../packages/gateway-protocol/src/client-info.js";
import { isOperatorUiClient } from "../utils/message-channel.js";
import { hasGatewayAdminScope } from "./operator-scopes.js";

/** Task acceptance surfaces only; this does not classify callers as general UI admins. */
export function supportsGatewayTaskSuggestions(
  client:
    | {
        connect: {
          client: { id?: string; mode?: string };
          role?: string;
          scopes?: readonly string[];
        };
      }
    | null
    | undefined,
  caps: string[] | null | undefined,
): boolean {
  const info = client?.connect.client;
  const taskUi =
    isOperatorUiClient(info) ||
    isNativeAppUiClient(info) ||
    (info?.id === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
      info.mode === GATEWAY_CLIENT_MODES.UI &&
      client?.connect.role === "operator");
  return (
    taskUi &&
    hasGatewayAdminScope(client) &&
    hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.TASK_SUGGESTIONS)
  );
}
