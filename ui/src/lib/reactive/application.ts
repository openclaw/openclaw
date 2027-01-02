import type { AgentSelectionCapability } from "../../app/agent-selection.ts";
import type { ApplicationConfigCapability } from "../../app/config.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import type { MentionsCapability, PluginNotificationsCapability } from "../../app/mentions.ts";
import type { ApplicationOverlays } from "../../app/overlays-types.ts";
import type { SidebarAttentionStore } from "../../app/sidebar-attention-store.ts";
import { projectOwner, projectSource } from "./projection.ts";
import { createSharedOwnerProjection } from "./shared-owner-projection.ts";

export const projectGateway = createSharedOwnerProjection((gateway: ApplicationGateway) => ({
  snapshot: gateway.snapshot,
  connection: gateway.connection,
  connectionRevision: gateway.connectionRevision,
}));

export function projectGatewayEventLog(source: ApplicationGateway) {
  return projectSource(source, {
    read: (gateway) => ({ entries: gateway.eventLog, revision: gateway.eventLogRevision }),
    subscribe: (gateway, notify) => gateway.subscribeEventLog(notify),
    equality: "revision",
  });
}

export const projectApplicationConfig = createSharedOwnerProjection(
  (config: ApplicationConfigCapability) => config.current,
);

export function projectAgentSelection(source: AgentSelectionCapability) {
  return projectOwner(source, (selection) => ({
    state: selection.state,
    intentRevision: selection.intentRevision,
  }));
}

export function projectOverlays(source: ApplicationOverlays) {
  return projectOwner(source, (overlays) => overlays.snapshot);
}

export function projectMentions(source: MentionsCapability) {
  return projectOwner(source, (mentions) => mentions.snapshot);
}

export function projectPluginNotifications(source: PluginNotificationsCapability) {
  return projectOwner(source, (notifications) => notifications.snapshot);
}

export function projectSidebarAttention(source: SidebarAttentionStore) {
  return projectOwner(source, (attention) => attention.entries);
}

export function projectSidebarAttentionSeen(source: SidebarAttentionStore) {
  return projectOwner(source, (attention) => attention.seen);
}
