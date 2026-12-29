import { sendJson } from "openclaw/plugin-sdk/http-response-runtime";
import { agentControlText } from "openclaw/plugin-sdk/interactive-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { parseMattermostQuestionContext } from "../normalize.js";
import { resolveMattermostEventConfig } from "./accounts.js";
import {
  createMattermostInteractionHandler,
  type MattermostInteractionResponse,
} from "./interactions.js";
import {
  authorizeMattermostCommandInvocation,
  type MattermostCommandTurn,
} from "./monitor-auth.js";
import { buildMattermostButtonInteractionMessageSid } from "./monitor-context.js";
import { buildMattermostEventPlan } from "./monitor-event-plan.js";
import { dispatchMattermostInteractionReply } from "./monitor-interaction-dispatch.js";
import type { MattermostModelPickerInteractionHandler } from "./monitor-model-picker.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { registerPluginHttpRoute } from "./runtime-api.js";

export function registerMattermostInteractions(params: {
  monitor: MattermostMonitorContext;
  interactionPath: string;
  allowedSourceIps: string[];
  handleModelPickerInteraction: MattermostModelPickerInteractionHandler;
}): () => void {
  const { monitor } = params;
  const readConfig = monitor.readConfig ?? createRuntimeConfigReader(monitor.cfg);
  const { account, client, core, pairing, resources, runtime } = monitor;
  const { resolveChannelInfo } = resources;
  const authorizeClick = async (
    eventMonitor: MattermostMonitorContext,
    channelId: string,
    senderId: string,
    senderName: string,
    turn?: MattermostCommandTurn,
  ) =>
    await authorizeMattermostCommandInvocation({
      account,
      cfg: eventMonitor.cfg,
      senderId,
      senderName,
      channelId,
      channelInfo: await resolveChannelInfo(channelId),
      readStoreAllowFrom: pairing.readAllowFromStore,
      allowTextCommands: core.channel.commands.shouldHandleTextCommands({
        cfg: eventMonitor.cfg,
        surface: "mattermost",
      }),
      hasControlCommand: false,
      turn,
    });
  const createHandler = (cfg: MattermostMonitorContext["cfg"]) =>
    createMattermostInteractionHandler({
      client,
      accountId: account.accountId,
      allowedSourceIps: params.allowedSourceIps,
      trustedProxies: monitor.cfg.gateway?.trustedProxies,
      allowRealIpFallback: monitor.cfg.gateway?.allowRealIpFallback === true,
      handleInteraction: async (interaction) => {
        const selection = parseMattermostQuestionContext(interaction.context);
        if (!selection) {
          return await params.handleModelPickerInteraction(interaction, cfg);
        }
        const decide = () =>
          authorizeClick(
            { ...monitor, cfg },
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
        const eventMonitor = { ...monitor, cfg };
        const eventPlan = await buildMattermostEventPlan(eventMonitor, {
          channelId: payload.channel_id,
          senderId: payload.user_id,
          postId: post.id || payload.post_id,
          threadRootId: post.root_id,
          dropLabel: "interaction dispatch",
        });
        const messageId = buildMattermostButtonInteractionMessageSid({
          postId: payload.post_id,
          actionId,
        });
        const decision = await authorizeClick(
          eventMonitor,
          payload.channel_id,
          payload.user_id,
          payload.user_name ?? "",
          eventPlan?.turn(messageId),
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
    });
  return registerPluginHttpRoute({
    path: params.interactionPath,
    fallbackPath: "/mattermost/interactions/default",
    auth: "plugin",
    handler: (req, res) => {
      const cfg = resolveMattermostEventConfig(readConfig(), account, client);
      if (!cfg) {
        sendJson(res, 403, { error: "Mattermost account is unavailable." });
        return;
      }
      return createHandler(cfg)(req, res);
    },
    pluginId: "mattermost",
    source: "mattermost-interactions",
    accountId: account.accountId,
    log: (message: string) => runtime.log?.(message),
    throwOnFailure: true,
  });
}
