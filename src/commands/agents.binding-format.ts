import type { AgentRouteBinding } from "../config/types.js";

export function describeBinding(binding: AgentRouteBinding): string {
  const match = binding.match;
  const parts = [match.channel];
  if (match.accountId) {
    parts.push(`accountId=${match.accountId}`);
  }
  if (match.peer) {
    parts.push(`peer=${match.peer.kind}:${match.peer.id}`);
  }
  if (match.guildId) {
    parts.push(`guild=${match.guildId}`);
  }
  if (match.teamId) {
    parts.push(`team=${match.teamId}`);
  }
  if (match.roles?.length) {
    parts.push(`roles=${match.roles.join(",")}`);
  }
  return parts.join(" ");
}

export function bindingSessionFields(binding: AgentRouteBinding) {
  const { dmScope, groupScope } = binding.session ?? {};
  if (!dmScope && !groupScope) {
    return {};
  }
  return {
    session: { ...(dmScope ? { dmScope } : {}), ...(groupScope ? { groupScope } : {}) },
  };
}

export function describeBindingDetails(binding: AgentRouteBinding): string {
  const description = describeBinding(binding);
  const { session } = bindingSessionFields(binding);
  if (!session) {
    return description;
  }
  const scopes = Object.entries(session).map(([key, value]) => `session.${key}=${value}`);
  return [description, ...scopes].join(" ");
}

export function describeBindingConflict(conflict: {
  binding: AgentRouteBinding;
  existingAgentId: string;
}): string {
  return `${describeBinding(conflict.binding)} (agent=${conflict.existingAgentId})`;
}
