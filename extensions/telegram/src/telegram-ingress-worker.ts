import { AsyncLocalStorage } from "node:async_hooks";
import type { OpenClawConfig, TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createCpuTrackedWorker,
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { resolveDebugProxySettings } from "openclaw/plugin-sdk/proxy-capture";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { TELEGRAM_INGRESS_WORKER_RUNTIME_MARKER } from "./telegram-ingress-worker.protocol.js";

export type TelegramIngressWorkerMessage =
  | {
      type: "poll-start";
      requestTimeoutMs: number;
      offset: number | null;
      startedAt: number;
    }
  | {
      type: "poll-success";
      offset: number | null;
      count: number;
      finishedAt: number;
    }
  | {
      type: "poll-error";
      message: string;
      errorCode?: number;
      retryAfterMs?: number;
      finishedAt: number;
    }
  | {
      type: "spooled";
      updateId: number;
      queued: number;
    }
  | {
      type: "updates";
      requestId: string;
      updates: unknown[];
      queued: number;
    };

export type TelegramIngressWorkerCommand =
  | {
      type: "stop";
    }
  | {
      type: "spool-ack";
      requestId: string;
      result:
        | {
            ok: true;
            updateId: number;
          }
        | {
            ok: false;
            message: string;
          };
    };

export type TelegramIngressWorkerOptions = {
  token: string;
  accountId: string;
  initialUpdateId: number | null;
  apiRoot?: string;
  timeoutSeconds?: number;
  timeoutConfig?: Pick<OpenClawConfig, "timeouts">;
  network?: TelegramNetworkConfig;
  proxy?: string;
  debugProxyCapture?: boolean;
};

type TelegramIngressWorkerHandle = {
  onMessage?: (message: TelegramIngressWorkerMessage) => void;
  ackSpooledUpdate?(
    requestId: string,
    result: Extract<TelegramIngressWorkerCommand, { type: "spool-ack" }>["result"],
  ): void;
  stop(): Promise<void>;
  task(): Promise<void>;
};

export type TelegramIngressWorkerFactory = (
  options: TelegramIngressWorkerOptions,
) => TelegramIngressWorkerHandle;

export const createTelegramIngressWorker: TelegramIngressWorkerFactory = (options) => {
  const workerUrl = resolveRuntimeWorkerUrl(
    createPluginRuntimeProcessEntrypoint("telegramIngress", import.meta.url),
  );
  const worker = createCpuTrackedWorker(workerUrl, {
    execArgv: resolveRuntimeWorkerArgv(workerUrl).slice(0, -1),
    workerData: {
      ...options,
      debugProxyCapture: resolveDebugProxySettings().enabled,
      runtime: TELEGRAM_INGRESS_WORKER_RUNTIME_MARKER,
    },
  });
  const taskPromise = new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Telegram ingress worker exited with code ${code}`));
    });
  });
  worker.on(
    "message",
    AsyncLocalStorage.bind((message: TelegramIngressWorkerMessage) => {
      handle.onMessage?.(message);
    }),
  );

  const handle: TelegramIngressWorkerHandle = {
    ackSpooledUpdate(requestId, result) {
      try {
        worker.postMessage(
          {
            type: "spool-ack",
            requestId,
            result,
          } satisfies TelegramIngressWorkerCommand,
          [],
        );
      } catch {}
    },
    async stop() {
      await raceWithTimeout(
        () => {
          worker.postMessage({ type: "stop" } satisfies TelegramIngressWorkerCommand, []);
          return taskPromise.catch(() => undefined);
        },
        resolveTimeoutMs("plugin.telegram.ingress-worker-stop", 2_000, options.timeoutConfig),
        () => worker.terminate().then(() => undefined),
        { ref: false },
      );
    },
    task() {
      return taskPromise;
    },
  };
  return handle;
};
