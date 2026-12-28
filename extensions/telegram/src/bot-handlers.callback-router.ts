import { randomUUID } from "node:crypto";
import type { Context } from "grammy";
import type { CallbackQuery } from "grammy/types";
import { resolveAgentDir, resolveDefaultModelForAgent } from "openclaw/plugin-sdk/agent-runtime";
import { parseExecApprovalCommandText } from "openclaw/plugin-sdk/approval-reply-runtime";
import {
  buildCommandsMessagePaginated,
  buildSkillsMessagePaginated,
} from "openclaw/plugin-sdk/command-status";
import { isUsageCostCommand } from "openclaw/plugin-sdk/command-surface";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { agentControlText } from "openclaw/plugin-sdk/interactive-runtime";
import { applySessionModelSelection } from "openclaw/plugin-sdk/model-session-runtime";
import {
  formatModelsAvailableHeaderAsync,
  buildPreparedModelsProviderData,
  MODEL_PICKER_CHANGED_MESSAGE,
} from "openclaw/plugin-sdk/models-provider-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { recordDeliveredCommandExchange } from "openclaw/plugin-sdk/session-transcript-runtime";
import { prepareSkillCommandsForAgents } from "openclaw/plugin-sdk/skill-commands-runtime";
import { runAuthorizedTelegramRequest } from "./account-throttler.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  hasTelegramApprovalCallbackPrefix,
  parseTelegramApprovalCallbackData,
} from "./approval-callback-data.js";
import {
  createTelegramCallbackMessageActions,
  handleTelegramQuestionCallback,
  sendTelegramQuestionFeedback,
} from "./bot-handlers.callback-actions.js";
import {
  createTelegramCallbackApprovalRuntime,
  handleTelegramInteractiveCallback,
  isPermanentTelegramCallbackEditError,
  type TelegramCallbackMessageRuntime,
  TelegramRetryableCallbackError,
} from "./bot-handlers.callback-router-controls.js";
import type {
  TelegramEventAuthorizationMode,
  TelegramHandlerAuthorization,
} from "./bot-handlers.inbound-authorization.js";
import {
  buildSyntheticContext,
  buildSyntheticTextMessage,
  resolveTelegramCallbackMessageStamp,
} from "./bot-handlers.message-context.js";
import type {
  RegisterTelegramHandlerParams,
  TelegramInboundPipeline,
} from "./bot-handlers.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import {
  getCachedTelegramForumFlag,
  resolveTelegramForumFlag,
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramMessageThreadSpec,
  withResolvedTelegramForumFlag,
} from "./bot/helpers.js";
import type { TelegramGetChat } from "./bot/types.js";
import {
  getTelegramCallbackQueryAnswerPromise,
  startTelegramCallbackQueryAnswer,
} from "./callback-query-answer-state.js";
import { buildCommandsPaginationKeyboard, buildSkillsKeyboard } from "./command-ui.js";
import { escapeTelegramHtml } from "./format-html.js";
import { markdownToTelegramHtml } from "./format.js";
import { resolveTelegramGroupPromptSettings } from "./group-config-helpers.js";
import {
  isTelegramInlineButtonsAvailableInChat,
  resolveTelegramInlineButtonsScope,
} from "./inline-buttons.js";
import {
  buildModelsKeyboard,
  buildProviderKeyboard,
  calculateTotalPages,
  parseModelCallbackData,
  resolveModelListCallback,
  resolveModelSelection,
  type ProviderInfo,
} from "./model-buttons.js";
import {
  hasTelegramOpaqueCallbackPrefix,
  parseTelegramAgentCallbackData,
  liveTelegramStopButtons,
  parseTelegramNativeCommandCallbackData,
  parseTelegramOpaqueCallbackData,
  TELEGRAM_STOP_CALLBACK_DATA,
} from "./native-command-callback-data.js";
import { isTelegramMessageNotModifiedError } from "./network-errors.js";
import {
  hasTelegramQuestionCallbackPrefix,
  parseTelegramQuestionCallbackData,
} from "./question-callback-data.js";
import { buildInlineKeyboard } from "./send.js";
import {
  isTelegramSessionRestartRequiredError,
  TelegramCallbackRestartRequiredError,
} from "./telegram-ingress-non-retryable.js";
import { buildTelegramConversationId } from "./topic-conversation.js";

const RESTART_REQUIRED_TEXT =
  "OpenClaw can't process this tap until its Gateway restarts. Restart the Gateway, then tap the button again. If this was an approval and it has expired, ask for a new one.";

export function createTelegramCallbackRouter({
  params: { accountId, bot, runtime, shouldSkipUpdate, nativeCommandCallbackDispatcher },
  message: messageRuntime,
  authorization: authorizationRuntime,
  cancelPending,
}: {
  params: RegisterTelegramHandlerParams;
  message: TelegramCallbackMessageRuntime;
  authorization: TelegramHandlerAuthorization;
  cancelPending: TelegramInboundPipeline["cancelPending"];
}) {
  const { processMessageWithReplyChain } = messageRuntime;
  const {
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
    isTelegramAbortAuthorized,
    authorizeInboundMessage,
  } = authorizationRuntime;
  const getChat: TelegramGetChat = bot.api.getChat.bind(bot.api);

  const handleStopTap = async (
    ctx: Context,
    callback: CallbackQuery,
    base: CallbackQuery["message"],
    answer: (text?: string) => Promise<void>,
  ) => {
    let answerText: string | undefined;
    let stop: (() => Promise<unknown>) | undefined;
    let answered: Promise<void> | undefined;
    try {
      if (!base) {
        return;
      }
      const chatId = base.chat.id;
      const isGroup = base.chat.type === "group" || base.chat.type === "supergroup";
      const isForum = await resolveTelegramForumFlag({
        chatId,
        chatType: base.chat.type,
        isGroup,
        isForum: base.chat.is_forum,
        isTopicMessage: base.is_topic_message,
        getChat,
      });
      const senderId = String(callback.from.id);
      const stamp = resolveTelegramCallbackMessageStamp({
        callbackId: callback.id,
        text: "/stop",
        update: ctx.update,
        botUsername: ctx.me?.username,
      });
      const msg = buildSyntheticTextMessage({
        base: withResolvedTelegramForumFlag(base, isForum),
        from: callback.from,
        text: "/stop",
        entities: [{ type: "bot_command", offset: 0, length: "/stop".length }],
        date: stamp.date,
      });
      const gate = await authorizeInboundMessage({
        msg,
        chatId,
        isGroup,
        isForum,
        senderId,
        requireConfiguredGroup: callback.message?.chat.type === "channel",
        dmAccess: "silent",
      });
      if (
        !gate.allowed ||
        !(await isTelegramAbortAuthorized({ chatId, isGroup, senderId, gate }))
      ) {
        answerText = "You are not authorized to stop this run.";
        return;
      }
      if (!liveTelegramStopButtons.has(`${accountId}:${chatId}:${base.message_id}`)) {
        answerText = "This Stop button is out of date.";
        return;
      }
      const { threadSpec, storeAllowFrom } = gate.context;
      const cancelledQueuedCount = cancelPending({
        chatId,
        threadSpec,
        senderId,
        stopUpdateId: ctx.update?.update_id,
      });
      stop = () =>
        processMessageWithReplyChain({
          ctx: buildSyntheticContext(ctx, msg),
          msg,
          allMedia: [],
          storeAllowFrom,
          options: {
            threadSpec,
            commandSource: "native",
            forceWasMentioned: true,
            messageIdOverride: stamp.messageId,
            channelIngressResolvers: [gate.resolveChannelIngress],
            ...(cancelledQueuedCount > 0 ? { cancelledQueuedCount } : {}),
          },
        });
    } finally {
      answered = answer(answerText);
    }
    await Promise.all([answered, stop?.()]);
  };

  const handleCallback = async (ctx: Context) => {
    const callback = ctx.callbackQuery;
    if (!callback) {
      return;
    }
    const answerCallbackQuery = async (text?: string) => {
      await withTelegramApiErrorLogging({
        operation: "answerCallbackQuery",
        runtime,
        fn: () => startTelegramCallbackQueryAnswer(bot, callback.id, false, text),
      }).catch(() => {});
    };
    const skipUpdate = shouldSkipUpdate(ctx);
    const data = (callback.data ?? "").trim();
    const isStopTap = callback.data === TELEGRAM_STOP_CALLBACK_DATA;
    const typedQuestionCallback = parseTelegramQuestionCallbackData(data);
    const earlyAnswerPromise = getTelegramCallbackQueryAnswerPromise(ctx);
    if (earlyAnswerPromise) {
      await earlyAnswerPromise.catch(() => answerCallbackQuery());
    } else if (skipUpdate || !isStopTap) {
      await answerCallbackQuery();
    }
    if (skipUpdate) {
      return;
    }

    let sendRestartNotice: (() => Promise<unknown>) | undefined;
    const settleAfterRestartNotice = (cause: unknown): boolean => {
      if (
        !isTelegramSessionRestartRequiredError(cause) ||
        getTelegramSpooledReplayDeferredParticipant()
      ) {
        return false;
      }
      const participant = sendRestartNotice
        ? createTelegramSpooledReplayDeferredParticipant(`restart-notice:${callback.id}`)
        : null;
      if (!sendRestartNotice || !participant) {
        logVerbose("telegram: restart notice not sent (sender or forum topic unconfirmed)");
        return false;
      }
      void runAuthorizedTelegramRequest(
        () => participant.abortSignal.throwIfAborted(),
        sendRestartNotice,
      )
        .then(
          () => new TelegramCallbackRestartRequiredError(cause),
          (sendError: unknown) => sendError,
        )
        .then((error) => participant.settle({ kind: "failed-retryable", error }));
      return true;
    };

    try {
      const callbackMessage =
        callback.message?.chat.type === "channel"
          ? {
              ...callback.message,
              chat: { ...callback.message.chat, type: "supergroup" as const },
            }
          : callback.message;
      if (isStopTap) {
        await handleStopTap(ctx, callback, callbackMessage, answerCallbackQuery);
        return;
      }
      if (!data || !callbackMessage) {
        return;
      }
      const chatId = callbackMessage.chat.id;
      const isGroup =
        callbackMessage.chat.type === "group" || callbackMessage.chat.type === "supergroup";
      const nativeCallbackCommand = parseTelegramNativeCommandCallbackData(data);
      const hasReservedModelPrefix = data.startsWith("mdl1~");
      const hasReservedOpaquePrefix = hasTelegramOpaqueCallbackPrefix(data);
      const opaqueCallbackData = parseTelegramOpaqueCallbackData(callback.data?.trimStart());
      const agentCallbackData = parseTelegramAgentCallbackData(data) ?? data;
      const agentCallbackText = agentControlText(agentCallbackData);
      const hasReservedTypedPrefix = hasReservedOpaquePrefix || agentCallbackText !== undefined;
      const genericCallbackText = data.startsWith("/") ? data : `callback_data: ${data}`;
      const callbackCommandText =
        nativeCallbackCommand ??
        agentCallbackText ??
        (opaqueCallbackData ? "" : genericCallbackText);
      const hasReservedApprovalPrefix = hasTelegramApprovalCallbackPrefix(data);
      const hasReservedQuestionPrefix = hasTelegramQuestionCallbackPrefix(data);
      const typedApprovalCallback = parseTelegramApprovalCallbackData(data);
      const legacyApprovalCallback = parseExecApprovalCommandText(
        nativeCallbackCommand ?? (opaqueCallbackData ? "" : data),
      );
      const isApprovalCallback = hasReservedApprovalPrefix || legacyApprovalCallback !== null;
      const isRuntimeControlCallback = isApprovalCallback || hasReservedQuestionPrefix;
      const authorizationCfg = getRuntimeConfig();
      const inlineButtonsScope = resolveTelegramInlineButtonsScope({
        cfg: authorizationCfg,
        accountId,
      });
      const inlineButtonsUnavailable = !isTelegramInlineButtonsAvailableInChat({
        cfg: authorizationCfg,
        accountId,
        isGroup,
      });
      if (
        !isRuntimeControlCallback &&
        inlineButtonsUnavailable &&
        !nativeCallbackCommand &&
        !hasReservedTypedPrefix &&
        !hasReservedModelPrefix
      ) {
        return;
      }

      const isForum = await resolveTelegramForumFlag({
        chatId,
        chatType: callbackMessage.chat.type,
        isGroup,
        isForum: callbackMessage.chat.is_forum,
        isTopicMessage: callbackMessage.is_topic_message,
        getChat,
      });
      const senderId = callback.from?.id ? String(callback.from.id) : "";
      const senderUsername = callback.from?.username ?? "";
      const eventAuthContext = await resolveTelegramEventAuthorizationContext({
        cfg: authorizationCfg,
        chatId,
        isGroup,
        senderId,
        threadSpec: resolveTelegramMessageThreadSpec(callbackMessage, isForum),
      });
      const threadSpec = eventAuthContext.threadSpec;
      const { dmThreadId, storeAllowFrom, groupConfig } = eventAuthContext;
      const requireTopic = (groupConfig as { requireTopic?: boolean } | undefined)?.requireTopic;
      if (!isGroup && requireTopic === true && dmThreadId == null) {
        logVerbose(
          `Blocked telegram callback in DM ${chatId}: requireTopic=true but no topic present`,
        );
        return;
      }
      const actions = createTelegramCallbackMessageActions({
        bot,
        callbackMessage,
        threadSpec,
      });
      const clearRoutedCallbackButtons = async () => {
        try {
          await actions.clearCallbackButtons();
        } catch (editErr) {
          if (
            !isTelegramMessageNotModifiedError(editErr) &&
            !isPermanentTelegramCallbackEditError(editErr)
          ) {
            throw new TelegramRetryableCallbackError(editErr);
          }
        }
      };
      const callbackKeyboard = callbackMessage.reply_markup?.inline_keyboard ?? [];
      const callbackDataOnMessage = callbackKeyboard.some((row) =>
        row.some((button) => "callback_data" in button && button.callback_data === callback.data),
      );
      const terminalizeUnavailableCallback = async () => {
        if (callbackKeyboard.length > 0 && !callbackDataOnMessage) {
          logVerbose("telegram: ignoring typed callback whose data is not on the pressed message");
          return;
        }
        logVerbose("telegram: typed callback unavailable (handler missing or payload invalid)");
        await clearRoutedCallbackButtons();
        await actions.replyToCallbackChat("This action is no longer available.");
      };

      const unavailableTypedCallback =
        inlineButtonsUnavailable &&
        ((nativeCallbackCommand && !legacyApprovalCallback) ||
          hasReservedTypedPrefix ||
          hasReservedModelPrefix);
      if (!unavailableTypedCallback && nativeCallbackCommand && nativeCommandCallbackDispatcher) {
        const dispatch = await nativeCommandCallbackDispatcher({
          botUser: ctx.me,
          callbackQuery: callback,
          commandText: nativeCallbackCommand,
        });
        if (dispatch.handled) {
          if (dispatch.clearButtons) {
            await clearRoutedCallbackButtons();
          }
          return;
        }
      }
      const authorizationMode: TelegramEventAuthorizationMode = hasReservedQuestionPrefix
        ? "callback-runtime-allowlist"
        : !isGroup || (!isRuntimeControlCallback && inlineButtonsScope === "allowlist")
          ? "callback-allowlist"
          : "callback-scope";
      const senderIngress = await authorizeTelegramEventSender({
        chatId,
        chatTitle: callbackMessage.chat.title,
        isGroup,
        senderId,
        mode: authorizationMode,
        context: eventAuthContext,
      });
      if (!senderIngress) {
        return;
      }
      const hasTopics =
        callbackMessage.chat.type === "supergroup"
          ? getCachedTelegramForumFlag(chatId)
          : callbackMessage.chat.type === "private" && resolveTelegramBotHasTopicsEnabled(ctx.me);
      const topicUnresolved =
        hasTopics === undefined ||
        (hasTopics &&
          callbackMessage.message_thread_id === undefined &&
          callbackMessage.date === 0);
      if (!topicUnresolved) {
        sendRestartNotice = () => actions.replyToCallbackChat(RESTART_REQUIRED_TEXT);
      }
      if (unavailableTypedCallback) {
        await terminalizeUnavailableCallback();
        return;
      }

      const callbackConversationId = buildTelegramConversationId({ chatId, thread: threadSpec });
      const callbackThreadId = threadSpec.id;
      const runtimeCfg = getRuntimeConfig();
      const approvalRuntime = createTelegramCallbackApprovalRuntime({
        accountId,
        runtimeCfg,
        senderId,
        actions,
      });
      const authorizeCallback = async () =>
        await isTelegramModelCallbackAuthorized({
          chatId,
          isGroup,
          senderId,
          context: eventAuthContext,
        });
      if (typedApprovalCallback) {
        await approvalRuntime.handleCanonical(typedApprovalCallback);
        return;
      }
      if (typedQuestionCallback) {
        await handleTelegramQuestionCallback({
          callback: typedQuestionCallback,
          cfg: runtimeCfg,
          accountId,
          senderId,
          feedback: async (text, mode) =>
            await sendTelegramQuestionFeedback({
              actions,
              text,
              mode,
              isGroup,
              user: callback.from,
            }),
        });
        return;
      }
      if (hasReservedQuestionPrefix) {
        return;
      }
      if (hasReservedApprovalPrefix) {
        await approvalRuntime.handleMalformedReserved();
        return;
      }
      if (
        !nativeCallbackCommand &&
        !hasReservedModelPrefix &&
        !inlineButtonsUnavailable &&
        (await handleTelegramInteractiveCallback({
          accountId,
          callback,
          ctx,
          callbackMessage,
          data,
          pluginCallbackData: opaqueCallbackData ?? agentCallbackData,
          callbackConversationId,
          callbackThreadId,
          senderId,
          senderUsername,
          isGroup,
          isForum,
          storeAllowFrom,
          channelIngress: senderIngress,
          actions,
          messageRuntime,
          authorizeCallback,
        }))
      ) {
        return;
      }
      if (legacyApprovalCallback) {
        await approvalRuntime.handleLegacy(legacyApprovalCallback);
        return;
      }
      if (hasReservedOpaquePrefix) {
        await terminalizeUnavailableCallback();
        return;
      }
      const { editCallbackMessage, editCallbackMessageWithButtons: editMessageWithButtons } =
        actions;
      const resolveSessionState = () =>
        messageRuntime.resolveTelegramSessionState({
          chatId,
          isGroup,
          threadSpec,
          botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
          senderId,
          runtimeCfg,
        });
      const retryModelAction = async <T>(action: () => Promise<T>): Promise<T> => {
        try {
          return await action();
        } catch (error) {
          throw new TelegramRetryableCallbackError(error);
        }
      };

      const paginationMatch = data.match(/^(commands|skills)_page_(\d+|noop)(?::(.+))?$/);
      if (paginationMatch) {
        const list = paginationMatch[1];
        const pageValue = paginationMatch[2];
        if (pageValue === "noop") {
          return;
        }
        const page = parseStrictPositiveInteger(pageValue);
        if (page === undefined) {
          return;
        }
        const session = await retryModelAction(resolveSessionState);
        const agentId = (list === "commands" && paginationMatch[3]?.trim()) || session.agentId;
        const { skillFilter } = resolveTelegramGroupPromptSettings(eventAuthContext);
        const result = await retryModelAction(async () => {
          const skillCommands = await prepareSkillCommandsForAgents({
            cfg: runtimeCfg,
            agentIds: [agentId],
            skillFilter,
            ...(agentId === session.agentId
              ? { sessionEntry: session.sessionEntry, sessionKey: session.sessionKey }
              : {}),
          });
          if (list === "skills") {
            const skills = buildSkillsMessagePaginated(skillCommands, { page });
            return { text: skills.text, buttons: buildSkillsKeyboard(skills) };
          }
          const commands = buildCommandsMessagePaginated(runtimeCfg, skillCommands, {
            page,
            forcePaginatedList: true,
            surface: "telegram",
          });
          return {
            text: commands.text,
            buttons:
              commands.totalPages > 1
                ? buildCommandsPaginationKeyboard(
                    commands.currentPage,
                    commands.totalPages,
                    agentId,
                  )
                : [],
          };
        });
        const keyboard =
          result.buttons.length > 0 ? buildInlineKeyboard(result.buttons) : undefined;
        try {
          await editCallbackMessage(markdownToTelegramHtml(result.text), {
            parse_mode: "HTML",
            ...(keyboard ? { reply_markup: keyboard } : {}),
          });
        } catch (editErr) {
          if (!String(editErr).includes("message is not modified")) {
            throw new TelegramRetryableCallbackError(editErr);
          }
        }
        await recordDeliveredCommandExchange({
          config: runtimeCfg,
          agentId: session.agentId,
          sessionKey: session.sessionKey,
          expectedSessionId: session.sessionEntry?.sessionId,
          commandText: list === "skills" ? "/skill" : "/commands",
          commandId: `telegram:${accountId}:${callback.id}`,
          replyId: String(callbackMessage.message_id),
          replyText: result.text,
        });
        return;
      }

      const modelCallback = parseModelCallbackData(data);
      if (modelCallback) {
        if (!(await authorizeCallback())) {
          logVerbose(
            `Blocked telegram model callback from ${senderId || "unknown"} (not authorized for /models)`,
          );
          return;
        }

        const { sessionState, modelData } = await retryModelAction(async () => {
          const session = await resolveSessionState();
          const providerData = await buildPreparedModelsProviderData(runtimeCfg, session.agentId, {
            sessionEntry: session.sessionEntry,
          });
          return { sessionState: session, modelData: providerData };
        });
        let commandText = "/model";
        const showModelReply = async (...args: Parameters<typeof editMessageWithButtons>) => {
          await editMessageWithButtons(...args);
          const [text, buttons] = args;
          await recordDeliveredCommandExchange({
            config: runtimeCfg,
            agentId: sessionState.agentId,
            sessionKey: sessionState.sessionKey,
            expectedSessionId: sessionState.sessionEntry?.sessionId,
            commandText,
            commandId: `telegram:${accountId}:${callback.id}`,
            replyId: String(callbackMessage.message_id),
            replyText: [
              text.replace(/<[^>]*>/g, ""),
              ...(buttons ?? []).map((row) => row.map((button) => button.text).join(", ")),
            ].join("\n"),
          });
        };
        const {
          byProvider,
          providers,
          providerNames,
          resolvedDefault: activeResolvedDefault,
        } = modelData;
        const providerInfos: ProviderInfo[] = providers.map((provider) => ({
          id: provider,
          name: providerNames?.get(provider),
          count: byProvider.get(provider)?.size ?? 0,
        }));
        const showChangedModelPicker = () =>
          retryModelAction(() =>
            showModelReply(MODEL_PICKER_CHANGED_MESSAGE, buildProviderKeyboard(providerInfos)),
          );

        if (modelCallback.type === "providers" || modelCallback.type === "back") {
          if (providers.length === 0) {
            await retryModelAction(() => showModelReply("No providers available.", []));
            return;
          }
          const notice = [...(modelData.modelMenu?.byProvider.values() ?? [])]
            .map((provider) => provider.notice)
            .filter(Boolean)
            .join("\n");
          await retryModelAction(() =>
            showModelReply(
              [modelData.refreshWarning, "Select a provider:", notice].filter(Boolean).join("\n\n"),
              buildProviderKeyboard(providerInfos),
            ),
          );
          return;
        }

        if (modelCallback.type === "list" || modelCallback.type === "list-ref") {
          const listSelection = resolveModelListCallback({ callback: modelCallback, providers });
          const modelSet = listSelection && byProvider.get(listSelection.provider);
          if (!listSelection || !modelSet || modelSet.size === 0) {
            await showChangedModelPicker();
            return;
          }
          const { provider, page } = listSelection;
          commandText = `/model ${provider} ${page}`;
          const models = [...modelSet].toSorted((left, right) => left.localeCompare(right));
          const totalPages = calculateTotalPages(models.length);
          const safePage = Math.max(1, Math.min(page, totalPages));
          const currentModel =
            sessionState.model ||
            (activeResolvedDefault
              ? `${activeResolvedDefault.provider}/${activeResolvedDefault.model}`
              : undefined);
          const availability = modelData.modelMenu?.byProvider.get(provider);
          const buttons = buildModelsKeyboard({
            provider,
            models,
            currentModel,
            currentPage: safePage,
            totalPages,
            modelNames: modelData.modelMenu?.modelNames ?? modelData.modelNames,
          });
          const text = `${await formatModelsAvailableHeaderAsync({
            provider,
            total: models.length,
            cfg: runtimeCfg,
            agentDir: resolveAgentDir(runtimeCfg, sessionState.agentId),
            sessionEntry: sessionState.sessionEntry,
            availability,
          })}\nSelecting a model also applies its configured runtime.`;
          await retryModelAction(() =>
            showModelReply([modelData.refreshWarning, text].filter(Boolean).join("\n\n"), buttons),
          );
          return;
        }

        const selection = resolveModelSelection({ callback: modelCallback, providers, byProvider });
        if (
          selection.kind !== "resolved" ||
          !byProvider.get(selection.provider)?.has(selection.model)
        ) {
          await showChangedModelPicker();
          return;
        }

        commandText = `/model ${selection.provider}/${selection.model}`;
        try {
          const storePath = resolveStorePath(runtimeCfg.session?.store, {
            agentId: sessionState.agentId,
          });
          const resolvedDefault = resolveDefaultModelForAgent({
            cfg: runtimeCfg,
            agentId: sessionState.agentId,
          });
          const matchesAgentDefault =
            selection.provider === resolvedDefault?.provider &&
            selection.model === resolvedDefault?.model;
          const persistedSessionEntry = sessionState.sessionEntry;
          const sessionEntryMissing = persistedSessionEntry === undefined;
          const sessionEntry = persistedSessionEntry ?? {
            sessionId: randomUUID(),
            updatedAt: Date.now(),
          };
          const previousAuthProfileId = sessionEntry.authProfileOverride?.trim();
          const sessionStore = { [sessionState.sessionKey]: sessionEntry };
          const currentModelRef = sessionState.model?.trim();
          const currentModelSeparator = currentModelRef?.indexOf("/") ?? -1;
          const currentSelection =
            currentModelRef && currentModelSeparator > 0
              ? {
                  provider: currentModelRef.slice(0, currentModelSeparator),
                  model: currentModelRef.slice(currentModelSeparator + 1),
                }
              : resolvedDefault;
          const applied = await retryModelAction(() =>
            applySessionModelSelection({
              cfg: runtimeCfg,
              agentId: sessionState.agentId,
              sessionKey: sessionState.sessionKey,
              storePath,
              sessionEntry,
              sessionStore,
              allowCreate: sessionEntryMissing,
              defaultProvider: resolvedDefault?.provider ?? selection.provider,
              defaultModel: resolvedDefault?.model,
              currentProvider: currentSelection?.provider,
              currentModel: currentSelection?.model,
              modelCatalog: modelData.modelCatalog,
              canPersistStickyModelSelection: false,
              request: {
                provider: selection.provider,
                model: selection.model,
                isDefault: matchesAgentDefault,
                runtime: matchesAgentDefault ? { kind: "clear" } : { kind: "unchanged" },
              },
              markLiveSwitchPending: true,
            }),
          );
          if (applied.status !== "applied") {
            await showModelReply(`❌ ${applied.message}`, []);
            return;
          }
          const isDefaultSelection = sessionEntry.modelOverrideSource === "default";
          const defaultAuthProfileNotice =
            isDefaultSelection && previousAuthProfileId
              ? sessionStore[sessionState.sessionKey]?.authProfileOverride?.trim() ===
                previousAuthProfileId
                ? "Compatible auth profile retained."
                : "Incompatible auth profile cleared."
              : undefined;
          const actionText = isDefaultSelection
            ? "reset to default"
            : `changed to <b>${escapeTelegramHtml(selection.provider)}/${escapeTelegramHtml(selection.model)}</b>`;
          const runtimeText = `Runtime set to <b>${escapeTelegramHtml(applied.agentRuntime)}</b>${isDefaultSelection ? " from configured policy" : ""}.`;
          const scopeText = isDefaultSelection
            ? `Session model selection cleared.${defaultAuthProfileNotice ? ` ${defaultAuthProfileNotice}` : ""} ${runtimeText} New replies use the agent's configured default.`
            : `Session-only model selection. ${runtimeText} The agent default in openclaw.json is unchanged. This chat keeps the model selection across /new and /reset; use /model default -s to clear the session model selection.`;
          await showModelReply(`✅ Model ${actionText}\n\n${scopeText}`, [], {
            parse_mode: "HTML",
          });
        } catch (err) {
          if (err instanceof TelegramRetryableCallbackError) {
            throw err;
          }
          await showModelReply(`❌ Failed to change model: ${String(err)}`, []);
        }
        return;
      }
      if (hasReservedModelPrefix) {
        await terminalizeUnavailableCallback();
        return;
      }

      if (callbackDataOnMessage) {
        await clearRoutedCallbackButtons();
      }
      const stamp = resolveTelegramCallbackMessageStamp({
        callbackId: callback.id,
        text: callbackCommandText,
        update: ctx.update,
        botUsername: ctx.me?.username,
      });
      const syntheticMessage = buildSyntheticTextMessage({
        base: withResolvedTelegramForumFlag(callbackMessage, isForum),
        from: callback.from,
        text: callbackCommandText,
        date: stamp.date,
      });
      const syntheticCtx = buildSyntheticContext(ctx, syntheticMessage);
      const released =
        isTelegramSpooledReplayUpdate(ctx.update) &&
        isUsageCostCommand(callbackCommandText, ctx.me?.username)
          ? createDeferred()
          : undefined;
      const processing = processMessageWithReplyChain({
        onTurnDeferred: released?.resolve,
        ctx: syntheticCtx,
        msg: syntheticMessage,
        allMedia: [],
        storeAllowFrom,
        options: {
          threadSpec,
          ...(nativeCallbackCommand ? { commandSource: "native" as const } : {}),
          forceWasMentioned: true,
          messageIdOverride: stamp.messageId,
          channelIngressResolvers: [senderIngress],
        },
      });
      await (released ? Promise.race([processing, released.promise]) : processing);
    } catch (err) {
      if (err instanceof TelegramRetryableCallbackError) {
        if (isPermanentTelegramCallbackEditError(err.cause)) {
          logVerbose(`telegram: swallowing permanent callback edit error: ${String(err.cause)}`);
          return;
        }
        runtime.error?.(danger(`callback handler failed: ${String(err)}`));
        if (settleAfterRestartNotice(err.cause)) {
          return;
        }
        throw err.cause;
      }
      runtime.error?.(danger(`callback handler failed: ${String(err)}`));
      if (!settleAfterRestartNotice(err) && isTelegramSpooledReplayUpdate(ctx.update)) {
        recordTelegramMessageProcessingResult({
          kind: "failed-retryable",
          error: err,
        });
      }
    }
  };

  return { route: handleCallback };
}
