import type { ResolvedChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { agentControlText } from "openclaw/plugin-sdk/interactive-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { parseMattermostQuestionContext } from "../normalize.js";
import {
  createMattermostInteractionHandler,
  type MattermostInteractionResponse,
} from "./interactions.js";
import {
  authorizeMattermostCommandInvocation,
  type MattermostCommandTurn,
} from "./monitor-auth.js";
import { buildMattermostButtonInteractionMessageSid } from "./monitor-context.js";
import { buildMattermostEventPlan, type MattermostEventPlan } from "./monitor-event-plan.js";
import { dispatchMattermostInteractionReply } from "./monitor-interaction-dispatch.js";
import type { MattermostModelPickerInteractionHandler } from "./monitor-model-picker.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { registerPluginHttpRoute } from "./runtime-api.js";

type MattermostAdmittedInteraction = {
  eventPlan: MattermostEventPlan;
  messageId: string;
  channelIngress: ResolvedChannelMessageIngress;
};

export function registerMattermostInteractions(params: {
  monitor: MattermostMonitorContext;
  interactionPath: string;
  allowedSourceIps: string[];
  handleModelPickerInteraction: MattermostModelPickerInteractionHandler;
}): () => void {
  const { monitor } = params;
  const { account, cfg, client, core, pairing, resources, runtime } = monitor;
  const { resolveChannelInfo } = resources;
  const authorizeClick = async (
    channelId: string,
    senderId: string,
    senderName: string,
    turn?: MattermostCommandTurn,
    channelInfo?: MattermostEventPlan["channelInfo"],
  ) =>
    await authorizeMattermostCommandInvocation({
      account,
      cfg,
      senderId,
      senderName,
      channelId,
      channelInfo: channelInfo === undefined ? await resolveChannelInfo(channelId) : channelInfo,
      readStoreAllowFrom: pairing.readAllowFromStore,
      allowTextCommands: core.channel.commands.shouldHandleTextCommands({
        cfg,
        surface: "mattermost",
      }),
      hasControlCommand: false,
      turn,
    });
  return registerPluginHttpRoute({
    path: params.interactionPath,
    fallbackPath: "/mattermost/interactions/default",
    auth: "plugin",
    handler: createMattermostInteractionHandler<MattermostAdmittedInteraction | null>({
      client,
      accountId: account.accountId,
      allowedSourceIps: params.allowedSourceIps,
      trustedProxies: cfg.gateway?.trustedProxies,
      allowRealIpFallback: cfg.gateway?.allowRealIpFallback === true,
      handleInteraction: async (interaction) => {
        const selection = parseMattermostQuestionContext(interaction.context);
        if (!selection) {
          return await params.handleModelPickerInteraction(
            interaction,
            interaction.admitted?.eventPlan ?? null,
          );
        }
        const decide = () =>
          authorizeClick(
            interaction.payload.channel_id,
            interaction.payload.user_id,
            interaction.userName,
          );
        const auth = await decide();
        if (!auth.ok) {
          return { ephemeral_text: `OpenClaw ignored this action for ${auth.roomLabel}.` };
        }
        try {
          const result = await questionGatewayRuntime.resolveOption({
            cfg,
            questionId: selection.questionId,
            optionIndex: selection.optionIndex,
            version: 2,
            caller: {
              channelId: "mattermost",
              accountId: account.accountId,
              senderId: interaction.payload.user_id,
            },
            clientDisplayName: `Mattermost question (${account.accountId})`,
            authorize: async () => (await decide()).ok,
          });
          if (result.status === "denied") {
            return { ephemeral_text: `OpenClaw ignored this action for ${auth.roomLabel}.` };
          }
          if (result.status !== "answered") {
            return { ephemeral_text: "This question was already answered." };
          }
        } catch (err) {
          runtime.error?.(`mattermost question interaction failed: ${String(err)}`);
          return { ephemeral_text: "Could not submit this answer." };
        }
        const response: MattermostInteractionResponse = {
          update: {
            message: interaction.post.message ?? "",
            props: {
              attachments: [
                { text: `✓ **${interaction.actionName}** selected by @${interaction.userName}` },
              ],
            },
          },
          ephemeral_text: "Answer submitted.",
        };
        return response;
      },
      authorizeButtonClick: async ({ payload, post, actionId }) => {
        const routingCfg = monitor.readConfig?.() ?? cfg;
        const channelInfo = await resolveChannelInfo(payload.channel_id);
        const eventPlan = await buildMattermostEventPlan(
          monitor,
          {
            channelId: payload.channel_id,
            senderId: payload.user_id,
            postId: post.id || payload.post_id,
            threadRootId: post.root_id,
            channelInfo,
            dropLabel: "interaction dispatch",
          },
          routingCfg,
        );
        const messageId = buildMattermostButtonInteractionMessageSid({
          postId: payload.post_id,
          actionId,
        });
        const decision = await authorizeClick(
          payload.channel_id,
          payload.user_id,
          payload.user_name ?? "",
          eventPlan?.turn(messageId),
          eventPlan?.channelInfo ?? null,
        );
        if (decision.ok) {
          return {
            ok: true,
            admitted: eventPlan && {
              eventPlan,
              messageId,
              channelIngress: decision.channelIngress,
            },
          };
        }
        return {
          ok: false,
          response: {
            ephemeral_text: `OpenClaw ignored this action for ${decision.roomLabel}.`,
          },
        };
      },
      dispatchButtonClick: async (button) => {
        if (!button.admitted) {
          return;
        }
        const { eventPlan, messageId, channelIngress } = button.admitted;
        const bodyText =
          agentControlText(button.callbackData) ??
          `[Button click: user @${button.userName} selected "${button.actionName}"]`;
        const ctxPayload = eventPlan.buildContext({
          channelIngress,
          messageId,
          sender: { name: button.userName },
          message: { rawBody: bodyText, commandBody: "" },
          commandAuthorized: channelIngress.commandAccess.authorized,
        });
        await dispatchMattermostInteractionReply(monitor, eventPlan, {
          ctxPayload,
          interactionMessageSid: messageId,
          sourcePostId: button.post.id || button.postId,
          kind: "button-click",
        });
      },
      log: (message) => runtime.log?.(message),
    }),
    pluginId: "mattermost",
    source: "mattermost-interactions",
    accountId: account.accountId,
    log: (message: string) => runtime.log?.(message),
    throwOnFailure: true,
  });
}
