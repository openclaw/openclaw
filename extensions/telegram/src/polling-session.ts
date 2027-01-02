import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { formatDurationPrecise, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { createTelegramBot } from "./bot.js";
import type { TelegramTransport } from "./fetch.js";
import { isRecoverableTelegramNetworkError } from "./network-errors.js";
import { TelegramPollingLivenessTracker } from "./polling-liveness.js";
import {
  createTelegramRestartBackoffState,
  resetTelegramRestartBackoffState,
  resolveTelegramRestartDelayMs,
} from "./polling-session-restart-policy.js";
import { TelegramPollingTransportState } from "./polling-transport-state.js";
import { createTelegramTransportIngressMonitor } from "./telegram-ingress-drain-factory.js";
import { resolveTelegramUpdateId } from "./telegram-ingress-spool.js";
import {
  createTelegramIngressWorker,
  type TelegramIngressWorkerFactory,
} from "./telegram-ingress-worker.js";
import { createTelegramStatusPublisher } from "./transport-status.js";

const TELEGRAM_GET_UPDATES_CONFLICT_HINT =
  " Another OpenClaw gateway, script, or Telegram poller may be using this bot token; stop the duplicate poller or switch this account to webhook mode.";

const DEFAULT_POLL_STALL_THRESHOLD_MS = 120_000;
const MIN_POLL_STALL_THRESHOLD_MS = 30_000;
const TELEGRAM_DELIVERY_DRAIN_INTERVAL_MS = 5_000;
const MAX_POLL_STALL_THRESHOLD_MS = 600_000;
const POLL_WATCHDOG_INTERVAL_MS = 30_000;

function normalizeTelegramAccountId(accountId?: string | null): string {
  return accountId?.trim() || "default";
}

type TelegramBot = Awaited<ReturnType<typeof createTelegramBot>>;

const resolvePollingStallOverrideMs = (opts: TelegramPollingSessionOpts): number | undefined => {
  const value =
    typeof opts.stallThresholdMs === "number" && Number.isFinite(opts.stallThresholdMs)
      ? opts.stallThresholdMs
      : resolveTimeoutMs("plugin.telegram.polling-stall", 0, opts.config) || undefined;
  if (value === undefined) {
    return undefined;
  }
  return Math.min(
    MAX_POLL_STALL_THRESHOLD_MS,
    Math.max(MIN_POLL_STALL_THRESHOLD_MS, Math.floor(value)),
  );
};

type TelegramPollingSessionOpts = {
  token: string;
  config: NonNullable<Parameters<typeof createTelegramBot>[0]["config"]>;
  accountId: string;
  ownerAgentId?: string;
  runtime: Parameters<typeof createTelegramBot>[0]["runtime"];
  buildContext: Parameters<typeof createTelegramBot>[0]["buildContext"];
  dispatchReplyFromConfig?: Parameters<typeof createTelegramBot>[0]["dispatchReplyFromConfig"];
  proxyFetch: Parameters<typeof createTelegramBot>[0]["proxyFetch"];
  botInfo?: Parameters<typeof createTelegramBot>[0]["botInfo"];
  abortSignal?: AbortSignal;
  getCommittedUpdateId: () => number | null;
  persistUpdateId: (updateId: number) => void | Promise<void>;
  log: (line: string) => void;
  telegramTransport?: TelegramTransport;
  createTelegramTransport?: () => TelegramTransport;
  stallThresholdMs?: number;
  setStatus?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
  ingress: {
    apiRoot?: string;
    timeoutSeconds?: number;
    proxy?: string;
    network?: TelegramNetworkConfig;
    stateDir?: string;
    createWorker?: TelegramIngressWorkerFactory;
    drainIntervalMs?: number;
    spooledUpdateHandlerTimeoutMs?: number;
  };
};

export class TelegramPollingSession {
  #restartBackoffState = createTelegramRestartBackoffState();
  #webhookCleared = false;
  #transportState: TelegramPollingTransportState;
  #status: ReturnType<typeof createTelegramStatusPublisher>;
  #stallOverrideMs: number | undefined;
  #deliveryDrainInFlight = false;
  #nextDeliveryDrainAt = 0;

  constructor(private readonly opts: TelegramPollingSessionOpts) {
    this.#transportState = new TelegramPollingTransportState({
      log: opts.log,
      initialTransport: opts.telegramTransport,
      createTelegramTransport: opts.createTelegramTransport,
    });
    this.#status = createTelegramStatusPublisher("polling", opts.setStatus);
    this.#stallOverrideMs = resolvePollingStallOverrideMs(opts);
  }

  #stopGraceMs() {
    return resolveTimeoutMs("plugin.telegram.polling-stop", 15_000, this.opts.config);
  }

  async #waitForGracefulStop(stop: () => Promise<void>) {
    await raceWithTimeout(stop(), this.#stopGraceMs(), () => undefined, { ref: false });
  }

  async runUntilAbort(): Promise<void> {
    this.#status.noteStart();
    try {
      while (!this.opts.abortSignal?.aborted) {
        const cycleAbortController = new AbortController();
        const bot = await this.#createPollingBot(cycleAbortController);
        if (!bot) {
          continue;
        }

        try {
          if ((await this.#ensureWebhookCleanup(bot)) === "exit") {
            return;
          }

          const state = await this.#runPollingCycle(bot, cycleAbortController);
          if (state === "exit") {
            return;
          }
        } finally {
          cycleAbortController.abort();
          await this.#waitForGracefulStop(() =>
            Promise.resolve(bot.stop())
              .then(() => undefined)
              .catch(() => undefined),
          );
        }
      }
    } finally {
      await this.#transportState.dispose();
      this.#status.noteStop();
    }
  }

  async #waitBeforeRestart(
    buildLine: (delay: string) => string,
    opts: { stopTimedOut?: boolean } = {},
  ): Promise<"continue" | "exit"> {
    const { delayMs, stopTimeoutSuffix } = resolveTelegramRestartDelayMs(
      this.#restartBackoffState,
      opts,
    );
    const delay = formatDurationPrecise(delayMs);
    this.opts.log(`${buildLine(delay)}${stopTimeoutSuffix}`);
    this.#status.noteRecovery();
    try {
      await sleepWithAbort(delayMs, this.opts.abortSignal);
    } catch (sleepErr) {
      if (this.opts.abortSignal?.aborted) {
        return "exit";
      }
      throw sleepErr;
    }
    return "continue";
  }

  async #waitBeforeRetryOnRecoverableSetupError(
    err: unknown,
    logPrefix: string,
  ): Promise<"continue" | "exit"> {
    if (this.opts.abortSignal?.aborted) {
      return "exit";
    }
    if (!isRecoverableTelegramNetworkError(err)) {
      throw err;
    }
    return this.#waitBeforeRestart(
      (delay) => `${logPrefix}: ${formatErrorMessage(err)}; retrying in ${delay}.`,
    );
  }

  #maybeDrainPendingDeliveries(finishedAt: number) {
    if (finishedAt < this.#nextDeliveryDrainAt) {
      return;
    }
    this.#nextDeliveryDrainAt = finishedAt + TELEGRAM_DELIVERY_DRAIN_INTERVAL_MS;
    if (this.#deliveryDrainInFlight) {
      return;
    }
    this.#deliveryDrainInFlight = true;
    const accountId = normalizeTelegramAccountId(this.opts.accountId);
    const cfg = this.opts.config;
    void drainPendingDeliveries({
      drainKey: `telegram:${accountId}`,
      logLabel: "Telegram reconnect drain",
      cfg,
      log: {
        info: (message) => this.opts.log(`[telegram][diag] ${message}`),
        warn: (message) => this.opts.log(`[telegram] ${message}`),
        error: (message) => this.opts.log(`[telegram] ${message}`),
      },
      selectEntry: (entry) => ({
        match:
          entry.channel === "telegram" && normalizeTelegramAccountId(entry.accountId) === accountId,
        bypassBackoff: false,
      }),
    })
      .catch((err: unknown) => {
        this.opts.log(`[telegram] reconnect delivery drain failed: ${formatErrorMessage(err)}`);
      })
      .finally(() => {
        this.#deliveryDrainInFlight = false;
      });
  }

  async #createPollingBot(cycleAbortController: AbortController): Promise<TelegramBot | undefined> {
    const cycleAbortSignal = this.opts.abortSignal
      ? AbortSignal.any([this.opts.abortSignal, cycleAbortController.signal])
      : cycleAbortController.signal;
    const telegramTransport = this.#transportState.acquireForNextCycle();
    const committedUpdateId = this.opts.getCommittedUpdateId();
    const updateOffset = {
      lastUpdateId: null,
      persistenceFloorUpdateId: committedUpdateId,
    };
    try {
      return await createTelegramBot({
        token: this.opts.token,
        runtime: this.opts.runtime,
        buildContext: this.opts.buildContext,
        dispatchReplyFromConfig: this.opts.dispatchReplyFromConfig,
        proxyFetch: this.opts.proxyFetch,
        config: this.opts.config,
        accountId: this.opts.accountId,
        ownerAgentId: this.opts.ownerAgentId,
        botInfo: this.opts.botInfo,
        ...(this.opts.abortSignal ? { fetchAbortSignal: this.opts.abortSignal } : {}),
        ...(this.opts.abortSignal ? { accountAbortSignal: this.opts.abortSignal } : {}),
        mediaAbortSignal: cycleAbortSignal,
        updateOffset,
        telegramTransport,
      });
    } catch (err) {
      await this.#waitBeforeRetryOnRecoverableSetupError(err, "Telegram setup network error");
      return undefined;
    }
  }

  async #ensureWebhookCleanup(bot: TelegramBot): Promise<"ready" | "exit"> {
    if (this.#webhookCleared) {
      return "ready";
    }
    try {
      await withTelegramApiErrorLogging({
        operation: "deleteWebhook",
        runtime: this.opts.runtime,
        fn: () => bot.api.deleteWebhook({ drop_pending_updates: false }),
      });
      this.#webhookCleared = true;
      return "ready";
    } catch (err) {
      if (isRecoverableTelegramNetworkError(err)) {
        this.opts.log(
          `[telegram] deleteWebhook failed with a recoverable network error; continuing to polling so getUpdates can confirm webhook state: ${formatErrorMessage(err)}`,
        );
        return "ready";
      }
      if (this.opts.abortSignal?.aborted) {
        return "exit";
      }
      throw err;
    }
  }

  async #runPollingCycle(
    bot: TelegramBot,
    cycleAbortController: AbortController,
  ): Promise<"continue" | "exit"> {
    const ingress = this.opts.ingress;
    const abortMedia = () => {
      cycleAbortController.abort();
    };
    try {
      // SAFETY: grammY types a legacy signal; init only uses aborted and abort event listeners.
      await bot.init(this.opts.abortSignal as Parameters<(typeof bot)["init"]>[0]);
    } catch (err) {
      abortMedia();
      return await this.#waitBeforeRetryOnRecoverableSetupError(err, "Telegram bot init failed");
    }
    if (this.opts.abortSignal?.aborted) {
      return "exit";
    }
    const botInfo = bot.botInfo;
    const drainIntervalMs = Math.max(100, Math.floor(ingress.drainIntervalMs ?? 500));
    const ingressAbortSignal = this.opts.abortSignal
      ? AbortSignal.any([cycleAbortController.signal, this.opts.abortSignal])
      : cycleAbortController.signal;
    const ingressMonitor = createTelegramTransportIngressMonitor({
      stateDir: ingress.stateDir,
      bot,
      accountId: this.opts.accountId,
      botInfo,
      cfg: this.opts.config,
      adoptionStallTimeoutMs: ingress.spooledUpdateHandlerTimeoutMs,
      pollIntervalMs: drainIntervalMs,
      ...(ingressAbortSignal ? { abortSignal: ingressAbortSignal } : {}),
      onLog: (message) => this.opts.log(message),
      onError: (error) =>
        this.opts.log(
          `[telegram][diag] isolated polling spool drain failed: ${formatErrorMessage(error)}`,
        ),
    });
    const workerFactory = ingress.createWorker ?? createTelegramIngressWorker;
    const worker = workerFactory({
      token: this.opts.token,
      accountId: this.opts.accountId,
      initialUpdateId: this.opts.getCommittedUpdateId(),
      apiRoot: ingress.apiRoot,
      timeoutSeconds: ingress.timeoutSeconds,
      timeoutConfig: { timeouts: this.opts.config.timeouts },
      network: ingress.network,
      proxy: ingress.proxy,
    });
    let stopWorkerPromise: Promise<void> | undefined;
    const stopWorker = () => {
      stopWorkerPromise ??= Promise.resolve(worker.stop())
        .then(() => undefined)
        .catch(() => undefined);
      return stopWorkerPromise;
    };
    this.opts.log(
      `[telegram][diag] isolated polling ingress started account=${this.opts.accountId}`,
    );
    const pollState: {
      startedAt: number | null;
      offset: number | null;
      outcome: string;
      error?: string;
      errorCode: number | null;
    } = {
      startedAt: null,
      offset: null,
      outcome: "not-started",
      errorCode: null,
    };
    const liveness = new TelegramPollingLivenessTracker();
    let activeRequestTimeoutMs = 0;
    let restartRequested = false;
    let stopTimedOut = false;
    let forceCycleTimer: ReturnType<typeof setTimeout> | undefined;
    const { promise: forceCyclePromise, resolve: forceCycleResolve } = createDeferred();
    worker.onMessage = (message) => {
      const ackSpooledUpdate: NonNullable<typeof worker.ackSpooledUpdate> = (requestId, result) => {
        try {
          worker.ackSpooledUpdate?.(requestId, result);
        } catch (err) {
          this.opts.log(
            `[telegram][diag] isolated polling worker ack failed: ${formatErrorMessage(err)}`,
          );
        }
      };
      if (message.type === "poll-start") {
        if (ingressAbortSignal.aborted) {
          return;
        }
        activeRequestTimeoutMs = message.requestTimeoutMs;
        this.#status.notePollRequest({
          startedAt: message.startedAt,
          deadlineAt:
            message.startedAt +
            Math.min(message.requestTimeoutMs, this.#stallOverrideMs ?? Infinity),
        });
        liveness.noteGetUpdatesStarted({ offset: message.offset }, message.startedAt);
        pollState.startedAt = message.startedAt;
        pollState.offset = message.offset;
        pollState.outcome = "started";
        delete pollState.error;
        pollState.errorCode = null;
        return;
      }
      const activeStart = activeRequestTimeoutMs ? pollState.startedAt : null;
      activeRequestTimeoutMs = 0;
      if (
        activeStart !== null &&
        message.type !== "poll-success" &&
        message.type !== "poll-error"
      ) {
        this.#status.notePollRequest(undefined);
      }
      if (message.type === "poll-success") {
        liveness.noteGetUpdatesSuccessCount(message.count, message.finishedAt);
        liveness.noteGetUpdatesFinished();
        resetTelegramRestartBackoffState(this.#restartBackoffState);
        if (!ingressAbortSignal.aborted) {
          this.#status.noteReady(message.finishedAt);
        }
        this.#maybeDrainPendingDeliveries(message.finishedAt);
        pollState.outcome = `ok:${message.count}`;
        return;
      }
      if (message.type === "poll-error") {
        this.#nextDeliveryDrainAt = 0;
        const retryAfterMs =
          message.errorCode === 429 &&
          message.retryAfterMs !== undefined &&
          Number.isFinite(message.retryAfterMs) &&
          message.retryAfterMs > 0
            ? Math.min(message.retryAfterMs, MAX_POLL_STALL_THRESHOLD_MS)
            : undefined;
        if (activeStart !== null && !ingressAbortSignal.aborted) {
          if (message.errorCode === undefined || message.errorCode >= 500) {
            this.#status.noteRecovery(message.finishedAt);
          } else if (retryAfterMs !== undefined) {
            this.#status.noteFloodWait(activeStart, message.finishedAt + retryAfterMs);
          } else {
            this.#status.notePollRequest(undefined);
          }
        }
        liveness.noteGetUpdatesError(new Error(message.message), message.finishedAt, retryAfterMs);
        liveness.noteGetUpdatesFinished();
        pollState.outcome = "error";
        pollState.error = message.message;
        pollState.errorCode = message.errorCode ?? null;
        return;
      }
      if (message.type === "updates") {
        liveness.noteGetUpdatesActivity();
        this.opts.log(
          `[telegram][diag] isolated polling worker batch received queued=${message.queued}`,
        );
        void (async () => {
          let updateId = -1;
          for (const update of message.updates) {
            const id = resolveTelegramUpdateId(update);
            if (id === null) {
              ackSpooledUpdate(message.requestId, {
                ok: false,
                message: "Telegram update missing numeric update_id.",
              });
              return;
            }
            updateId = Math.max(updateId, id);
          }
          try {
            await ingressMonitor.admitBatch(message.updates);
            this.opts.log(`[telegram][diag] isolated polling batch spooled updateId=${updateId}`);
          } catch (err: unknown) {
            this.opts.log(
              `[telegram] isolated polling batch spool failed updateId=${updateId}: ${formatErrorMessage(err)}`,
            );
            ackSpooledUpdate(message.requestId, {
              ok: false,
              message: formatErrorMessage(err),
            });
            return;
          }

          const offsetPersistence = this.opts.persistUpdateId(updateId);
          void Promise.resolve(offsetPersistence).catch((err: unknown) => {
            if (!this.opts.abortSignal?.aborted) {
              this.opts.log(
                `[telegram] isolated polling offset persist failed updateId=${updateId}: ${formatErrorMessage(err)}`,
              );
            }
          });
          this.opts.log(`[telegram][diag] isolated polling offset queued updateId=${updateId}`);
          ackSpooledUpdate(message.requestId, { ok: true, updateId });
        })();
        return;
      }
      if (message.type === "spooled") {
        liveness.noteGetUpdatesActivity();
        ingressMonitor.requestDrain();
      }
    };
    const stopOnAbort = () => {
      this.#status.notePollRequest(undefined);
      abortMedia();
      void stopWorker();
    };
    this.opts.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
    const clearForceCycleTimer = () => {
      if (!forceCycleTimer) {
        return;
      }
      clearTimeout(forceCycleTimer);
      forceCycleTimer = undefined;
    };
    const requestStopForRestart = () => {
      if (restartRequested) {
        return;
      }
      restartRequested = true;
      abortMedia();
      void stopWorker();
      if (!forceCycleTimer) {
        const graceMs = this.#stopGraceMs();
        forceCycleTimer = setTimeout(() => {
          if (this.opts.abortSignal?.aborted) {
            return;
          }
          this.opts.log(
            `[telegram] Isolated polling ingress stop timed out after ${formatDurationPrecise(graceMs)}; forcing restart cycle.`,
          );
          stopTimedOut = true;
          forceCycleResolve();
        }, graceMs);
      }
    };
    ingressMonitor.start();
    const watchdog = setInterval(() => {
      if (this.opts.abortSignal?.aborted || restartRequested) {
        return;
      }
      const stall = liveness.detectStall({
        thresholdMs: this.#stallOverrideMs ?? DEFAULT_POLL_STALL_THRESHOLD_MS,
        activeRequestTimeoutMs: this.#stallOverrideMs ?? activeRequestTimeoutMs,
      });
      if (!stall) {
        return;
      }
      this.#transportState.markDirty();
      this.opts.log(`[telegram] ${stall.message}`);
      this.#status.noteError(stall.message, "recovering");
      requestStopForRestart();
    }, POLL_WATCHDOG_INTERVAL_MS);
    watchdog.unref?.();
    try {
      try {
        await Promise.race([worker.task(), forceCyclePromise]);
        clearForceCycleTimer();
        abortMedia();
      } catch (err) {
        if (this.opts.abortSignal?.aborted) {
          return "exit";
        }
        abortMedia();
        const isConflict = pollState.errorCode === 409;
        if (isConflict) {
          this.#webhookCleared = false;
          this.#transportState.markDirty();
        } else if (
          pollState.error &&
          !isRecoverableTelegramNetworkError(new Error(pollState.error))
        ) {
          this.#status.noteError(
            pollState.error,
            pollState.errorCode === 401 || pollState.errorCode === 404 ? "blocked" : undefined,
          );
          throw new Error(pollState.error, { cause: err });
        }
        const message = isConflict
          ? `Telegram getUpdates conflict: ${pollState.error}.${TELEGRAM_GET_UPDATES_CONFLICT_HINT}`
          : formatErrorMessage(err);
        this.opts.log(`[telegram][diag] isolated polling ingress failed: ${message}`);
        this.#status.noteError(message, "recovering");
        clearForceCycleTimer();
        return await this.#waitBeforeRestart(
          (delay) => `Telegram isolated polling ingress failed; restarting in ${delay}.`,
        );
      }
      if (this.opts.abortSignal?.aborted) {
        return "exit";
      }
      if (restartRequested) {
        this.opts.log(
          `[telegram][diag] isolated polling ingress finished reason=polling stall detected ${liveness.formatDiagnosticFields()}`,
        );
        return await this.#waitBeforeRestart(
          (delay) => `Telegram isolated polling ingress restart requested; restarting in ${delay}.`,
          { stopTimedOut },
        );
      }
      const errorText = pollState.error ? ` error=${pollState.error}` : "";
      this.opts.log(
        `[telegram][diag] isolated polling ingress stopped outcome=${pollState.outcome} startedAt=${pollState.startedAt ?? "n/a"} offset=${pollState.offset ?? "n/a"}${errorText}`,
      );
      return await this.#waitBeforeRestart(
        (delay) => `Telegram isolated polling ingress stopped; restarting in ${delay}.`,
      );
    } finally {
      clearInterval(watchdog);
      clearForceCycleTimer();
      worker.onMessage = undefined;
      this.opts.abortSignal?.removeEventListener("abort", stopOnAbort);
      abortMedia();
      await stopWorker();
      await this.#waitForGracefulStop(() => ingressMonitor.stop());
      await ingressMonitor.waitForDeferredClaims();
    }
  }
}
