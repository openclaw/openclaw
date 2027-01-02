import type { Update } from "grammy/types";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { isTelegramSpooledReplayUpdate } from "./bot-processing-outcome.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { TELEGRAM_STOP_CALLBACK_DATA } from "./native-command-callback-data.js";
import { installTelegramIngressQueueRuntime } from "./runtime-state.test-support.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import { createTelegramTransportIngressMonitor } from "./telegram-ingress-drain-factory.js";
import * as spool from "./telegram-ingress-spool.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
  clearTelegramRuntimeForTest();
});

const chat = { id: 7, type: "private" as const, first_name: "Ada" };
const from = { id: 7, is_bot: false, first_name: "Ada" };
const message = (update_id: number, text: string, extra: object = {}) =>
  ({
    update_id,
    message: { message_id: update_id, date: 1, chat, from, text, ...extra },
  }) as Update;
const button = (update_id: number, data: string) =>
  ({
    update_id,
    callback_query: { id: String(update_id), from, chat_instance: "1", data },
  }) as Update;

it("runs only Stop right away when updates can't be saved", async () => {
  const stateDir = dirs.make("telegram-unsaved-stop-");
  installTelegramIngressQueueRuntime(() => stateDir);
  const diskFull = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
  const open = spool.openTelegramIngressQueue;
  vi.spyOn(spool, "openTelegramIngressQueue").mockImplementation((params) => ({
    ...open(params),
    enqueueBatch: async () => {
      throw diskFull;
    },
  }));
  const canBeDeliveredAgain: boolean[] = [];
  const handleUpdate = vi.fn(async (update: Update) => {
    canBeDeliveredAgain.push(isTelegramSpooledReplayUpdate(update));
  });
  const monitor = createTelegramTransportIngressMonitor({
    accountId: "default",
    stateDir,
    bot: { handleUpdate, api: {} } as never,
    botInfo: telegramBotInfoForTest,
  });
  const stop = message(2, "/stop");
  const stopButton = button(3, TELEGRAM_STOP_CALLBACK_DATA);
  monitor.start();
  try {
    await expect(
      monitor.admitBatch([
        message(1, "hello"),
        stop,
        stopButton,
        button(4, "other"),
        message(5, "/stop", {
          forward_origin: { type: "hidden_user", sender_user_name: "Bo", date: 1 },
        }),
        message(6, "/stop@someone_else_bot"),
        message(7, TELEGRAM_STOP_CALLBACK_DATA),
      ]),
    ).rejects.toBe(diskFull);
  } finally {
    await monitor.stop();
  }
  expect(handleUpdate.mock.calls).toEqual([[stop], [stopButton]]);
  expect(canBeDeliveredAgain).toEqual([true, true]);
});
