import type { Api } from "grammy";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramBotInfo } from "./bot-info.js";
import { runWithTelegramUpdateProcessingFrame } from "./bot-processing-outcome.js";
import { startTelegramCallbackQueryAnswer } from "./callback-query-answer-state.js";
import { TELEGRAM_STOP_CALLBACK_DATA } from "./native-command-callback-data.js";
import { createTelegramDeadLetterNotice } from "./telegram-ingress-dead-letter.js";
import {
  createTelegramIngressMonitor,
  resolveTelegramAdoptionStallTimeoutMs,
} from "./telegram-ingress-drain.js";
import { openTelegramIngressQueue } from "./telegram-ingress-spool.js";
import { readTelegramWidgetQueryId, telegramWidgetApi } from "./widgets/widget-bot-api.js";

type TelegramSpooledBot = {
  nativeCommandNames?: ReadonlyMap<string, string>;
  handleUpdate: (update: never) => Promise<void>;
  api: {
    answerCallbackQuery: (callbackQueryId: string) => Promise<unknown>;
    sendMessage: (
      chatId: number,
      text: string,
      other?: Record<string, unknown>,
      signal?: Parameters<Api["sendMessage"]>[3],
    ) => Promise<unknown>;
    raw: object;
  };
};

type CreateTelegramTransportIngressMonitorParams = {
  stateDir?: string;
  bot: TelegramSpooledBot;
  accountId: string;
  botInfo?: TelegramBotInfo;
  adoptionStallTimeoutMs?: number;
  pollIntervalMs?: number;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  abortSignal?: AbortSignal;
};

export function createTelegramTransportIngressMonitor(
  params: CreateTelegramTransportIngressMonitorParams,
) {
  const queue = openTelegramIngressQueue(params);
  const adoptionStallTimeoutMs = resolveTelegramAdoptionStallTimeoutMs({
    configured: params.adoptionStallTimeoutMs,
    env: process.env,
  });
  return createTelegramIngressMonitor({
    queue,
    getConfig: getRuntimeConfig,
    accountId: params.accountId,
    botInfo: params.botInfo,
    nativeCommandNames: params.bot.nativeCommandNames,
    adoptionStallTimeoutMs,
    ...(params.pollIntervalMs === undefined ? {} : { pollIntervalMs: params.pollIntervalMs }),
    ...(params.onLog ? { onLog: params.onLog } : {}),
    ...(params.onError ? { onError: params.onError } : {}),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    onDeadLetter: createTelegramDeadLetterNotice({
      api: params.bot.api,
      accountId: params.accountId,
      ...(params.botInfo?.username ? { botUsername: params.botInfo.username } : {}),
      getConfig: getRuntimeConfig,
      ...(params.onLog ? { onLog: params.onLog } : {}),
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    }),
    onDurableAdmission: (update, context) => {
      const widgetQueryId = readTelegramWidgetQueryId(update);
      if (widgetQueryId && context.isNew) {
        void telegramWidgetApi(params.bot.api)
          .answerWidgetQuery({ widget_query_id: widgetQueryId })
          .catch((error: unknown) => params.onError?.(error));
        return;
      }
      const callbackQuery = isRecord(update) ? update.callback_query : undefined;
      if (!isRecord(callbackQuery) || callbackQuery.data === TELEGRAM_STOP_CALLBACK_DATA) {
        return;
      }
      const callbackQueryId = callbackQuery.id;
      if (typeof callbackQueryId !== "string" || callbackQueryId.trim().length === 0) {
        return;
      }
      void startTelegramCallbackQueryAnswer(params.bot, callbackQueryId, context.isNew);
    },
    dispatch: async (update) => {
      const { result } = await runWithTelegramUpdateProcessingFrame(async () => {
        await params.bot.handleUpdate(update as never);
      });
      return result;
    },
  });
}
