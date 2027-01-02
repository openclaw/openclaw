import { randomUUID } from "node:crypto";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { listReadOnlyCoreToolIds } from "../../agents/core-tool-facts.js";
import { isAgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import {
  runSessionSideFork,
  SideQuestionUnavailableError,
} from "../../agents/session-side-fork.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import {
  isTrustedMessageActionTurnIngress,
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { recordAcceptedSessionParticipantInput } from "../../sessions/session-participant-input-recording.js";
import { isNativeCommandTurn, resolveCommandTurnContext } from "../command-turn-context.js";
import { buildInboundMediaNoteProjection } from "../media-note.js";
import type { MsgContext } from "../templating.js";
import { extractBtwQuestion } from "./btw-command.js";
import { commandReply, defineAuthorizedTextCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { resolveCurrentTurnImages } from "./current-turn-images.js";
import { applyMediaUnderstandingIfNeeded } from "./get-reply-preprocessing.js";
import { withExtractedFileImages } from "./get-reply.types.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import { inboundRequesterRestrictsTools } from "./reply-tool-authority-inbound.js";

const BTW_USAGE = "Type your side question after /btw.";

const log = createSubsystemLogger("auto-reply/commands-btw");

function buildSideQuestion(ctx: MsgContext, question: string): string {
  const media = buildInboundMediaNoteProjection(ctx).text;
  const body = media ? `${media}\n\n${question}` : question;
  if (
    !ctx.ReplyToBody &&
    !ctx.ReplyToQuoteText &&
    !ctx.ReplyChain?.length &&
    !ctx.ReplyToStructuredContext?.length
  ) {
    return body;
  }
  const reply = buildInboundUserContext({
    Provider: ctx.Provider,
    Surface: ctx.Surface,
    OriginatingChannel: ctx.OriginatingChannel,
    ReplyToId: ctx.ReplyToId,
    ReplyToSender: ctx.ReplyToSender,
    ReplyToBody: ctx.ReplyToBody,
    ReplyToQuoteText: ctx.ReplyToQuoteText,
    ReplyToIsQuote: ctx.ReplyToIsQuote,
    ReplyToStructuredContext: ctx.ReplyToStructuredContext,
    ReplyChain: ctx.ReplyChain,
  });
  return [reply.text, body].filter(Boolean).join("\n\n");
}

export const handleBtwCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/btw", match: (body) => extractBtwQuestion(body) },
  async (params, question) => {
    if (!question) {
      return commandReply(BTW_USAGE);
    }

    const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;

    if (!targetSessionEntry?.sessionId) {
      return commandReply("There’s no active session for this side question.");
    }

    const sessionAgentId = params.agentId;
    const agentDir = params.agentDir ?? resolveAgentDir(params.cfg, sessionAgentId);

    const rejectQuestion = (text: string) =>
      commandReply({ text, btw: { question }, isError: true });
    const model = params.model;
    if (!model) {
      return rejectQuestion(NO_MODEL_CONFIGURED_MESSAGE);
    }

    if (
      inboundRequesterRestrictsTools({
        ctx: params.ctx,
        config: params.cfg,
        sessionKey: params.sessionKey,
        userTurnTranscriptRecorder: params.opts?.userTurnTranscriptRecorder,
      })
    ) {
      return rejectQuestion(
        "Side questions can’t follow this chat’s tool restrictions. Ask your question in the chat without /btw.",
      );
    }

    try {
      const nativeMedia = isNativeCommandTurn(resolveCommandTurnContext(params.ctx))
        ? await applyMediaUnderstandingIfNeeded({
            ctx: params.ctx,
            cfg: params.cfg,
            agentId: sessionAgentId,
            agentDir,
            workspaceDir: params.workspaceDir,
            processingMode: "files-only",
            selfServeLocalPaths: false,
          })
        : undefined;
      const renderMediaBody = params.renderMediaBody ?? nativeMedia?.renderMediaBody;
      const opts = withExtractedFileImages(params.opts, nativeMedia?.extractedFileImages);
      const { images } = await resolveCurrentTurnImages({
        ctx: params.ctx,
        cfg: params.cfg,
        images: opts?.images,
        imageOrder: opts?.imageOrder,
        extractedFileImages: opts?.extractedFileImages,
      });
      await params.typing?.startTypingLoop();
      const messageTo =
        params.ctx.OriginatingTo?.trim() || params.command.to || params.command.channelId;
      const nativeChannelId =
        params.ctx.NativeChannelId?.trim() || params.ctx.ChatId?.trim() || undefined;
      const currentChannelId = nativeChannelId ?? messageTo;
      const chatType = normalizeChatType(params.ctx.ChatType);
      const groupId = resolveGroupSessionKey(params.ctx)?.id ?? targetSessionEntry.groupId;
      const runId = params.opts?.runId ?? `btw-${randomUUID()}`;
      const authorityRunId = `btw-${randomUUID()}`;
      const currentChannelProvider = normalizeAnyChannelId(params.ctx.Provider);
      const capabilitySessionKey = params.ctx.RuntimePolicySessionKey ?? params.sessionKey;
      const messageActionTurnCapability =
        isTrustedMessageActionTurnIngress(params.ctx.Provider) &&
        sessionAgentId &&
        capabilitySessionKey &&
        currentChannelProvider &&
        currentChannelId
          ? mintMessageActionTurnCapability({
              agentId: sessionAgentId,
              runId: authorityRunId,
              sessionKey: capabilitySessionKey,
              sessionId: targetSessionEntry.sessionId,
              requesterAccountId: params.ctx.AccountId,
              requesterSenderId: params.ctx.SenderId ?? params.command.senderId,
              requesterSenderName: params.ctx.SenderName,
              requesterSenderUsername: params.ctx.SenderUsername,
              requesterSenderE164: params.ctx.SenderE164,
              toolContext: {
                currentChannelId,
                currentChatType: chatType,
                currentMessagingTarget: messageTo,
                currentChannelProvider,
                currentMessageId: params.ctx.MessageSidFull ?? params.ctx.MessageSid,
              },
            })
          : undefined;
      if (params.storePath) {
        recordAcceptedSessionParticipantInput(params.ctx, {
          agentId: sessionAgentId,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
        });
      }
      let reply: Awaited<ReturnType<typeof runSessionSideFork>>;
      const senderId = params.ctx.SenderId ?? params.command.senderId;
      const groupChannel =
        params.ctx.GroupChannel ?? params.ctx.GroupSubject ?? targetSessionEntry.groupChannel;
      const groupSpace = params.ctx.GroupSpace ?? targetSessionEntry.space;
      try {
        reply = await runSessionSideFork({
          owner: "btw",
          concurrentOwner: true,
          prompt: {
            sideQuestion: buildSideQuestion(params.ctx, renderMediaBody?.(question) ?? question),
          },
          tools: [],
          optionalTools: listReadOnlyCoreToolIds(),
          requester: {
            ...(params.command.channel
              ? { messageChannel: params.command.channel, messageProvider: params.command.channel }
              : {}),
            ...(params.ctx.AccountId ? { agentAccountId: params.ctx.AccountId } : {}),
            ...(groupId ? { groupId } : {}),
            ...(groupChannel ? { groupChannel } : {}),
            ...(groupSpace ? { groupSpace } : {}),
            ...(senderId ? { senderId } : {}),
            ...(params.ctx.SenderName ? { senderName: params.ctx.SenderName } : {}),
            ...(params.ctx.SenderUsername ? { senderUsername: params.ctx.SenderUsername } : {}),
            ...(params.ctx.SenderE164 ? { senderE164: params.ctx.SenderE164 } : {}),
            senderIsOwner: params.command.senderIsOwner,
          },
          cfg: params.cfg,
          agentId: sessionAgentId,
          agentDir,
          provider: params.provider,
          model,
          question,
          images,
          sessionEntry: targetSessionEntry,
          sessionStore: params.sessionStore,
          sessionKey: params.sessionKey,
          allowGatewaySubagentBinding: true,
          sandboxSessionKey: params.runtimePolicySessionKey,
          storePath: params.storePath,
          resolvedThinkLevel: "off",
          resolvedReasoningLevel: "off",
          blockReplyChunking: params.blockReplyChunking,
          resolvedBlockStreamingBreak: params.resolvedBlockStreamingBreak,
          opts: { ...params.opts, runId },
          isNewSession: false,
          ...(params.command.channel ? { messageChannel: params.command.channel } : {}),
          ...(params.command.channel ? { messageProvider: params.command.channel } : {}),
          ...(chatType ? { chatType } : {}),
          ...(params.ctx.AccountId ? { agentAccountId: params.ctx.AccountId } : {}),
          ...(messageTo ? { messageTo } : {}),
          ...(params.ctx.MessageThreadId !== undefined
            ? { messageThreadId: params.ctx.MessageThreadId }
            : params.ctx.TransportThreadId !== undefined
              ? { messageThreadId: params.ctx.TransportThreadId }
              : {}),
          ...(nativeChannelId ? { chatId: nativeChannelId } : {}),
          ...(messageActionTurnCapability ? { messageActionTurnCapability } : {}),
          ...(groupId ? { groupId } : {}),
          ...(groupChannel ? { groupChannel } : {}),
          ...(groupSpace ? { groupSpace } : {}),
          ...(params.ctx.MemberRoleIds ? { memberRoleIds: params.ctx.MemberRoleIds } : {}),
          spawnedBy:
            targetSessionEntry.parentSessionKey ??
            resolveSessionLimitSource(targetSessionEntry).sessionKey,
          ...(senderId ? { senderId } : {}),
          ...(params.ctx.SenderName ? { senderName: params.ctx.SenderName } : {}),
          ...(params.ctx.SenderUsername ? { senderUsername: params.ctx.SenderUsername } : {}),
          ...(params.ctx.SenderE164 ? { senderE164: params.ctx.SenderE164 } : {}),
          senderIsOwner: params.command.senderIsOwner,
          ...(currentChannelId ? { currentChannelId } : {}),
          authorityRunId,
        });
      } finally {
        revokeMessageActionTurnCapability(messageActionTurnCapability);
      }
      return commandReply(
        reply.deliveredAsBlocks
          ? reply.undeliveredText
            ? { text: reply.undeliveredText, btw: { question } }
            : undefined
          : { text: reply.text, btw: { question } },
      );
    } catch (error) {
      log.warn(`Side question failed: ${formatErrorMessage(error)}`);
      return rejectQuestion(
        error instanceof SideQuestionUnavailableError
          ? error.message
          : isAgentHarnessPreflightError(error) && error.userMessage
            ? error.userMessage
            : "⚠️ Couldn't answer that side question. Try again, or ask it in the chat without /btw.",
      );
    }
  },
);
