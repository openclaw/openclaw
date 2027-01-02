import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import {
  createFinalizableDraftStreamControlsForState,
  takeMessageIdAfterStop,
} from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import {
  TelegramPreviewTurn,
  resolveTelegramGroupPreviewIntervalMs,
  runAuthorizedTelegramRequest,
  runReplaceableTelegramRequest,
} from "./account-throttler.js";
import { isTelegramSkippedUpdateError } from "./api-logging.js";
import { buildTelegramThreadParams, type TelegramThreadSpec } from "./bot/helpers.js";
import type { TelegramNativeQuoteCandidate } from "./bot/native-quote.js";
import {
  sendTelegramDraftMessage,
  editTelegramDraftMessage,
  toDraftSnapshot,
  type TelegramDraftMessageSnapshot,
  type TelegramDraftPreview,
} from "./draft-stream-message.js";
import { escapeTelegramHtml, telegramHtmlToPlainTextFallback } from "./format.js";
import { liveTelegramStopButtons, TELEGRAM_STOP_BUTTON } from "./native-command-callback-data.js";
import {
  TelegramRequestNotStartedError,
  isRetryableTelegramApiError,
  isSafeToRetrySendError,
  isTelegramClientRejection,
  isTelegramMessageNotModifiedError,
  isTelegramRateLimitError,
  readTelegramRetryAfterMs,
} from "./network-errors.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./outbound-adapter.js";
import { normalizeTelegramReplyToMessageId } from "./outbound-params.js";
import { buildTelegramThreadReplyParams } from "./reply-parameters.js";
import { TELEGRAM_RICH_TEXT_LIMIT } from "./rich-message.js";
import { isTelegramMessageAlreadyDeletedError } from "./send-context.js";
import {
  planTelegramTextDeliveryPages,
  type TelegramTextDeliveryPage,
} from "./telegram-text-delivery.js";

const DEFAULT_THROTTLE_MS = 1000;
const MAX_CONSECUTIVE_PREVIEW_FAILURES = 3;
const MIN_PREVIEW_DWELL_MS = 4_000;

const STOP_KEYBOARD = { inline_keyboard: [[TELEGRAM_STOP_BUTTON]] };

export type TelegramDraftStream = ReturnType<typeof createTelegramDraftStream>;

type TelegramDraftUpdate = string | { resolveText: () => string | undefined };

type RetainedTelegramDraftPage = {
  messageId: number;
  textSnapshot: string;
  visibleSinceMs?: number;
};

type SingleUseReplyTargetState =
  | { kind: "available" }
  | { kind: "pending" }
  | { kind: "retained"; messageId: number };

type LockedFirstPreviewPage = {
  prefix: string;
  firstPage: TelegramTextDeliveryPage;
  tableMode: NonNullable<TelegramDraftPreview["markdownSource"]>["tableMode"];
  textMode: "markdown" | "plain";
  allowBlankLineTail: boolean;
};

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const LIST_OR_QUOTE_LINE_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]|^ {0,3}>/;

function findSafeMarkdownLockBoundary(text: string): {
  boundary: number;
  allowBlankLineTail: boolean;
} | null {
  let openFence: { char: string; len: number; lineEnd: number; topLevel: boolean } | undefined;
  let lastSafeBlankBoundary = -1;
  let inListOrQuote = false;
  let afterBlankLine = true;
  let sawTopLevelContent = false;
  let cursor = 0;

  while (cursor < text.length) {
    const newline = text.indexOf("\n", cursor);
    const lineEnd = newline === -1 ? text.length : newline + 1;
    const line = text.slice(cursor, newline === -1 ? text.length : newline).replace(/\r$/, "");

    if (openFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1]!.charAt(0) === openFence.char &&
        closeMatch[1]!.length >= openFence.len
      ) {
        sawTopLevelContent = openFence.topLevel;
        openFence = undefined;
      }
    } else if (/^[ \t]*$/.test(line)) {
      if (!inListOrQuote && sawTopLevelContent) {
        lastSafeBlankBoundary = lineEnd;
      }
      afterBlankLine = true;
    } else {
      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch && (openMatch[1]!.charAt(0) !== "`" || !(openMatch[2] ?? "").includes("`"))) {
        const topLevel = !line.startsWith(" ");
        if (topLevel) {
          inListOrQuote = false;
        }
        openFence = {
          char: openMatch[1]!.charAt(0),
          len: openMatch[1]!.length,
          lineEnd,
          topLevel,
        };
        afterBlankLine = false;
      } else {
        const isListOrQuote = LIST_OR_QUOTE_LINE_RE.test(line);
        const isIndented = line.startsWith(" ") || line.startsWith("\t");
        if (isListOrQuote) {
          inListOrQuote = true;
          sawTopLevelContent = false;
        } else if (afterBlankLine && !isIndented) {
          inListOrQuote = false;
          sawTopLevelContent = true;
        } else if (!inListOrQuote && !isIndented) {
          sawTopLevelContent = true;
        }
        afterBlankLine = false;
      }
    }

    cursor = lineEnd;
  }

  if (openFence) {
    if (!openFence.topLevel) {
      return null;
    }
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline + 1 > openFence.lineEnd) {
      return { boundary: lastNewline + 1, allowBlankLineTail: true };
    }
    return null;
  }
  if (lastSafeBlankBoundary > 0) {
    return { boundary: lastSafeBlankBoundary, allowBlankLineTail: true };
  }
  return null;
}

export function createTelegramDraftStream(params: {
  api: Bot["api"];
  chatId: Parameters<Bot["api"]["sendMessage"]>[0];
  maxChars?: number;
  thread?: TelegramThreadSpec | null;
  replyToMessageId?: number;
  replyToMode?: ReplyToMode;
  replyQuote?: TelegramNativeQuoteCandidate;
  richMessages?: boolean;
  throttleMs?: number;
  linkPreview?: boolean;
  minInitialChars?: number;
  stopButtonAccountId?: string;
  renderText?: (text: string) => TelegramDraftPreview;
  onRetainedPage?: (page: RetainedTelegramDraftPage) => void;
  validateProviderMessage?: (message: Message) => Promise<void> | void;
  onProviderMessage?: (message: Message) => Promise<void> | void;
  warn?: (message: string) => void;
}) {
  const richMessages = params.richMessages === true;
  const transportLimit = richMessages ? TELEGRAM_RICH_TEXT_LIMIT : TELEGRAM_TEXT_CHUNK_LIMIT;
  const maxChars = Math.min(params.maxChars ?? transportLimit, transportLimit);
  const throttleMs = Math.max(
    250,
    params.throttleMs ??
      resolveTelegramGroupPreviewIntervalMs(params.chatId) ??
      DEFAULT_THROTTLE_MS,
  );
  const minInitialChars = params.minInitialChars;
  const chatId = params.chatId;
  const threadParams = buildTelegramThreadParams(params.thread);
  const replyToMessageId = normalizeTelegramReplyToMessageId(params.replyToMessageId);
  const initialSendMessageParams = {
    ...threadParams,
    ...buildTelegramThreadReplyParams({
      replyToMessageId,
      replyQuoteMessageId: replyToMessageId,
      replyQuoteText: params.replyQuote?.text,
      replyQuotePosition: params.replyQuote?.position,
      replyQuoteEntities: params.replyQuote?.entities,
      nativeReply: true,
    }),
  };
  const consumesReplyTarget =
    replyToMessageId != null &&
    params.replyToMode !== undefined &&
    isSingleUseReplyToMode(params.replyToMode);
  let replyTargetState: SingleUseReplyTargetState = { kind: "available" };
  const reserveReplyTargetForSend = () => {
    if (!consumesReplyTarget) {
      return initialSendMessageParams;
    }
    if (replyTargetState.kind !== "available") {
      return threadParams ?? {};
    }
    replyTargetState = { kind: "pending" };
    return initialSendMessageParams;
  };
  const settlePendingReplyTarget = (messageId?: number) => {
    if (replyTargetState.kind === "pending") {
      replyTargetState =
        messageId === undefined ? { kind: "available" } : { kind: "retained", messageId };
    }
  };
  const streamState = { stopped: false, final: false };
  let messageSendAttempted = false;
  let consecutivePreviewFailures = 0;
  let streamMessageId: number | undefined;
  let streamMessageSnapshot: TelegramDraftMessageSnapshot | undefined;
  let streamProviderMessage: Message | undefined;
  let stopButtonShown = false;
  const stopButtonKey = (messageId: number | undefined) =>
    `${params.stopButtonAccountId}:${chatId}:${messageId}`;
  const setStopButtonShown = (shown: boolean) => {
    stopButtonShown = shown;
    liveTelegramStopButtons[shown ? "add" : "delete"](stopButtonKey(streamMessageId));
  };
  let terminalDeliveryError: Error | undefined;
  const pendingProviderObservations = new Set<Promise<void>>();
  let streamVisibleSinceMs: number | undefined;
  let lastSentPreviewKey = "";
  let lastDeliveredText = "";
  let lastRequestedText = "";
  let attemptedText = "";
  let lastRequestedPreview: TelegramDraftPreview | undefined;
  let pendingPlatformSendDispatch: (() => Promise<void>) | undefined;
  let pendingPlatformSendAuthorization: (() => void) | undefined;
  let requestedUpdates = 0;
  let finalPagePlan: { pages: TelegramTextDeliveryPage[]; nextPageIndex: number } | undefined;
  let lockedFirstPreviewPage: LockedFirstPreviewPage | undefined;
  let rejectedLockPrefix: string | undefined;
  let supersededPreviews: Array<{ messageId: number; visibleSinceMs?: number }> = [];
  let previewRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let previewTarget = {};
  const previewTurn = new TelegramPreviewTurn();
  const endPreviewWork = () => {
    clearTimeout(previewRetryTimer);
    previewRetryTimer = undefined;
    previewTurn.release();
  };
  const retrySkippedPreview = (err: unknown) => {
    if (previewRetryTimer) {
      return;
    }
    previewRetryTimer = setTimeout(
      () => {
        previewRetryTimer = undefined;
        if (streamState.stopped || streamState.final) {
          previewTurn.release();
          return;
        }
        loop.flush().then(
          () => {
            if (!previewRetryTimer) {
              previewTurn.release();
            }
          },
          (retryErr: unknown) => {
            previewTurn.release();
            params.warn?.(`telegram stream preview retry failed: ${formatErrorMessage(retryErr)}`);
          },
        );
      },
      readTelegramRetryAfterMs(err) ?? throttleMs,
    );
    previewRetryTimer.unref?.();
  };
  const previewRequest = <T>(
    assertCurrent: (() => void) | undefined,
    run: () => Promise<T>,
  ): Promise<T> =>
    runAuthorizedTelegramRequest(assertCurrent, () =>
      streamState.final
        ? run()
        : runReplaceableTelegramRequest(run, threadParams ?? {}, previewTurn),
    );
  const scheduleProviderMessageObservation = (message: Message | undefined) => {
    if (!message) {
      return;
    }
    const observation = (async () => {
      try {
        await params.onProviderMessage?.(message);
      } catch (err) {
        try {
          params.warn?.(`telegram stream preview observation failed: ${formatErrorMessage(err)}`);
        } catch {}
      }
    })();
    pendingProviderObservations.add(observation);
    void observation.then(() => {
      pendingProviderObservations.delete(observation);
    });
  };
  const observeCurrentProviderMessage = () => {
    const message = streamProviderMessage;
    streamProviderMessage = undefined;
    scheduleProviderMessageObservation(message);
  };
  const sendMessageTransportPreview = async (
    page: TelegramTextDeliveryPage,
    disableLinkPreview: boolean,
    silent?: boolean,
  ): Promise<boolean> => {
    const linkPreviewParams = disableLinkPreview
      ? ({ link_preview_options: { is_disabled: true } } as const)
      : {};
    if (pendingPlatformSendDispatch) {
      await pendingPlatformSendDispatch();
      pendingPlatformSendDispatch = undefined;
    }
    const assertPlatformSendAuthorized = pendingPlatformSendAuthorization;
    assertPlatformSendAuthorized?.();
    const showStopButton = params.stopButtonAccountId !== undefined && !streamState.final;
    const targetMessageId = streamMessageId;
    if (typeof targetMessageId === "number") {
      const acceptedSnapshot = await editTelegramDraftMessage({
        api: params.api,
        chatId,
        messageId: targetMessageId,
        page,
        linkPreviewParams,
        ...(showStopButton ? { replyMarkup: STOP_KEYBOARD } : {}),
        warn: params.warn,
        request: (send) => previewRequest(assertPlatformSendAuthorized, send),
      });
      streamMessageSnapshot = acceptedSnapshot;
      if (streamMessageId === targetMessageId) {
        setStopButtonShown(showStopButton);
      }
      return true;
    }
    messageSendAttempted = true;
    const sendMessageParams = {
      ...reserveReplyTargetForSend(),
      ...(silent ? { disable_notification: true } : {}),
      ...(showStopButton ? { reply_markup: STOP_KEYBOARD } : {}),
    };
    let sent: Awaited<ReturnType<typeof sendTelegramDraftMessage>>;
    try {
      sent = await previewRequest(assertPlatformSendAuthorized, () =>
        sendTelegramDraftMessage({
          api: params.api,
          chatId,
          page,
          sendMessageParams,
          linkPreviewParams,
          warn: params.warn,
          assertCurrentSend: () => {
            if (streamState.stopped) {
              throw new TelegramRequestNotStartedError("Telegram preview stopped");
            }
            assertPlatformSendAuthorized?.();
          },
        }),
      );
    } catch (err) {
      const definitelyRejected = isSafeToRetrySendError(err) || isTelegramClientRejection(err);
      if (definitelyRejected) {
        messageSendAttempted = false;
        settlePendingReplyTarget();
      }
      throw err;
    }
    const sentMessageId = sent.message?.message_id;
    const normalizedMessageId =
      typeof sentMessageId === "number" && Number.isFinite(sentMessageId)
        ? Math.trunc(sentMessageId)
        : undefined;
    if (normalizedMessageId === undefined) {
      streamState.stopped = true;
      params.warn?.("telegram stream preview stopped (missing message id from sendMessage)");
      return false;
    }
    settlePendingReplyTarget(normalizedMessageId);
    const adoptSentMessage = () => {
      streamMessageId = normalizedMessageId;
      streamMessageSnapshot = sent.snapshot;
      streamProviderMessage = sent.message;
      setStopButtonShown(showStopButton);
      streamVisibleSinceMs = Date.now();
    };
    try {
      if (params.validateProviderMessage) {
        await params.validateProviderMessage(sent.message);
      }
    } catch (error) {
      terminalDeliveryError ??=
        error instanceof Error ? error : new Error(formatErrorMessage(error));
      streamState.stopped = true;
      adoptSentMessage();
      return false;
    }
    adoptSentMessage();
    retireSupersededPreviews();
    return true;
  };
  const sendOrEditPlannedPage = async (
    page: TelegramTextDeliveryPage,
    preview: TelegramDraftPreview,
  ): Promise<boolean> => {
    const disableLinkPreview = preview.linkPreview === false || params.linkPreview === false;
    const renderedPreviewKey = JSON.stringify([
      page.sourceTextMode,
      page.sourceText,
      page.richMessage?.skip_entity_detection === true,
      disableLinkPreview,
      stopButtonShown && streamState.final,
    ]);
    if (renderedPreviewKey === lastSentPreviewKey) {
      return true;
    }
    if (
      typeof streamMessageId !== "number" &&
      minInitialChars != null &&
      !streamState.final &&
      !preview.complete &&
      page.plainText.length < minInitialChars
    ) {
      return false;
    }

    const previousSentPreviewKey = lastSentPreviewKey;
    const targetAtSend = previewTarget;
    lastSentPreviewKey = renderedPreviewKey;
    const updateAtSend = requestedUpdates;
    const settleAuthorization = () => {
      if (requestedUpdates === updateAtSend) {
        pendingPlatformSendAuthorization = undefined;
      }
    };
    try {
      const sent = await sendMessageTransportPreview(page, disableLinkPreview, preview.silent);
      if (sent) {
        settleAuthorization();
      }
      if (sent) {
        consecutivePreviewFailures = 0;
      }
      return sent;
    } catch (err) {
      const isEdit = typeof streamMessageId === "number";
      if (isEdit && isTelegramMessageNotModifiedError(err)) {
        settleAuthorization();
        consecutivePreviewFailures = 0;
        streamMessageSnapshot = toDraftSnapshot(page);
        setStopButtonShown(params.stopButtonAccountId !== undefined && !streamState.final);
        return true;
      }
      lastSentPreviewKey = previousSentPreviewKey;
      if (!streamState.final && isTelegramRateLimitError(err)) {
        if (targetAtSend !== previewTarget) {
          if (!previewRetryTimer) {
            previewTurn.release();
          }
        } else if (isTelegramSkippedUpdateError(err)) {
          retrySkippedPreview(err);
        } else {
          endPreviewWork();
        }
        return false;
      }
      const retryable =
        isTelegramRateLimitError(err) ||
        (isEdit ? isRetryableTelegramApiError(err) : isSafeToRetrySendError(err));
      consecutivePreviewFailures += 1;
      if (retryable && consecutivePreviewFailures <= MAX_CONSECUTIVE_PREVIEW_FAILURES) {
        params.warn?.(
          `telegram stream preview ${isEdit ? "edit" : "send"} failed (retrying): ${formatErrorMessage(err)}`,
        );
        return false;
      }
      streamState.stopped = true;
      params.warn?.(`telegram stream preview failed: ${formatErrorMessage(err)}`);
      return false;
    }
  };

  const clearStopKeyboard = async (messageId: number) => {
    liveTelegramStopButtons.delete(stopButtonKey(messageId));
    try {
      await params.api.editMessageReplyMarkup(chatId, messageId, {
        reply_markup: { inline_keyboard: [] },
      });
    } catch (err) {
      if (!isTelegramMessageNotModifiedError(err) && !isTelegramMessageAlreadyDeletedError(err)) {
        params.warn?.(`telegram stop button removal failed: ${formatErrorMessage(err)}`);
      }
    }
  };
  const removeStopButton = async () => {
    const messageId = streamMessageId;
    if (!stopButtonShown || messageId === undefined) {
      return;
    }
    setStopButtonShown(false);
    await loop.waitForInFlight().catch(() => {});
    if (streamMessageId === messageId) {
      setStopButtonShown(false);
    }
    await clearStopKeyboard(messageId);
  };

  const retainCurrentPage = () => {
    if (typeof streamMessageId !== "number" || !streamMessageSnapshot?.text) {
      return;
    }
    params.onRetainedPage?.({
      messageId: streamMessageId,
      textSnapshot: streamMessageSnapshot.text,
      visibleSinceMs: streamVisibleSinceMs,
    });
    observeCurrentProviderMessage();
  };

  const resolveExactRemainingPage = (plan: {
    pages: TelegramTextDeliveryPage[];
    nextPageIndex: number;
  }): TelegramTextDeliveryPage | undefined => {
    if (plan.nextPageIndex <= 0 || plan.nextPageIndex >= plan.pages.length) {
      return undefined;
    }
    const fullSourceText = plan.pages[0]?.fullSourceText;
    if (fullSourceText === undefined) {
      return undefined;
    }
    const acceptedSourceText = plan.pages
      .slice(0, plan.nextPageIndex)
      .map((page) => page.sourceText)
      .join("");
    if (!fullSourceText?.startsWith(acceptedSourceText)) {
      return undefined;
    }
    const sourceText = fullSourceText.slice(acceptedSourceText.length);
    const plainText = telegramHtmlToPlainTextFallback(sourceText);
    return plainText.length <= maxChars
      ? { plainText, sourceText, sourceTextMode: "html", fullSourceText, htmlText: sourceText }
      : undefined;
  };

  const sendOrEditStreamMessage = async (update: TelegramDraftUpdate): Promise<boolean> => {
    const isLazy = typeof update !== "string";
    const text = isLazy ? update.resolveText() : update;
    if (text === undefined) {
      return true;
    }
    if (isLazy) {
      lastRequestedPreview = undefined;
      lastRequestedText = text;
    }
    if (streamState.stopped && !streamState.final) {
      return false;
    }
    const trimmed = text.trimEnd();
    if (!trimmed) {
      return false;
    }
    attemptedText = trimmed;
    const fullPreview =
      lastRequestedPreview?.text === trimmed
        ? lastRequestedPreview
        : (params.renderText?.(trimmed) ?? { text: trimmed });
    const planText = fullPreview.markdownSource?.text ?? fullPreview.text;
    const planTableMode = fullPreview.markdownSource?.tableMode;
    const planTextMode =
      richMessages || fullPreview.markdownSource
        ? undefined
        : fullPreview.parseMode === "HTML"
          ? ("html" as const)
          : ("plain" as const);
    const canReuseLockedPreview =
      !streamState.final &&
      !richMessages &&
      !fullPreview.richMessage &&
      typeof streamMessageId === "number" &&
      lockedFirstPreviewPage !== undefined &&
      lockedFirstPreviewPage.textMode === (planTextMode === "plain" ? "plain" : "markdown") &&
      lockedFirstPreviewPage.tableMode === planTableMode &&
      planText.startsWith(lockedFirstPreviewPage.prefix) &&
      (lockedFirstPreviewPage.textMode === "plain" ||
        (!planText.slice(lockedFirstPreviewPage.prefix.length).includes("]:") &&
          (lockedFirstPreviewPage.allowBlankLineTail ||
            !/\n[ \t]*\r?\n/.test(planText.slice(lockedFirstPreviewPage.prefix.length)))));
    if (streamState.final) {
      lockedFirstPreviewPage = undefined;
      rejectedLockPrefix = undefined;
    }
    const planPages = (textToPlan: string) =>
      planTelegramTextDeliveryPages({
        text: textToPlan,
        maxChars,
        richMessages,
        richMessage: fullPreview.richMessage,
        tableMode: planTableMode,
        ...(planTextMode ? { textMode: planTextMode } : {}),
      });
    const pages = canReuseLockedPreview
      ? [lockedFirstPreviewPage!.firstPage]
      : streamState.final && finalPagePlan
        ? finalPagePlan.pages
        : planPages(planText);
    const firstPage = pages[0];
    if (!firstPage) {
      return false;
    }
    if (!streamState.final) {
      finalPagePlan = undefined;
      const target = previewTarget;
      const sent = await sendOrEditPlannedPage(firstPage, fullPreview);
      if (!sent && target !== previewTarget) {
        return true;
      }
      if (sent) {
        const hasMultiplePages = canReuseLockedPreview || pages.length > 1;
        lastDeliveredText = hasMultiplePages ? firstPage.plainText.trimEnd() : trimmed;
        if (
          !canReuseLockedPreview &&
          !richMessages &&
          !fullPreview.richMessage &&
          typeof streamMessageId === "number" &&
          pages.length > 1 &&
          pages[1]!.plainText.trim().length > 0 &&
          planTextMode !== "html"
        ) {
          if (planTextMode === "plain") {
            lockedFirstPreviewPage = {
              prefix: planText,
              firstPage,
              tableMode: planTableMode,
              textMode: "plain",
              allowBlankLineTail: true,
            };
          } else {
            const candidate = findSafeMarkdownLockBoundary(planText);
            if (candidate) {
              const prefix = planText.slice(0, candidate.boundary);
              if (prefix !== rejectedLockPrefix) {
                const prefixPages = planPages(prefix);
                if (
                  prefixPages.length > 1 &&
                  prefixPages[1]!.plainText.trim().length > 0 &&
                  prefixPages[0]!.sourceText === firstPage.sourceText
                ) {
                  lockedFirstPreviewPage = {
                    prefix,
                    firstPage,
                    tableMode: planTableMode,
                    textMode: "markdown",
                    allowBlankLineTail: candidate.allowBlankLineTail,
                  };
                  rejectedLockPrefix = undefined;
                } else {
                  rejectedLockPrefix = prefix;
                }
              }
            }
          }
        }
      }
      return sent;
    }

    const activePlan = (finalPagePlan ??= { pages, nextPageIndex: 0 });
    for (let index = activePlan.nextPageIndex; index < pages.length; index += 1) {
      const exactRemainingPage = resolveExactRemainingPage(activePlan);
      const page = exactRemainingPage ?? pages[index]!;
      if (index > 0 && typeof streamMessageId === "number") {
        retainCurrentPage();
        resetStreamToNewMessage("page");
      }
      if (!(await sendOrEditPlannedPage(page, fullPreview))) {
        return false;
      }
      if (finalPagePlan !== activePlan) {
        return true;
      }
      activePlan.nextPageIndex = exactRemainingPage ? pages.length : index + 1;
      if (exactRemainingPage) {
        break;
      }
    }
    finalPagePlan = undefined;
    lastDeliveredText = trimmed;
    return true;
  };

  const {
    loop,
    update: updateDraft,
    stopForClear,
  } = createFinalizableDraftStreamControlsForState({
    throttleMs,
    state: streamState,
    sendOrEditStreamMessage,
  });

  const throwTerminalDeliveryError = () => {
    if (terminalDeliveryError !== undefined) {
      throw terminalDeliveryError;
    }
  };
  const waitForInFlight = async () => {
    await loop.waitForInFlight();
    throwTerminalDeliveryError();
  };
  const flush = async () => {
    await waitForInFlight();
    if (!streamState.stopped) {
      await loop.flush();
    }
    throwTerminalDeliveryError();
  };

  const requestDraftUpdate = (
    update: TelegramDraftUpdate,
    preview?: TelegramDraftPreview,
    onPlatformSendDispatch?: () => Promise<void>,
    assertPlatformSendAuthorized?: () => void,
  ) => {
    if (streamState.stopped || streamState.final) {
      return;
    }
    if (typeof update === "string") {
      lastRequestedPreview = preview;
      lastRequestedText = update;
      pendingPlatformSendDispatch = onPlatformSendDispatch;
    }
    pendingPlatformSendAuthorization = assertPlatformSendAuthorized;
    requestedUpdates += 1;
    updateDraft(update);
  };

  const stop = async () => {
    streamState.final = true;
    endPreviewWork();
    loop.resetThrottleWindow();
    await loop.waitForInFlight();
    endPreviewWork();
    throwTerminalDeliveryError();
    if (streamState.stopped) {
      return;
    }
    await flush();
    if (streamState.stopped) {
      return;
    }
    const finalText = lastRequestedText.trimEnd();
    if (finalText && finalText !== lastDeliveredText.trimEnd()) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const sent = await sendOrEditStreamMessage(finalText);
        throwTerminalDeliveryError();
        if (sent) {
          loop.resetPending();
          break;
        }
        if (!finalPagePlan || streamState.stopped) {
          break;
        }
      }
    }
    streamState.final = true;
    await removeStopButton();
    observeCurrentProviderMessage();
    await Promise.all(pendingProviderObservations);
    pendingPlatformSendDispatch = undefined;
    pendingPlatformSendAuthorization = undefined;
  };

  const remainingFinalContent = (): TelegramDraftMessageSnapshot | undefined => {
    const plan = finalPagePlan;
    if (!plan || plan.nextPageIndex <= 0 || plan.nextPageIndex >= plan.pages.length) {
      return undefined;
    }
    const pages = plan.pages.slice(plan.nextPageIndex);
    const exactRemainingPage = resolveExactRemainingPage(plan);
    const exactSourceSuffix = exactRemainingPage?.sourceText;
    const sourceText =
      exactSourceSuffix ||
      pages
        .map((page) =>
          page.sourceTextMode === "html" ? page.sourceText : escapeTelegramHtml(page.plainText),
        )
        .join("");
    return {
      text: exactRemainingPage?.plainText ?? pages.map((page) => page.plainText).join(""),
      sourceText,
      sourceTextMode: "html",
    };
  };

  const resetStreamToNewMessage = (mode: "page" | "retain" | "replace") => {
    const continueFinalPagination = mode === "page";
    if (mode === "retain") {
      void removeStopButton();
      observeCurrentProviderMessage();
    }
    stopButtonShown = false;
    streamState.stopped = false;
    streamState.final = continueFinalPagination;
    messageSendAttempted = false;
    streamMessageId = undefined;
    streamMessageSnapshot = undefined;
    streamProviderMessage = undefined;
    streamVisibleSinceMs = undefined;
    lastSentPreviewKey = "";
    lockedFirstPreviewPage = undefined;
    rejectedLockPrefix = undefined;
    if (!continueFinalPagination) {
      previewTarget = {};
      endPreviewWork();
      finalPagePlan = undefined;
      lastRequestedText = "";
      lastDeliveredText = "";
      loop.resetPending();
      lastRequestedPreview = undefined;
      pendingPlatformSendAuthorization = undefined;
      requestedUpdates += 1;
    }
    loop.resetThrottleWindow();
  };

  const failedPreviewDeletes = new Set<number>();
  const scheduleDetachedDelete = (
    messageId: number,
    visibleSince: number | undefined,
    minDelayMs = 0,
  ) => {
    liveTelegramStopButtons.delete(stopButtonKey(messageId));
    const runDelete = async (retry: boolean) => {
      try {
        if (!(await params.api.deleteMessage(chatId, messageId))) {
          throw new Error("deletion not confirmed");
        }
      } catch (err) {
        if (!isTelegramMessageAlreadyDeletedError(err)) {
          params.warn?.(
            `telegram stream preview cleanup failed (chat=${chatId}, message=${messageId}): ${formatErrorMessage(err)}`,
          );
          const rateLimited = isTelegramRateLimitError(err);
          if (!rateLimited && isTelegramClientRejection(err)) {
            return;
          }
          if (retry && !rateLimited) {
            setTimeout(() => void runDelete(false), MIN_PREVIEW_DWELL_MS);
          } else {
            failedPreviewDeletes.add(messageId);
          }
          return;
        }
      }
      if (replyTargetState.kind === "retained" && replyTargetState.messageId === messageId) {
        replyTargetState = { kind: "available" };
      }
    };
    const elapsedMs =
      typeof visibleSince === "number" ? Date.now() - visibleSince : MIN_PREVIEW_DWELL_MS;
    const remainingDwellMs = Math.max(0, MIN_PREVIEW_DWELL_MS - elapsedMs);
    const delayMs = Math.max(remainingDwellMs, minDelayMs);
    if (delayMs <= 0) {
      void runDelete(true);
    } else {
      setTimeout(() => {
        void runDelete(true);
      }, delayMs);
    }
  };

  const retireSupersededPreviews = () => {
    const previews = supersededPreviews;
    supersededPreviews = [];
    for (const { messageId, visibleSinceMs } of previews) {
      scheduleDetachedDelete(messageId, visibleSinceMs, REPOSITION_DELETE_DELAY_MS);
    }
  };
  const retireWhenReplaced = (messageId: number, visibleSinceMs: number | undefined) => {
    supersededPreviews.push({ messageId, visibleSinceMs });
    if (typeof streamMessageId === "number") {
      retireSupersededPreviews();
    }
  };

  const clear = async () => {
    endPreviewWork();
    const retryIds = [...failedPreviewDeletes];
    failedPreviewDeletes.clear();
    for (const messageId of retryIds) {
      scheduleDetachedDelete(messageId, undefined);
    }
    retireSupersededPreviews();
    const visibleSince = streamVisibleSinceMs;
    const messageId = await takeMessageIdAfterStop({
      stopForClear: async () => {
        await stopForClear();
        endPreviewWork();
      },
      readMessageId: () => streamMessageId,
      clearMessageId: () => {
        streamMessageId = undefined;
        streamMessageSnapshot = undefined;
        streamProviderMessage = undefined;
      },
    });
    retireSupersededPreviews();
    if (typeof messageId === "number" && Number.isFinite(messageId)) {
      scheduleDetachedDelete(messageId, visibleSince);
    }
    await Promise.all(pendingProviderObservations);
  };

  const REPOSITION_DELETE_DELAY_MS = 1_500;
  const rotateToNewMessageDeferringDelete = (): void => {
    const supersededMessageId = streamMessageId;
    const supersededVisibleSince = streamVisibleSinceMs;
    resetStreamToNewMessage("replace");
    if (typeof supersededMessageId === "number" && Number.isFinite(supersededMessageId)) {
      retireWhenReplaced(supersededMessageId, supersededVisibleSince);
    }
  };

  return {
    update: (
      text: string,
      options?: {
        onPlatformSendDispatch?: () => Promise<void>;
        assertPlatformSendAuthorized?: () => void;
      },
    ) =>
      requestDraftUpdate(
        text,
        undefined,
        options?.onPlatformSendDispatch,
        options?.assertPlatformSendAuthorized,
      ),
    updateLazy: (resolveText: () => string | undefined) => requestDraftUpdate({ resolveText }),
    updatePreview: (preview: TelegramDraftPreview, assertPlatformSendAuthorized?: () => void) => {
      const text = preview.text.trimEnd();
      if (!text) {
        return;
      }
      requestDraftUpdate(text, { ...preview, text }, undefined, assertPlatformSendAuthorized);
    },
    flush,
    waitForInFlight,
    messageId: () => streamMessageId,
    lastDeliveredText: () => lastDeliveredText,
    isStopped: () => streamState.stopped,
    currentMessageSnapshot: (): TelegramDraftMessageSnapshot | undefined => {
      const ownsReplyTarget =
        !consumesReplyTarget ||
        (replyTargetState.kind === "retained" && replyTargetState.messageId === streamMessageId);
      return streamMessageSnapshot && ownsReplyTarget && replyToMessageId !== undefined
        ? { ...streamMessageSnapshot, replyToMessageId }
        : streamMessageSnapshot;
    },
    clear,
    stop,
    discard: async () => {
      endPreviewWork();
      await stopForClear();
      endPreviewWork();
      observeCurrentProviderMessage();
      await Promise.all(pendingProviderObservations);
    },
    removeStopButton: async () => {
      await removeStopButton();
      if (params.stopButtonAccountId !== undefined) {
        await Promise.all(supersededPreviews.map(({ messageId }) => clearStopKeyboard(messageId)));
      }
    },
    markButtonsReplaced: () => {
      setStopButtonShown(false);
    },
    remainingFinalContent,
    hasConsumedReplyTarget: () => replyTargetState.kind !== "available",
    forceNewMessage: () => resetStreamToNewMessage("retain"),
    rotateToNewMessageDeferringDelete,
    sendMayHaveLanded: (text: string) =>
      messageSendAttempted &&
      typeof streamMessageId !== "number" &&
      attemptedText === text.trimEnd(),
  };
}
