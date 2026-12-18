import { hasPluginSessionsChangedSubscribers } from "../plugins/gateway-events.js";

export function hasSessionChangeReceivers(connIds: ReadonlySet<string>): boolean {
  return connIds.size > 0 || hasPluginSessionsChangedSubscribers();
}
