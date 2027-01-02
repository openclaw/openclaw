import type { Block, KnownBlock } from "@slack/web-api";
import {
  resolveApprovalOverGateway,
  type ApprovalResolveResult,
} from "openclaw/plugin-sdk/approval-gateway-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import { parseExecApprovalCommandText } from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatApprovalDecisionLabel } from "openclaw/plugin-sdk/approval-runtime";
import { resolveCommandAuthorizationAsync } from "openclaw/plugin-sdk/command-auth-native";
import {
  buildPluginBindingResolvedText,
  parsePluginBindingApprovalCustomId,
  resolvePluginConversationBindingApproval,
} from "openclaw/plugin-sdk/conversation-runtime";
import { isApprovalNotFoundError } from "openclaw/plugin-sdk/error-runtime";
import { agentControlText } from "openclaw/plugin-sdk/interactive-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  decodeSlackApprovalAction,
  slackLoginControls,
  slackLoginKey,
  SLACK_APPROVAL_HEADER_BLOCK_ID,
  type SlackApprovalAction,
} from "../../approval-actions.js";
import {
  hasSlackApprovalControl,
  runSlackApprovalMessageUpdate,
} from "../../approval-message-updates.js";
import { isSlackExecApprovalAuthorizedSender } from "../../exec-approvals.js";
import {
  dispatchSlackPluginInteractiveHandler,
  hasSlackPluginInteractiveHandler,
  type SlackInteractiveHandlerContext,
} from "../../interactive-dispatch.js";
import { decodeSlackQuestionAction, resolveSlackQuestionAction } from "../../question-actions.js";
import { isSlackApprovalActionId, isSlackQuestionActionId } from "../../reply-action-ids.js";
import { truncateSlackText } from "../../truncate.js";
import {
  authorizeSlackSystemEventSender,
  resolveSlackCommandIngress,
  resolveSlackEffectiveAllowFrom,
} from "../auth.js";
import { resolveSlackChannelConfig } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";
import { resolveSlackInteractionEventScope } from "../event-scope.js";
import { resolveSlackSenderAuthentication } from "../ingress.js";
import type { SlackMessageHandler } from "../message-handler.js";
import { escapeSlackMrkdwn } from "../mrkdwn.js";
import {
  enqueueSlackInteractionEvent,
  resolveSlackInteractionDestination,
  type SlackInteractionCapture,
} from "./interaction-event.js";
import { deliverSlackAgentButtonTap } from "./interactions.agent-button.js";
import { resolveSlackPluginApprovalSender } from "./interactions.approval-sender.js";
import {
  buildSlackPluginInteractionData,
  buildSlackPluginInteractionId,
  isSlackReplyActionId,
  isSlackReplyLinkAction,
  parseSlackBlockAction,
  resolveSlackActionValue,
  type SlackBlockActionContext,
  type SlackBlockActionHandlerArgs,
  type SlackBlockActionRespond,
} from "./interactions.block-actions.context.js";
import { formatInteractionSelectionLabel } from "./modal-input-summary.js";

type InteractionMessageBlock = {
  type?: string;
  block_id?: string;
  elements?: Array<{ action_id?: string }>;
};

async function respondEphemeral(
  respond: SlackBlockActionRespond | undefined,
  text: string,
): Promise<void> {
  if (!respond) {
    return;
  }
  try {
    await respond({
      text,
      response_type: "ephemeral",
      replace_original: false,
    });
  } catch {}
}

async function updateSlackInteractionMessage(
  params: SlackBlockActionContext,
  message: { text: string; blocks?: (Block | KnownBlock)[] },
): Promise<void> {
  const { channelId, messageTs } = params.parsed;
  if (!channelId || !messageTs) {
    return;
  }
  await (params.eventScope?.client ?? params.ctx.app.client).chat.update({
    channel: channelId,
    ts: messageTs,
    text: message.text,
    ...(message.blocks ? { blocks: message.blocks } : {}),
  });
}

function resolveSlackApprovalTerminalLabel(approval: ApprovalResolveResult["approval"]): string {
  if (approval.status === "allowed" || approval.status === "denied") {
    return formatApprovalDecisionLabel(approval.decision);
  }
  return approval.status === "expired" ? "Expired" : "Cancelled";
}

function removeSlackApprovalControls(blocks: unknown[]): (Block | KnownBlock)[] {
  return blocks.flatMap((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      return [block as Block | KnownBlock];
    }
    const typedBlock = block as InteractionMessageBlock;
    if (typedBlock.type !== "actions" || !Array.isArray(typedBlock.elements)) {
      return [block as Block | KnownBlock];
    }
    const elements = typedBlock.elements.filter(
      (element) =>
        typeof element.action_id !== "string" || !isSlackApprovalActionId(element.action_id),
    );
    return elements.length > 0 ? [{ ...block, elements } as Block | KnownBlock] : [];
  });
}

type SlackBlockActionAuthorization = Awaited<ReturnType<typeof authorizeSlackSystemEventSender>>;

function isConversationUnverified(auth: SlackBlockActionAuthorization): boolean {
  return !auth.allowed && auth.reason === "channel-metadata-unavailable";
}

function refusalText(auth: SlackBlockActionAuthorization): string {
  return isConversationUnverified(auth)
    ? "Couldn't verify this conversation right now. Try again."
    : "You are not authorized to use this control.";
}

async function authorizeSlackBlockAction(
  params: SlackBlockActionContext,
  senderAuthentication?: "verified" | "asserted",
): Promise<SlackBlockActionAuthorization> {
  const authorize = () =>
    authorizeSlackSystemEventSender({
      ctx: params.ctx,
      senderAuthentication,
      eventScope: params.eventScope,
      senderId: params.parsed.userId,
      channelId: params.parsed.channelId,
      channelType: params.parsed.channelId ? undefined : "im",
      expectedSenderId: params.parsed.userId,
      interactiveEvent: true,
    });
  let auth = await authorize();
  if (isConversationUnverified(auth)) {
    auth = await authorize();
  }
  if (!auth.allowed) {
    params.ctx.runtime.log?.(
      `slack:interaction drop action=${params.parsed.actionId} user=${params.parsed.userId} channel=${params.parsed.channelId ?? "unknown"} reason=${auth.reason ?? "unauthorized"}`,
    );
  }
  return auth;
}

async function handleSlackPluginBindingApproval(
  params: SlackBlockActionContext & { pluginInteractionData: string },
): Promise<boolean> {
  const pluginBindingApproval = parsePluginBindingApprovalCustomId(params.pluginInteractionData);
  if (!pluginBindingApproval) {
    return false;
  }
  const resolved = await resolvePluginConversationBindingApproval({
    approvalId: pluginBindingApproval.approvalId,
    decision: pluginBindingApproval.decision,
    senderId: params.parsed.userId,
  });
  try {
    await updateSlackInteractionMessage(params, {
      text: params.parsed.typedBody.message?.text ?? "",
      blocks: [],
    });
  } catch {}
  await respondEphemeral(params.respond, buildPluginBindingResolvedText(resolved));
  return true;
}

async function handleSlackApprovalInteraction(
  params: SlackBlockActionContext & { approval: SlackApprovalAction },
): Promise<boolean> {
  const pluginSender = resolveSlackPluginApprovalSender({
    ctx: params.ctx,
    eventScope: params.eventScope,
    userId: params.parsed.userId,
  });
  const execApprovalAuthorizedSender = isSlackExecApprovalAuthorizedSender({
    cfg: params.ctx.cfg,
    accountId: params.ctx.accountId,
    senderId: params.parsed.userId,
  });
  const authorized =
    params.approval.approvalKind === "plugin"
      ? pluginSender.authorized
      : execApprovalAuthorizedSender;
  if (!authorized) {
    params.ctx.runtime.log?.(
      `slack:interaction drop ${params.approval.approvalKind} approval user=${params.parsed.userId} (not authorized)`,
    );
    await respondEphemeral(params.respond, "You are not authorized to approve this request.");
    return true;
  }

  try {
    const resolve = (approvalId: string, loginGrant?: "startup" | "terminal") =>
      resolveApprovalOverGateway({
        cfg: params.ctx.cfg,
        approvalId,
        ...(loginGrant ? { loginGrant } : {}),
        approvalKind: params.approval.approvalKind,
        decision: params.approval.decision,
        channel: "slack",
        accountId: params.ctx.accountId,
        senderId:
          params.approval.approvalKind === "plugin" ? pluginSender.senderId : params.parsed.userId,
      });
    let result: ApprovalResolveResult;
    if (params.approval.loginControl) {
      const token = slackLoginKey(
        params.approval.approvalId,
        params.ctx.accountId,
        params.parsed.channelId,
        params.parsed.messageTs,
        params.approval.decision,
      );
      const settled = await slackLoginControls.settle(token, (entry) =>
        resolve(entry.approvalId, entry.loginGrant),
      );
      if (settled.kind !== "settled") {
        if (settled.kind !== "in-flight") {
          await respondEphemeral(params.respond, "Review the full request in OpenClaw to approve.");
        }
        return true;
      }
      result = settled.result;
    } else {
      result = await resolve(params.approval.approvalId);
    }
    const terminalLabel = resolveSlackApprovalTerminalLabel(result.approval);
    const prefix = result.applied ? "Resolved" : "Already resolved";
    const { channelId, messageTs } = params.parsed;
    let terminalized = false;
    if (channelId && messageTs) {
      try {
        terminalized = await runSlackApprovalMessageUpdate(
          { accountId: params.ctx.accountId, channelId, messageTs },
          async () => {
            const { readSlackMessages } = await import("../../actions.js");
            const { messages } = await readSlackMessages(channelId, {
              client: params.eventScope?.client ?? params.ctx.app.client,
              messageId: messageTs,
              threadId: params.parsed.threadTs,
            });
            const current = messages[0];
            if (!hasSlackApprovalControl(current?.blocks, params.approval)) {
              return false;
            }
            const blocks = removeSlackApprovalControls(current?.blocks ?? []).filter((block) => {
              const blockId = (block as { block_id?: unknown }).block_id;
              return !(
                (block as { type?: unknown }).type === "section" &&
                blockId === SLACK_APPROVAL_HEADER_BLOCK_ID
              );
            });
            await updateSlackInteractionMessage(params, {
              text: truncateSlackText(`${prefix}: ${terminalLabel}`, 4000),
              blocks: [
                {
                  type: "section",
                  text: { type: "mrkdwn", text: `*${prefix}: ${terminalLabel}*` },
                },
                ...blocks,
              ],
            });
            return true;
          },
        );
      } catch {}
    }
    if (!terminalized || !result.applied) {
      await respondEphemeral(
        params.respond,
        result.applied
          ? `Approval resolved: ${terminalLabel}.`
          : `This approval was already resolved: ${terminalLabel}.`,
      );
    }
  } catch (error) {
    params.ctx.runtime.log?.(
      `slack:interaction approval resolve failed id=${params.approval.approvalId}: ${String(error)}`,
    );
    if (isApprovalNotFoundError(error)) {
      await respondEphemeral(
        params.respond,
        "OpenClaw couldn't apply this decision. Open the Control UI to see pending approvals.",
      );
      return true;
    }
    await respondEphemeral(
      params.respond,
      "Could not reach the Gateway to resolve this approval. Try again.",
    );
    throw error;
  }
  return true;
}

async function handleSlackLegacyApprovalInteraction(
  params: SlackBlockActionContext & { pluginInteractionData: string },
): Promise<boolean> {
  const parsedApproval = parseExecApprovalCommandText(params.pluginInteractionData);
  if (!parsedApproval) {
    return false;
  }
  const pluginSender = resolveSlackPluginApprovalSender({
    ctx: params.ctx,
    eventScope: params.eventScope,
    userId: params.parsed.userId,
  });
  const execAuthorized = isSlackExecApprovalAuthorizedSender({
    cfg: params.ctx.cfg,
    accountId: params.ctx.accountId,
    senderId: params.parsed.userId,
  });
  const resolveMethods: ChannelApprovalKind[] = [];
  if (execAuthorized) {
    resolveMethods.push("exec");
  }
  if (pluginSender.authorized) {
    resolveMethods.push("plugin");
  }
  if (resolveMethods.length === 0) {
    params.ctx.runtime.log?.(
      `slack:interaction drop legacy approval user=${params.parsed.userId} (not authorized)`,
    );
    await respondEphemeral(params.respond, "You are not authorized to approve this request.");
    return true;
  }

  for (const [index, resolveMethod] of resolveMethods.entries()) {
    try {
      await resolveApprovalOverGateway({
        cfg: params.ctx.cfg,
        approvalId: parsedApproval.approvalId,
        decision: parsedApproval.decision,
        channel: "slack",
        accountId: params.ctx.accountId,
        senderId: resolveMethod === "plugin" ? pluginSender.senderId : params.parsed.userId,
        resolveMethod,
      });
      try {
        await updateSlackInteractionMessage(params, {
          text: params.parsed.typedBody.message?.text ?? "",
          blocks: [],
        });
      } catch {}
      return true;
    } catch (error) {
      if (index + 1 < resolveMethods.length && isApprovalNotFoundError(error)) {
        continue;
      }
      params.ctx.runtime.log?.(
        `slack:interaction legacy approval resolve failed id=${parsedApproval.approvalId}: ${String(error)}`,
      );
      throw error;
    }
  }
  return true;
}

async function resolveSlackBlockActionCommandAuthorized(
  params: SlackBlockActionContext & {
    auth: SlackBlockActionAuthorization;
  },
): Promise<boolean> {
  const commandsAllowFrom = params.ctx.cfg.commands?.allowFrom;
  const commandsAllowFromConfigured =
    commandsAllowFrom != null &&
    typeof commandsAllowFrom === "object" &&
    (Array.isArray(commandsAllowFrom.slack) || Array.isArray(commandsAllowFrom["*"]));
  if (commandsAllowFromConfigured) {
    return (
      await resolveCommandAuthorizationAsync({
        ctx: {
          Provider: "slack",
          Surface: "slack",
          OriginatingChannel: "slack",
          AccountId: params.ctx.accountId,
          ChatType: params.auth.channelType === "im" ? "direct" : "group",
          From: params.parsed.channelId ? `slack:${params.parsed.channelId}` : "slack",
          SenderId: params.parsed.userId,
        },
        cfg: params.ctx.cfg,
        commandAuthorized: false,
      })
    ).isAuthorizedSender;
  }

  const isDirectMessage = params.auth.channelType === "im";
  const isRoom = params.auth.channelType === "channel" || params.auth.channelType === "group";
  const allowFromLower = await resolveSlackEffectiveAllowFrom(params.ctx, {
    includePairingStore: isDirectMessage,
    eventScope: params.eventScope,
  });

  let channelUsers: Array<string | number> = [];
  if (isRoom && params.parsed.channelId) {
    const channelConfig = resolveSlackChannelConfig({
      teamId: params.eventScope?.teamId ?? params.ctx.teamId,
      allowUnscoped: params.ctx.installationIdentity?.kind !== "enterprise",
      channelId: params.parsed.channelId,
      channelName: params.auth.channelName,
      channels: params.ctx.channelsConfig,
      channelKeys: params.ctx.channelsConfigKeys,
      defaultRequireMention: params.ctx.defaultRequireMention,
      allowNameMatching: params.ctx.allowNameMatching,
    });
    channelUsers = channelConfig?.users ?? [];
  }

  const commandIngress = await resolveSlackCommandIngress({
    ctx: params.ctx,
    teamId: params.eventScope?.teamId ?? params.ctx.teamId,
    senderId: params.parsed.userId,
    senderName: params.auth.senderName,
    channelType: params.auth.channelType ?? "channel",
    channelId: params.parsed.channelId ?? "slack-interaction",
    ownerAllowFromLower: allowFromLower,
    channelUsers,
    allowTextCommands: false,
    hasControlCommand: true,
    eventKind: "button",
    modeWhenAccessGroupsOff: "configured",
  });
  return commandIngress.commandAccess.authorized;
}

async function updateSlackLegacyBlockAction(params: SlackBlockActionContext): Promise<void> {
  const originalBlocks = params.parsed.typedBody.message?.blocks;
  if (
    !Array.isArray(originalBlocks) ||
    !params.parsed.channelId ||
    !params.parsed.messageTs ||
    !params.parsed.blockId
  ) {
    return;
  }
  try {
    const selectedLabel = formatInteractionSelectionLabel({
      actionId: params.parsed.actionId,
      summary: params.parsed.actionSummary,
      buttonText: params.parsed.typedActionWithText.text?.text,
    });
    const userId = normalizeOptionalString(params.parsed.userId);
    const actor = userId ? ` by <@${userId}>` : "";
    await updateSlackInteractionMessage(params, {
      text: params.parsed.typedBody.message?.text ?? "",
      blocks: originalBlocks.map((block) => {
        const typedBlock = block as InteractionMessageBlock;
        if (typedBlock.type === "actions" && typedBlock.block_id === params.parsed.blockId) {
          return {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `:white_check_mark: *${escapeSlackMrkdwn(selectedLabel)}* selected${actor}`,
              },
            ],
          };
        }
        return block;
      }) as (Block | KnownBlock)[],
    });
  } catch {
    await respondEphemeral(params.respond, `Button "${params.parsed.actionId}" clicked!`);
  }
}

export function registerSlackBlockActionHandler(params: {
  ctx: SlackMonitorContext;
  captureRoute: SlackInteractionCapture;
  handleSlackMessage: SlackMessageHandler;
  trackEvent?: () => void;
}): void {
  params.ctx.app.action(/.+/, async (args: SlackBlockActionHandlerArgs) => {
    const { ack, body, action, respond } = args;
    await ack();
    const runtimeContext = await params.ctx.readRuntimeContext();
    const eventScope = resolveSlackInteractionEventScope(runtimeContext, args, "action");
    if (eventScope === null) {
      return;
    }
    const parsed = parseSlackBlockAction({ body, action, log: runtimeContext.runtime.log });
    if (!parsed) {
      return;
    }
    if (isSlackReplyLinkAction(parsed)) {
      return;
    }
    params.trackEvent?.();
    const actionContext: SlackBlockActionContext = {
      ctx: runtimeContext,
      eventScope,
      parsed,
      respond,
    };
    if (isSlackApprovalActionId(parsed.actionId)) {
      const approval = decodeSlackApprovalAction(resolveSlackActionValue(parsed.actionSummary));
      if (!approval) {
        runtimeContext.runtime.log?.(
          `slack:interaction drop malformed approval action user=${parsed.userId} channel=${parsed.channelId ?? "unknown"}`,
        );
        await respondEphemeral(respond, "This approval action is invalid or expired.");
        return;
      }
      await handleSlackApprovalInteraction({ ...actionContext, approval });
      return;
    }
    if (isSlackQuestionActionId(parsed.actionId)) {
      const question = decodeSlackQuestionAction(parsed.actionSummary.value);
      if (!question) {
        await respondEphemeral(respond, "This question action is invalid or expired.");
        return;
      }
      const auth = await authorizeSlackBlockAction(actionContext);
      if (!auth.allowed) {
        await respondEphemeral(respond, refusalText(auth));
        return;
      }
      await resolveSlackQuestionAction({
        action: question,
        cfg: runtimeContext.cfg,
        accountId: runtimeContext.accountId,
        userId: parsed.userId,
        respond: async (text) => await respondEphemeral(respond, text),
      });
      return;
    }
    const pluginInteractionData = buildSlackPluginInteractionData({
      actionId: parsed.actionId,
      summary: parsed.actionSummary,
    });
    if (pluginInteractionData && isSlackReplyActionId(parsed.actionId)) {
      const handledExecApproval = await handleSlackLegacyApprovalInteraction({
        ...actionContext,
        pluginInteractionData,
      });
      if (handledExecApproval) {
        return;
      }
    }
    const agentText = agentControlText(pluginInteractionData);
    const senderAuthentication = resolveSlackSenderAuthentication(args.context);
    const runAgentTap = async (auth: SlackBlockActionAuthorization, text: string) => {
      const refusedSilently = await deliverSlackAgentButtonTap({
        action: actionContext,
        auth,
        text,
        senderAuthentication,
        handleSlackMessage: params.handleSlackMessage,
        onAdmitted: async () => {
          if (runtimeContext.isRuntimePolicyCurrent()) {
            await updateSlackLegacyBlockAction(actionContext);
          }
        },
      });
      if (refusedSilently === undefined) {
        await respondEphemeral(respond, "This button didn't reach the agent. Try again.");
      } else if (refusedSilently) {
        await respondEphemeral(respond, refusalText(auth));
      }
    };
    const auth = await authorizeSlackBlockAction(
      actionContext,
      agentText === undefined ? senderAuthentication : undefined,
    );
    if (!auth.allowed) {
      const awaitsPlugin =
        isConversationUnverified(auth) &&
        !isSlackReplyActionId(parsed.actionId) &&
        (await hasSlackPluginInteractiveHandler(pluginInteractionData ?? ""));
      if (agentText !== undefined && !awaitsPlugin) {
        await runAgentTap(auth, agentText);
        return;
      }
      await respondEphemeral(respond, refusalText(auth));
      return;
    }
    const hasPrivateResponse =
      parsed.actionSummary.actionType === "button" &&
      Boolean(normalizeOptionalString(parsed.typedBody.response_url)) &&
      respond !== undefined;
    const checkPrivateRefusal =
      auth.missingProfileScope && senderAuthentication === "verified" && hasPrivateResponse;
    const destination = await resolveSlackInteractionDestination(runtimeContext, auth, {
      interaction:
        agentText !== undefined ? undefined : checkPrivateRefusal ? "revalidate" : "capture",
      channelId: parsed.channelId,
      senderId: parsed.userId,
      threadTs: parsed.threadTs,
      eventScope,
    });
    let reportCaptureRefusal: (() => Promise<void>) | undefined;
    const route =
      agentText === undefined
        ? await params.captureRoute(destination, {
            ctx: runtimeContext,
            eventScope,
            senderId: parsed.userId,
            senderAuthentication,
            channelId: parsed.channelId,
            threadTs: parsed.threadTs,
            hasPrivateResponse,
            onNotStarted: () =>
              respondEphemeral(
                respond,
                "This action didn't reach the agent. Send your request as a message.",
              ),
            deferCaptureRefusal: (report) => {
              reportCaptureRefusal = report;
            },
          })
        : undefined;
    if (!runtimeContext.isRuntimePolicyCurrent()) {
      return;
    }
    if (pluginInteractionData && isSlackReplyActionId(parsed.actionId)) {
      const handledBindingApproval = await handleSlackPluginBindingApproval({
        ...actionContext,
        pluginInteractionData,
      });
      if (handledBindingApproval) {
        return;
      }
    } else if (pluginInteractionData) {
      const isAuthorizedSender = await resolveSlackBlockActionCommandAuthorized({
        ...actionContext,
        auth,
      });
      if (!runtimeContext.isRuntimePolicyCurrent()) {
        return;
      }
      const pluginInteractionId = buildSlackPluginInteractionId(parsed);
      if (
        await handleSlackPluginBindingApproval({
          ...actionContext,
          pluginInteractionData,
        })
      ) {
        return;
      }
      const reply: SlackInteractiveHandlerContext["respond"]["reply"] = async ({
        text,
        responseType,
      }) => {
        if (text) {
          await respond?.({ text, response_type: responseType ?? "ephemeral" });
        }
      };
      const pluginResult = await dispatchSlackPluginInteractiveHandler({
        data: pluginInteractionData,
        interactionId: pluginInteractionId,
        teamId: eventScope?.teamId,
        channelType: auth.channelType,
        ctx: {
          accountId: runtimeContext.accountId,
          interactionId: pluginInteractionId,
          conversationId: parsed.channelId ?? "",
          parentConversationId: undefined,
          threadId: parsed.threadTs,
          senderId: parsed.userId,
          senderUsername: undefined,
          auth: { isAuthorizedSender },
          interaction: {
            kind: parsed.actionSummary.actionType === "button" ? "button" : "select",
            actionId: parsed.actionId,
            blockId: parsed.blockId,
            messageTs: parsed.messageTs,
            threadTs: parsed.threadTs,
            value: parsed.actionSummary.value,
            selectedValues: parsed.actionSummary.selectedValues,
            selectedLabels: parsed.actionSummary.selectedLabels,
            triggerId: parsed.typedBody.trigger_id,
            responseUrl: parsed.typedBody.response_url,
          },
        },
        respond: {
          acknowledge: async () => {},
          reply,
          followUp: reply,
          editMessage: async ({ text, blocks }) => {
            await updateSlackInteractionMessage(actionContext, {
              text: text ?? parsed.typedBody.message?.text ?? "",
              blocks: Array.isArray(blocks) ? (blocks as (Block | KnownBlock)[]) : undefined,
            });
          },
        },
      });
      if (pluginResult.matched && pluginResult.handled) {
        return;
      }
    }
    if (agentText !== undefined) {
      await runAgentTap(auth, agentText);
      return;
    }
    if (!route) {
      await reportCaptureRefusal?.();
      return;
    }
    if (!runtimeContext.isRuntimePolicyCurrent()) {
      return;
    }
    const teamId = args.context.teamId;
    const eventPayload = {
      interactionType: "block_action",
      actionId: parsed.actionId,
      blockId: parsed.blockId,
      ...parsed.actionSummary,
      userId: parsed.userId,
      teamId,
      triggerId: parsed.typedBody.trigger_id,
      responseUrl: parsed.typedBody.response_url,
      channelId: parsed.channelId,
      messageTs: parsed.messageTs,
      threadTs: parsed.threadTs,
    };
    runtimeContext.runtime.log?.(
      `slack:interaction action=${parsed.actionId} type=${parsed.actionSummary.actionType ?? "unknown"} user=${parsed.userId} channel=${parsed.channelId}`,
    );
    const contextParts = [
      "slack:interaction",
      teamId,
      parsed.channelId,
      parsed.messageTs,
      parsed.actionId,
      normalizeOptionalString(parsed.typedActionWithText.action_ts) ?? parsed.typedBody.trigger_id,
    ].filter(Boolean);
    const accepted = await enqueueSlackInteractionEvent(
      eventPayload,
      route,
      contextParts.join(":"),
      runtimeContext.runtime.log,
      route.onNotStarted,
    );
    if (accepted && runtimeContext.isRuntimePolicyCurrent()) {
      await updateSlackLegacyBlockAction(actionContext);
    }
  });
}
