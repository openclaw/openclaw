import { createActionGate, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionName } from "openclaw/plugin-sdk/channel-contract";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { listWhatsAppAccountIds, resolveWhatsAppAccount } from "./accounts.js";
import { normalizeWhatsAppMessagingTarget } from "./normalize-target.js";
import { resolveWhatsAppReactionLevel } from "./reaction-level.js";

const loadWhatsAppChannelReactAction = createLazyRuntimeModule(
  () => import("./channel-react-action.js"),
);

function resolveEnabledWhatsAppAgentReactions(cfg: OpenClawConfig, accountId?: string) {
  if (!cfg.channels?.whatsapp) {
    return undefined;
  }
  const gate = createActionGate(cfg.channels.whatsapp.actions);
  if (!gate("reactions")) {
    return undefined;
  }
  const resolved = resolveWhatsAppReactionLevel({ cfg, accountId });
  return resolved.agentReactionsEnabled ? resolved : undefined;
}

function resolveWhatsAppChatJidDeliveryTarget({ args }: { args: Record<string, unknown> }) {
  const chatJid = readStringParam(args, "chatJid");
  return chatJid ? normalizeWhatsAppMessagingTarget(chatJid) : undefined;
}

export const whatsappChannelActions = {
  agentPrompt: {
    reactionGuidance: ({ cfg, accountId }) => {
      const level = resolveEnabledWhatsAppAgentReactions(
        cfg,
        accountId ?? undefined,
      )?.agentReactionGuidance;
      return level ? { level, channelLabel: "WhatsApp" } : undefined;
    },
  },
  actions: {
    messageActionTargetAliases: {
      react: {
        aliases: ["chatJid", "messageId"],
        deliveryTargetAliases: ["chatJid"],
        resolveDeliveryTarget: resolveWhatsAppChatJidDeliveryTarget,
      },
      "upload-file": {
        aliases: ["chatJid"],
        deliveryTargetAliases: ["chatJid"],
        resolveDeliveryTarget: resolveWhatsAppChatJidDeliveryTarget,
      },
    },
    describeMessageTool: ({ cfg, accountId }) => {
      if (!cfg.channels?.whatsapp) {
        return null;
      }
      const gate = createActionGate(cfg.channels.whatsapp.actions);
      const actions: ChannelMessageActionName[] = [];
      const canReact =
        accountId != null
          ? Boolean(resolveEnabledWhatsAppAgentReactions(cfg, accountId))
          : listWhatsAppAccountIds(cfg).some((listedAccountId) => {
              const account = resolveWhatsAppAccount({ cfg, accountId: listedAccountId });
              return (
                account.enabled &&
                Boolean(resolveEnabledWhatsAppAgentReactions(cfg, listedAccountId))
              );
            });
      if (canReact) {
        actions.push("react");
      }
      if (gate("polls")) {
        actions.push("poll");
      }
      actions.push("upload-file");
      return {
        actions,
        schema: {
          actions: ["send", "upload-file"],
          visibility: "all-configured",
          properties: { gifPlayback: { type: "boolean" } },
        },
      };
    },
    supportsAction: ({ action }) => action === "react" || action === "upload-file",
    resolveExecutionMode: ({ action }) =>
      action === "react" || action === "upload-file" ? "gateway" : "local",
    handleAction: async (params) =>
      await (await loadWhatsAppChannelReactAction()).handleWhatsAppMessageAction(params),
  },
} satisfies Pick<ChannelPlugin, "agentPrompt" | "actions">;
