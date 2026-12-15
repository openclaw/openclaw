import { resolveNativeCommandSessionTargets } from "openclaw/plugin-sdk/command-auth-native";
import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveSlackDeferredActionTarget } from "./deferred-action-routing.js";
import type { SlackEventScope } from "./event-scope.js";
import { resolveSlackMainDmOwner } from "./main-dm-owner.js";

export function resolveSlackSlashRouting({
  route,
  command,
  slashCommand,
  eventScope,
  isRoomish,
  isDirectMessage,
  allowFrom,
  teamId,
  dmScope,
}: {
  route: ResolvedAgentRoute;
  command: { user_id: string; channel_id: string };
  slashCommand: { sessionPrefix: string; ephemeral: boolean };
  eventScope?: SlackEventScope;
  isRoomish: boolean;
  isDirectMessage: boolean;
  allowFrom?: Array<string | number>;
  teamId?: string;
  dmScope?: string;
}) {
  const slashUserTarget = resolveSlackDeferredActionTarget({
    eventScope,
    kind: "user",
    id: command.user_id,
  });
  const { sessionKey, commandTargetSessionKey } = resolveNativeCommandSessionTargets({
    agentId: route.agentId,
    sessionPrefix: slashCommand.sessionPrefix,
    userId: slashUserTarget.peerId,
    targetSessionKey: route.sessionKey,
    sessionKeyCase: "lowercase",
  });
  const slashReplyTarget = resolveSlackDeferredActionTarget({
    eventScope,
    kind: !slashCommand.ephemeral && isRoomish ? "channel" : "user",
    id: !slashCommand.ephemeral && isRoomish ? command.channel_id : command.user_id,
  }).target;
  const senderRecipient = normalizeLowercaseStringOrEmpty(command.user_id);
  const pinnedMainDmOwner =
    isDirectMessage && commandTargetSessionKey === route.mainSessionKey
      ? resolveSlackMainDmOwner(allowFrom, teamId, dmScope)
      : null;
  return {
    slashUserTarget,
    sessionKey,
    commandTargetSessionKey,
    slashReplyTarget,
    // A non-owner's route update is always skipped; it only carries the pin to reply setup.
    record:
      pinnedMainDmOwner && pinnedMainDmOwner !== senderRecipient
        ? {
            updateLastRoute: {
              sessionKey: route.mainSessionKey,
              channel: "slack",
              to: slashReplyTarget,
              accountId: route.accountId,
              mainDmOwnerPin: { ownerRecipient: pinnedMainDmOwner, senderRecipient },
            },
          }
        : undefined,
  };
}
