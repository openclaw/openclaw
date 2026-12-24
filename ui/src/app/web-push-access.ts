import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

export type WebPushAccess = ReturnType<typeof readWebPushAccess>;

export function readWebPushAccess(snapshot: ApplicationGatewaySnapshot) {
  return {
    canManage: canCallGatewayMethod(snapshot, "push.web.subscribe", "operator.write", {
      requireAdvertisement: false,
    }),
    canReadPreferences: canCallGatewayMethod(
      snapshot,
      "push.web.preferences.get",
      "operator.read",
      {
        requireAdvertisement: false,
      },
    ),
  };
}
