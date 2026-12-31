import { normalizeChatType, type ChatType } from "../channels/chat-type.js";
import { isRouteBinding, listConfiguredBindings } from "../config/bindings.js";
import type { AgentRouteBinding } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  normalizeRouteBindingChannelId,
  normalizeRouteBindingId,
  normalizeRouteBindingRoles,
  resolveNormalizedRouteBindingMatch,
  routeBindingScopeMatches,
} from "./binding-scope.js";
import { peerKindMatches } from "./peer-kind-match.js";
import { normalizeAgentId } from "./session-key.js";

function resolveNormalizedBoundAccountMatch(binding: AgentRouteBinding) {
  const baseMatch = resolveNormalizedRouteBindingMatch(binding);
  const match = binding.match;
  if (!baseMatch) {
    return null;
  }
  let peerId: string | undefined;
  let peerKind: ChatType | undefined;
  if (match.peer) {
    peerId = normalizeRouteBindingId(match.peer.id) || undefined;
    peerKind = normalizeChatType(match.peer.kind);
    if (!peerId || !peerKind) {
      return null;
    }
  }
  return {
    ...baseMatch,
    peerId,
    peerKind,
    guildId: normalizeRouteBindingId(match.guildId) || null,
    teamId: normalizeRouteBindingId(match.teamId) || null,
    roles: normalizeRouteBindingRoles(match.roles),
  };
}

export function resolveFirstBoundAccountId(params: {
  cfg: OpenClawConfig;
  channelId: string;
  agentId: string;
  peerId?: string;
  exactPeerIdAliases?: string[];
  peerKind?: ChatType;
  groupSpace?: string | null;
  memberRoleIds?: string[];
}): string | undefined {
  const normalizedChannel = normalizeRouteBindingChannelId(params.channelId);
  if (!normalizedChannel) {
    return undefined;
  }
  const normalizedAgentId = normalizeAgentId(params.agentId);
  const exactPeerIds = new Set(
    [params.peerId ?? "", ...(params.exactPeerIdAliases ?? [])]
      .map((peerId) => peerId.trim())
      .filter(Boolean),
  );
  const hasPeerContext = exactPeerIds.size > 0;
  const normalizedPeerKind = normalizeChatType(params.peerKind);
  let memberRoleIds: Set<string> | undefined;
  const scope = {
    groupSpace: params.groupSpace,
    get memberRoleIds() {
      return params.memberRoleIds ? (memberRoleIds ??= new Set(params.memberRoleIds)) : undefined;
    },
  };
  let wildcardPeerMatch: string | undefined;
  let channelOnlyFallback: string | undefined;
  for (const binding of listConfiguredBindings(params.cfg)) {
    if (!isRouteBinding(binding)) {
      continue;
    }
    const resolved = resolveNormalizedBoundAccountMatch(binding);
    if (
      !resolved ||
      resolved.channelId !== normalizedChannel ||
      resolved.agentId !== normalizedAgentId
    ) {
      continue;
    }
    if (!routeBindingScopeMatches(resolved, scope)) {
      continue;
    }
    if (!hasPeerContext) {
      return resolved.accountId;
    }
    if (resolved.peerId === "*") {
      if (
        !resolved.peerKind ||
        !normalizedPeerKind ||
        !peerKindMatches(resolved.peerKind, normalizedPeerKind)
      ) {
        continue;
      }
      wildcardPeerMatch ??= resolved.accountId;
    } else if (resolved.peerId) {
      if (
        resolved.peerKind &&
        normalizedPeerKind &&
        !peerKindMatches(resolved.peerKind, normalizedPeerKind)
      ) {
        continue;
      }
      if (exactPeerIds.has(resolved.peerId)) {
        return resolved.accountId;
      }
    } else {
      channelOnlyFallback ??= resolved.accountId;
    }
  }
  return wildcardPeerMatch ?? channelOnlyFallback;
}
