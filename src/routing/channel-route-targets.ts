import { isRecord as hasRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { AgentSelectionRequiredError } from "../agents/agent-scope-config.js";
import { normalizeChatChannelId } from "../channels/ids.js";
import { listRouteBindings } from "../config/bindings.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { peerKindMatches } from "./peer-kind-match.js";
import { resolveAgentRoute, type ResolveAgentRouteInput, type RoutePeer } from "./resolve-route.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId, normalizeAgentId } from "./session-key.js";

type ChannelRouteTarget = {
  agentId: string;
  channels: string[];
};

const CHANNELS_CONFIG_META_KEYS = new Set(["defaults", "modelByChannel"]);

function normalizeConfiguredChannelKey(raw?: string | null): string {
  return normalizeChatChannelId(raw) ?? normalizeLowercaseStringOrEmpty(raw);
}

function listConfiguredChannelIds(cfg: OpenClawConfig): string[] {
  if (!hasRecord(cfg.channels)) {
    return [];
  }
  return Object.entries(cfg.channels)
    .filter(([id, value]) => {
      if (CHANNELS_CONFIG_META_KEYS.has(id)) {
        return false;
      }
      return !(hasRecord(value) && value.enabled === false);
    })
    .map(([id]) => normalizeConfiguredChannelKey(id))
    .filter(Boolean)
    .toSorted();
}

function listConfiguredChannelAccountIds(cfg: OpenClawConfig, channelId: string): string[] {
  if (!hasRecord(cfg.channels)) {
    return [];
  }
  const channel = Object.entries(cfg.channels).find(
    ([id]) => normalizeConfiguredChannelKey(id) === channelId,
  )?.[1];
  if (!hasRecord(channel) || !hasRecord(channel.accounts)) {
    return [];
  }
  return Object.entries(channel.accounts)
    .filter(([, value]) => !(hasRecord(value) && value.enabled === false))
    .map(([accountId]) => normalizeAccountId(accountId))
    .toSorted();
}

function addTarget(byAgent: Map<string, Set<string>>, agentId: string, channel: string): void {
  const normalizedAgentId = normalizeAgentId(agentId);
  const trimmedChannel = channel.trim();
  if (!trimmedChannel) {
    return;
  }
  const channels = byAgent.get(normalizedAgentId) ?? new Set<string>();
  channels.add(trimmedChannel);
  byAgent.set(normalizedAgentId, channels);
}

export function collectChannelRouteTargets(cfg: OpenClawConfig): ChannelRouteTarget[] {
  const byAgent = new Map<string, Set<string>>();

  for (const binding of listRouteBindings(cfg)) {
    addTarget(byAgent, binding.agentId, normalizeLowercaseStringOrEmpty(binding.match.channel));
  }

  for (const channel of listConfiguredChannelIds(cfg)) {
    const accountIds = listConfiguredChannelAccountIds(cfg, channel);
    const sampledAccountIds = accountIds.length > 0 ? accountIds : [DEFAULT_ACCOUNT_ID];
    for (const accountId of sampledAccountIds) {
      try {
        const route = resolveAgentRoute({ cfg, channel, accountId });
        addTarget(byAgent, route.agentId, channel);
      } catch (error) {
        if (!(error instanceof AgentSelectionRequiredError)) {
          throw error;
        }
      }
    }
  }

  return Array.from(byAgent.entries())
    .map(([agentId, channels]) => ({
      agentId,
      channels: Array.from(channels).toSorted(),
    }))
    .toSorted((a, b) => a.agentId.localeCompare(b.agentId));
}

export function collectChannelAccountRouteAgentIds(
  cfg: OpenClawConfig,
  channel: string,
  accountId: string,
  options: {
    peerKind?: RoutePeer["kind"];
    routeContext?: Pick<ResolveAgentRouteInput, "guildId" | "teamId" | "memberRoleIds">;
  } = {},
): string[] {
  const scopes = listRouteBindings(cfg)
    .filter((binding) => normalizeLowercaseStringOrEmpty(binding.match.channel) === channel)
    .map(({ match }) => ({
      peer: match.peer,
      guildId: match.guildId,
      teamId: match.teamId,
      memberRoleIds: match.roles,
    }));
  const agents = new Set<string>();
  for (const scope of [{ peer: undefined }, ...scopes]) {
    const peers = scope.peer
      ? [scope.peer]
      : [
          { kind: "direct" as const, id: "*" },
          { kind: "group" as const, id: "*" },
        ];
    for (const sampledPeer of peers) {
      if (options.peerKind && !peerKindMatches(sampledPeer.kind, options.peerKind)) {
        continue;
      }
      const peer = options.peerKind ? { ...sampledPeer, kind: options.peerKind } : sampledPeer;
      try {
        agents.add(
          resolveAgentRoute({
            cfg,
            channel,
            accountId,
            ...scope,
            ...options.routeContext,
            peer,
          }).agentId,
        );
      } catch (error) {
        if (!(error instanceof AgentSelectionRequiredError)) {
          throw error;
        }
      }
    }
  }
  return [...agents];
}
