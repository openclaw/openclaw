import { afterEach, describe, expect, it, vi } from "vitest";
import * as telegramTransport from "./fetch-transport.js";
import type {
  TelegramIngressWorkerCommand,
  TelegramIngressWorkerMessage,
} from "./telegram-ingress-worker.js";
import { runTelegramIngressWorkerRuntime } from "./telegram-ingress-worker.runtime.js";

type RuntimePort = Parameters<typeof runTelegramIngressWorkerRuntime>[0]["port"];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("telegram ingress worker request deadline", () => {
  it.each([
    { configured: undefined, expected: 45_000 },
    { configured: 12_000, expected: 12_000 },
    { configured: 62_000, expected: 62_000 },
    { configured: 180_000, expected: 180_000 },
    { configured: 0, expected: 45_000 },
    { configured: 2_147_483_648, expected: 45_000 },
  ])(
    "aborts a stalled response body at $expected ms (configured: $configured)",
    async ({ configured, expected }) => {
      vi.useFakeTimers();
      const messages: TelegramIngressWorkerMessage[] = [];
      const listeners = new Set<(message: TelegramIngressWorkerCommand) => void>();
      let requestSignal: AbortSignal | undefined;
      const sendCommand = (message: TelegramIngressWorkerCommand) => {
        for (const listener of listeners) {
          listener(message);
        }
      };
      const port: RuntimePort = {
        postMessage(message) {
          messages.push(message);
          if (message.type === "poll-error") {
            sendCommand({ type: "stop" });
          }
        },
        onMessage(listener) {
          listeners.add(listener);
        },
        close() {},
      };
      const fetchImpl: typeof fetch = async (_url, init) => {
        requestSignal = init?.signal ?? undefined;
        const signal = requestSignal;
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener("abort", () => controller.error(signal.reason), {
                once: true,
              });
            },
          }),
          { status: 200 },
        );
      };
      vi.spyOn(telegramTransport, "createTelegramTransport").mockReturnValue({
        fetch: fetchImpl,
        sourceFetch: fetchImpl,
        close: async () => {},
      });
      const done = runTelegramIngressWorkerRuntime({
        options: {
          token: "test-auth-token",
          accountId: "acct",
          initialUpdateId: null,
          apiRoot: "https://api.telegram.test",
          timeoutConfig:
            configured === undefined
              ? undefined
              : { timeouts: { "plugin.telegram.get-updates-request": configured } },
        },
        port,
      });

      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(requestSignal?.aborted).toBe(false);
      expect(messages.some((message) => message.type === "poll-error")).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await done;

      expect(requestSignal?.aborted).toBe(true);
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "poll-error",
          message: "Telegram getUpdates timed out",
        }),
      );
    },
  );
});
