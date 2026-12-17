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
  const peerId = match.peer && typeof match.peer.id === "string" ? match.peer.id.trim() : undefined;
  const peerKind = match.peer ? normalizeChatType(match.peer.kind) : undefined;
  return {
    ...baseMatch,
    peerId: peerId || undefined,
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
  canonicalPeerId?: (peerId: string, accountId: string) => string | undefined;
  parentPeerIds?: ReadonlySet<string>;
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
  let parentPeerMatch: string | undefined;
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
      const peerId =
        params.canonicalPeerId?.(resolved.peerId, resolved.accountId) ?? resolved.peerId;
      if (exactPeerIds.has(resolved.peerId) || exactPeerIds.has(peerId)) {
        return resolved.accountId;
      }
      if (params.parentPeerIds?.has(resolved.peerId) || params.parentPeerIds?.has(peerId)) {
        parentPeerMatch ??= resolved.accountId;
      }
    } else {
      channelOnlyFallback ??= resolved.accountId;
    }
  }
  return parentPeerMatch ?? wildcardPeerMatch ?? channelOnlyFallback;
}
