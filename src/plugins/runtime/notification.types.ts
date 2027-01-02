import type { OperatorScope } from "../../gateway/operator-scopes.js";

export type PluginNotificationAudience =
  | { sessionKey: string; agentId?: string; requiredScopes?: OperatorScope[] }
  | { profileId: string; requiredScopes?: OperatorScope[] }
  | { admins: true };

export type PluginNotificationInput = {
  key: string;
  kind: "action" | "info";
  audience: PluginNotificationAudience;
  title: string;
  body?: string;
  page: { id: string; params?: Record<string, string> };
  alert?: boolean;
};
