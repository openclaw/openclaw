import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OutboundMediaAccess } from "../media/load-options.js";
import { restrictOutboundMediaToManagedRoots } from "../media/read-capability.js";
import { resolveGroupToolPolicy } from "./agent-tools.policy.js";
import { resolveRequesterConversationToolPolicy } from "./requester-tool-policy.js";
import { resolveSenderToolPolicy } from "./sender-tool-policy.js";
import { isToolAllowedByPolicies } from "./tool-policy-match.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

/** Caller policy may remove workspace access, never expand the bound turn's access. */
export function restrictPluginDeliveryMedia({
  cfg,
  agentId,
  sessionKey,
  mediaAccess,
}: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  mediaAccess: OutboundMediaAccess;
}): OutboundMediaAccess {
  const caller = getGatewayToolCallerIdentity();
  const origin =
    caller?.agentId === agentId && caller.sessionKey === sessionKey
      ? caller.requesterOrigin
      : undefined;
  if (
    !origin ||
    isToolAllowedByPolicies("read", [
      resolveRequesterConversationToolPolicy({ config: cfg, agentId, requesterOrigin: origin }),
      // An admitted room can differ from the execution session's route. Only the
      // matching host caller can supply it, and this check can only deny reads.
      origin.chatType !== "direct" && origin.groupId
        ? resolveGroupToolPolicy({
            config: cfg,
            messageProvider: origin.messageProvider ?? undefined,
            admittedRequesterGroupId: origin.groupId,
            groupChannel: origin.groupChannel,
            groupSpace: origin.groupSpace,
            accountId: origin.accountId,
            senderId: origin.senderId,
            senderName: origin.senderName,
            senderUsername: origin.senderUsername,
            senderE164: origin.senderE164,
          })
        : undefined,
      resolveSenderToolPolicy({
        config: cfg,
        agentId,
        sessionKey: origin.sessionKey,
        messageProvider: origin.messageProvider ?? undefined,
        senderId: origin.senderId,
        senderName: origin.senderName,
        senderUsername: origin.senderUsername,
        senderE164: origin.senderE164,
      }),
    ])
  ) {
    return mediaAccess;
  }
  return restrictOutboundMediaToManagedRoots(cfg);
}
