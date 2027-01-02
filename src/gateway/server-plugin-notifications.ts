import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginNotificationInput } from "../plugins/runtime/notification.types.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { getInProcessGatewayRequestContext } from "./server-plugin-in-process-dispatch.js";

function requireOwnedNotifications(resolveGatewayContext?: GatewayContextResolver) {
  const pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId;
  const notifications = (resolveGatewayContext?.() ?? getInProcessGatewayRequestContext())
    ?.pluginNotifications;
  if (!pluginId || !notifications) {
    throw new Error("Plugin notifications require an active Gateway and plugin identity.");
  }
  return { pluginId, notifications };
}

export async function publishOwnedPluginNotification(
  params: PluginNotificationInput,
  resolveGatewayContext?: GatewayContextResolver,
): Promise<{ alerted: boolean }> {
  const { pluginId, notifications } = requireOwnedNotifications(resolveGatewayContext);
  return await notifications.publish(pluginId, params);
}

export async function clearOwnedPluginNotification(
  params: { key: string },
  resolveGatewayContext?: GatewayContextResolver,
): Promise<void> {
  const { pluginId, notifications } = requireOwnedNotifications(resolveGatewayContext);
  await notifications.clear(pluginId, params.key);
}
