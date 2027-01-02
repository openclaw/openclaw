import {
  ErrorCodes,
  validatePluginNotificationsDismissParams,
  validatePluginNotificationsListParams,
  validatePluginNotificationsMuteParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { PluginNotificationsListResult } from "../../../packages/gateway-protocol/src/schema/plugin-notifications.js";
import type { PluginNotifications } from "../plugin-notifications.js";
import { respondError } from "./response.js";
import type { GatewayClient, GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, type Validator } from "./validation.js";

function pluginNotificationHandler<Params>(
  method: string,
  validate: Validator<Params>,
  run: (
    notifications: PluginNotifications,
    client: GatewayClient,
    params: Params,
  ) => Promise<PluginNotificationsListResult>,
): GatewayRequestHandler {
  return async ({ client, context, params, respond }) => {
    if (!assertValidParams(params, validate, method, respond)) {
      return;
    }
    if (!context.pluginNotifications || !client?.authenticatedUserProfile) {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        "Plugin notifications need a signed-in person. Sign in and reconnect.",
      );
      return;
    }
    respond(true, await run(context.pluginNotifications, client, params), undefined);
  };
}

export const pluginNotificationHandlers: GatewayRequestHandlers = {
  "pluginNotifications.list": pluginNotificationHandler(
    "pluginNotifications.list",
    validatePluginNotificationsListParams,
    (notifications, client) => notifications.list(client),
  ),
  "pluginNotifications.dismiss": pluginNotificationHandler(
    "pluginNotifications.dismiss",
    validatePluginNotificationsDismissParams,
    (notifications, client, { ids }) => notifications.dismiss(client, ids),
  ),
  "pluginNotifications.mute": pluginNotificationHandler(
    "pluginNotifications.mute",
    validatePluginNotificationsMuteParams,
    (notifications, client, params) => notifications.mute(client, params),
  ),
};
