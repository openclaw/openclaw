import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectChannelAccountRouteAgentIds,
  normalizeAgentId,
  resolveAgentRoute,
  type RoutePeer,
} from "openclaw/plugin-sdk/routing";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeDiscordAccountConfig } from "../accounts.js";
import { buildDiscordRoutePeer } from "../monitor/route-resolution.js";
import { parseDiscordTarget } from "../target-parsing.js";
import { resolveDiscordVoiceEnabled } from "./config.js";

export function collectDiscordVoiceModelProfileRefs(params: {
  cfg: OpenClawConfig;
  accountId: string;
  agentId: string;
}): readonly string[] {
  const { cfg, accountId } = params;
  const account = mergeDiscordAccountConfig(cfg, accountId);
  const voice = account.voice;
  const model = normalizeOptionalString(voice?.model);
  if (
    cfg.channels?.discord?.enabled === false ||
    account.enabled === false ||
    !resolveDiscordVoiceEnabled(voice) ||
    !model
  ) {
    return [];
  }
  const allowedChannels = voice?.allowedChannels?.filter(
    ({ guildId, channelId }) => guildId.trim() && channelId.trim(),
  );
  if (allowedChannels?.length === 0) {
    return [];
  }
  const agentId = normalizeAgentId(params.agentId);
  const ownsRoute = (peer: RoutePeer, guildId?: string): boolean => {
    try {
      return (
        resolveAgentRoute({ cfg, channel: "discord", accountId, peer, guildId }).agentId === agentId
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "AGENT_SELECTION_REQUIRED"
      ) {
        throw error;
      }
      return false;
    }
  };
  if (voice?.agentSession?.mode === "target") {
    let target: ReturnType<typeof parseDiscordTarget>;
    try {
      target = parseDiscordTarget(voice.agentSession.target?.trim() ?? "", {
        defaultKind: "channel",
      });
    } catch {
      return [];
    }
    if (!target) {
      return [];
    }
    const peer = buildDiscordRoutePeer({
      isDirectMessage: target.kind === "user",
      isGroupDm: false,
      directUserId: target.id,
      conversationId: target.id,
    });
    const ownsTargetRoute =
      target.kind === "user"
        ? ownsRoute(peer)
        : allowedChannels?.some(
            ({ guildId, channelId }) =>
              channelId.trim() === target.id && ownsRoute(peer, guildId.trim()),
          );
    return ownsTargetRoute ? [model] : [];
  }
  const ownsVoiceRoute = allowedChannels
    ? allowedChannels.some(({ guildId, channelId }) =>
        ownsRoute({ kind: "channel", id: channelId }, guildId),
      )
    : collectChannelAccountRouteAgentIds(cfg, "discord", accountId, {
        peerKind: "channel",
        routeContext: { teamId: undefined, memberRoleIds: undefined },
      }).includes(agentId);
  return ownsVoiceRoute ? [model] : [];
}
