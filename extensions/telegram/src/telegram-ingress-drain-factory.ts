import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramBotInfo } from "./bot-info.js";
import {
  runWithTelegramSpooledReplayUpdate,
  runWithTelegramUpdateProcessingFrame,
} from "./bot-processing-outcome.js";
import { startTelegramCallbackQueryAnswer } from "./callback-query-answer-state.js";
import { TELEGRAM_STOP_CALLBACK_DATA } from "./native-command-callback-data.js";
import {
  createTelegramIngressMonitor,
  resolveTelegramAdoptionStallTimeoutMs,
} from "./telegram-ingress-drain.js";
import { openTelegramIngressQueue } from "./telegram-ingress-spool.js";
import { isTelegramStopUpdate } from "./telegram-ingress-supersede.js";
import { readTelegramWidgetQueryId, telegramWidgetApi } from "./widgets/widget-bot-api.js";

type TelegramSpooledBot = {
  nativeCommandNames?: ReadonlyMap<string, string>;
  handleUpdate: (update: never) => Promise<void>;
  api: {
    answerCallbackQuery: (callbackQueryId: string) => Promise<unknown>;
    raw: object;
  };
};

type CreateTelegramTransportIngressMonitorParams = {
  cfg?: OpenClawConfig;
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
    cfg: params.cfg,
    env: process.env,
  });
  const dispatch = async (update: unknown) => {
    const { result } = await runWithTelegramUpdateProcessingFrame(async () => {
      await params.bot.handleUpdate(update as never);
    });
    return result;
  };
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
    onAdmissionFailure: (update) => {
      const identity = {
        botUsername: params.botInfo?.username,
        nativeCommandNames: params.bot.nativeCommandNames,
      };
      if (isTelegramStopUpdate(update, identity)) {
        void runWithTelegramSpooledReplayUpdate(update, () => dispatch(update)).catch(
          (error: unknown) => params.onError?.(error),
        );
      }
    },
    dispatch,
  });
}
