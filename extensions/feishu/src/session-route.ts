import {
  buildChannelOutboundSessionRoute,
  stripChannelTargetPrefix,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/channel-core";
import { captureChannelReadAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveFeishuAccount } from "./accounts.js";
import { resolveFeishuChatType } from "./chat-type.js";
import { getChatInfo, getChatMembers } from "./chat.js";
import { createFeishuClient } from "./client.js";
import { resolveConfiguredFeishuGroupSessionScope } from "./conversation-id.js";
import { resolveFeishuGroupConfig } from "./policy.js";
import { captureFeishuSendAuthority, withFeishuRequestContext } from "./send-context.js";
import { normalizeFeishuTarget, resolveReceiveIdType } from "./targets.js";

async function resolveDirectPeerId(
  params: ChannelOutboundSessionRouteParams,
  chatId: string,
): Promise<string | null> {
  const inherited = captureFeishuSendAuthority();
  const handoff = params.assertDirectAdapterHandoff;
  // A cold SDK client can wrap a transport refusal while preparing its token.
  // Only ordinary lookup failures should fall back to group routing.
  let refusal: { cause: unknown } | undefined;
  const assertCurrent =
    inherited || handoff
      ? () => {
          try {
            inherited?.();
            if (handoff !== inherited) {
              handoff?.();
            }
          } catch (cause) {
            refusal ??= { cause };
            throw cause;
          }
        }
      : undefined;
  return withFeishuRequestContext(assertCurrent, async () => {
    try {
      assertCurrent?.();
      const account = resolveFeishuAccount({ cfg: params.cfg, accountId: params.accountId });
      const client = createFeishuClient(account);
      const chat = await getChatInfo(client, chatId);
      if (resolveFeishuChatType(chat) !== "p2p") {
        return null;
      }
      // im.chat.get does not expose the p2p counterpart. The member list of a p2p
      // chat excludes bot members, so its single human member is the counterpart.
      assertCurrent?.();
      const page = await getChatMembers(client, chatId, 2, undefined, "open_id");
      if (page.members.length !== 1) {
        return null;
      }
      return page.members[0]?.member_id?.trim() || null;
    } catch {
      if (refusal) {
        throw refusal.cause;
      }
      // The SDK may reject before it reaches the next transport assertion.
      captureChannelReadAuthority()?.();
      assertCurrent?.();
      return null;
    }
  });
}

export async function resolveFeishuOutboundSessionRoute(params: ChannelOutboundSessionRouteParams) {
  const rawTarget = stripChannelTargetPrefix(params.target, "feishu", "lark");
  const target = normalizeFeishuTarget(rawTarget);
  if (!target) {
    return null;
  }
  let isGroup = resolveReceiveIdType(rawTarget) === "chat_id";
  let directPeerId: string | null = null;
  if (isGroup && target.startsWith("oc_")) {
    // Feishu chat ids cover both groups and p2p chats. Inbound DMs are scoped to
    // the sender's open id while the oc_ id stays the reply address, so outbound
    // routing has to resolve the same direct peer instead of assuming a group.
    directPeerId = await resolveDirectPeerId(params, target);
    if (directPeerId) {
      isGroup = false;
    }
  }
  const account = resolveFeishuAccount({ cfg: params.cfg, accountId: params.accountId });
  const groupSessionScope = isGroup
    ? resolveConfiguredFeishuGroupSessionScope({
        groupConfig: resolveFeishuGroupConfig({ cfg: account.config, groupId: target }),
        feishuCfg: account.config,
      })
    : undefined;
  // Sender/topic-scoped inbound sessions cannot be recovered from a bare outbound chat id.
  const recipientSessionExact = isGroup
    ? target.startsWith("oc_") && groupSessionScope === "group"
    : Boolean(directPeerId) || target.startsWith("ou_");
  const peerId = directPeerId ?? target;

  return buildChannelOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "feishu",
    accountId: params.accountId,
    recipientSessionExact,
    peer: {
      kind: isGroup ? "group" : "direct",
      id: peerId,
    },
    chatType: isGroup ? "group" : "direct",
    from: isGroup ? `feishu:group:${target}` : `feishu:${peerId}`,
    // Keep the p2p chat address for delivery even when the session peer is the sender.
    to: isGroup || directPeerId ? `chat:${target}` : target,
  });
}
