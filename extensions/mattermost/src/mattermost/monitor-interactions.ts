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
  const { account, cfg, client, core, pairing, resources, runtime } = monitor;
  const { resolveChannelInfo } = resources;
  const authorizeClick = async (
    channelId: string,
    senderId: string,
    senderName: string,
    turn?: MattermostCommandTurn,
  ) =>
    await authorizeMattermostCommandInvocation({
      account,
      cfg,
      senderId,
      senderName,
      channelId,
      channelInfo: await resolveChannelInfo(channelId),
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
    handler: createMattermostInteractionHandler({
      client,
      accountId: account.accountId,
      allowedSourceIps: params.allowedSourceIps,
      trustedProxies: cfg.gateway?.trustedProxies,
      allowRealIpFallback: cfg.gateway?.allowRealIpFallback === true,
      /**
       * Answer an ask_user question from the button its own prompt offered.
       *
       * The Gateway owns the answer, so this consumes the click instead of letting it
       * fall through to the synthetic `[Button click: ...]` message the generic path
       * sends; that message would reach the agent as prose while the question stayed
       * open.
       */
      handleInteraction: async (interaction) => {
        const selection = parseMattermostQuestionContext(interaction.context);
        if (!selection) {
          return await params.handleModelPickerInteraction(interaction);
        }
        // Resolving the question is a privileged Gateway write, so it takes its own
        // current-policy decision at the point of effect, the same way the
        // model-picker handler does, instead of leaning on the transport's earlier
        // check.
        const decide = () =>
          authorizeClick(
            interaction.payload.channel_id,
            interaction.payload.user_id,
            interaction.userName,
          );
        const auth = await decide();
        if (!auth.ok) {
          // No Gateway I/O for a click current policy refuses; the prompt stays usable.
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
            // The resolver awaits a read before it writes; access is re-checked
            // inside that window so a revoked click cannot still answer.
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
          // The buttons survive an unaccepted click so it can be retried.
          return { ephemeral_text: "Could not submit this answer." };
        }
        // Only an accepted answer retires the prompt.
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
      // A click's turn starts under the decision that admitted it; dispatch runs after the
      // post update and the HTTP reply, so it never re-checks.
      authorizeButtonClick: async ({ payload, post, actionId }) => {
        const eventPlan = await buildMattermostEventPlan(monitor, {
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
        // An ignored click leaves the post alone. Echoing it back as an update
        // makes Mattermost re-issue the attachment's action ids, and every
        // button already rendered on that post then fails with an invalid id -
        // so one refused click would retire a question prompt for everyone.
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
