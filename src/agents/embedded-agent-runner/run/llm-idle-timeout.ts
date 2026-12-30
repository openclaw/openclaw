import {
  getEventStreamCompletion,
  getFirstStreamEventTimeoutMs,
  onLlmRequestActivity,
} from "@openclaw/ai/internal/runtime";
import { withProviderAcceptanceObserver } from "@openclaw/ai/transports";
import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import {
  asPositiveFiniteNumber,
  finiteSecondsToTimerSafeMilliseconds,
  clampTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { areDiagnosticsEnabledForProcess } from "../../../infra/diagnostic-events.js";
import { toErrorObject } from "../../../infra/errors.js";
import { SESSION_READ_CAPACITY_WAIT_MS } from "../../../infra/worker-task-capacity-wait.js";
import type { AssistantMessageEvent } from "../../../llm/types.js";
import { markDiagnosticRunProgress } from "../../../logging/diagnostic-run-activity.js";
import { SESSION_WATCHDOG_WARNING_MS } from "../../../sessions/session-controller.watchdog-state.js";
import type { SessionControllerWatchdogAttempt } from "../../../sessions/session-controller.watchdog.js";
import { captureAsyncWorkTracker } from "../../../shared/async-work-scope.js";
import { onToolActivity } from "../../../shared/tool-activity-heartbeat.js";
import {
  EXPLICIT_LOCAL_HOSTNAMES,
  isBareLocalProviderHostname,
  isLocalProviderHostname,
  isSelfHostedProviderId,
} from "../../model-provider-local.js";
import { recordAgentCleanupFailure } from "../../run-cleanup-timeout.js";
import { isAgentRunRestartAbortReason } from "../../run-termination.js";
import type { EmbeddedRunTrigger } from "../../run-trigger.js";
import type { StreamFn } from "../../runtime/index.js";
import type { MutableAssistantMessageEventStream } from "../../stream-compat.js";
import { createStreamIteratorWrapper } from "../../stream-iterator-wrapper.js";
import { activeFirstEventWatchdog } from "../provider-prompt-state.js";
import { abortable, createAbortableError } from "./abortable.js";
import { EMBEDDED_ABORT_SETTLE_TIMEOUT_MS } from "./attempt-subscription-cleanup.js";

const DEFAULT_LLM_IDLE_TIMEOUT_MS = 120_000;
const SELF_HOSTED_LLM_IDLE_TIMEOUT_MS = 300_000;
const CLOUD_LLM_FIRST_EVENT_TIMEOUT_MS = DEFAULT_LLM_IDLE_TIMEOUT_MS;
const LOCAL_LLM_FIRST_EVENT_TIMEOUT_MS = 300_000;
const CRON_LLM_IDLE_TIMEOUT_MS = 60_000;

function findConfiguredProviderConfig(
  cfg: OpenClawConfig | undefined,
  provider: string | undefined,
) {
  const normalizedProvider = provider?.trim().toLowerCase();
  if (!normalizedProvider) {
    return undefined;
  }
  const providers = cfg?.models?.providers;
  return (
    providers?.[normalizedProvider] || findNormalizedProviderValue(providers, normalizedProvider)
  );
}

type LlmTimeoutParams = {
  cfg?: OpenClawConfig;
  runTimeoutMs?: number;
  modelRequestTimeoutMs?: number;
  model?: { baseUrl?: string; id?: string; provider?: string };
};

function resolveRuntimeModelLocality(params?: LlmTimeoutParams) {
  const providerConfig = findConfiguredProviderConfig(params?.cfg, params?.model?.provider);
  if (providerConfig?.remote === true) {
    return { isLocalRuntimeModel: false, isSelfHostedRuntimeModel: false };
  }
  const baseUrl = params?.model?.baseUrl;
  const hostname =
    typeof baseUrl === "string" ? URL.parse(baseUrl)?.hostname.toLowerCase() : undefined;
  const notCloudModel = !isCloudModelRef(params?.model?.id);
  return {
    isLocalRuntimeModel: Boolean(hostname && isLocalProviderHostname(hostname) && notCloudModel),
    isSelfHostedRuntimeModel:
      notCloudModel &&
      (isSelfHostedProviderId(params?.model?.provider) ||
        Boolean(
          hostname &&
          (EXPLICIT_LOCAL_HOSTNAMES.has(hostname) ||
            isBareLocalProviderHostname(
              hostname,
              providerConfig?.apiKey,
              Boolean(providerConfig?.localService),
            )),
        )),
  };
}

function resolveLlmTimeoutBounds(params?: LlmTimeoutParams) {
  const runTimeoutMs = asPositiveFiniteNumber(params?.runTimeoutMs);
  const agentTimeoutMs = finiteSecondsToTimerSafeMilliseconds(
    params?.cfg?.agents?.defaults?.timeoutSeconds,
  );
  const hasExplicitRunTimeout = runTimeoutMs !== undefined;
  const boundedRunTimeoutMs =
    hasExplicitRunTimeout && runTimeoutMs < MAX_TIMER_TIMEOUT_MS ? runTimeoutMs : undefined;
  const timeoutBounds = [
    boundedRunTimeoutMs,
    hasExplicitRunTimeout ? undefined : agentTimeoutMs,
  ].filter((value): value is number => value !== undefined && value < MAX_TIMER_TIMEOUT_MS);
  return { boundedRunTimeoutMs, agentTimeoutMs, timeoutBounds };
}

const clampTimeoutMs = (valueMs: number) => clampTimerTimeoutMs(valueMs) ?? 1;

function resolveLlmTimeoutMs(
  phase: "idle" | "first-event",
  params?: LlmTimeoutParams & { trigger?: EmbeddedRunTrigger },
): number {
  const { boundedRunTimeoutMs, agentTimeoutMs, timeoutBounds } = resolveLlmTimeoutBounds(params);
  const { isLocalRuntimeModel, isSelfHostedRuntimeModel } = resolveRuntimeModelLocality(params);
  const modelRequestTimeoutMs = asPositiveFiniteNumber(params?.modelRequestTimeoutMs);
  if (modelRequestTimeoutMs !== undefined) {
    return clampTimeoutMs(Math.min(modelRequestTimeoutMs, ...timeoutBounds));
  }
  if (phase === "first-event") {
    const defaultTimeoutMs =
      isLocalRuntimeModel || isSelfHostedRuntimeModel
        ? LOCAL_LLM_FIRST_EVENT_TIMEOUT_MS
        : CLOUD_LLM_FIRST_EVENT_TIMEOUT_MS;
    return clampTimeoutMs(Math.min(defaultTimeoutMs, ...timeoutBounds));
  }

  const classIdleTimeoutMs = isSelfHostedRuntimeModel
    ? SELF_HOSTED_LLM_IDLE_TIMEOUT_MS
    : DEFAULT_LLM_IDLE_TIMEOUT_MS;
  const budgetMs = boundedRunTimeoutMs ?? agentTimeoutMs;
  if (budgetMs === undefined) {
    return isLocalRuntimeModel ? 0 : classIdleTimeoutMs;
  }
  const boundedCron = boundedRunTimeoutMs !== undefined && params?.trigger === "cron";
  if (isLocalRuntimeModel || (boundedCron && isSelfHostedRuntimeModel)) {
    return clampTimeoutMs(budgetMs);
  }
  return clampTimeoutMs(
    Math.min(budgetMs, boundedCron ? CRON_LLM_IDLE_TIMEOUT_MS : classIdleTimeoutMs),
  );
}

export function resolveLlmIdleTimeoutMs(
  params?: LlmTimeoutParams & { trigger?: EmbeddedRunTrigger },
): number {
  return resolveLlmTimeoutMs("idle", params);
}

export function resolveLlmFirstEventTimeoutMs(params?: LlmTimeoutParams): number {
  return resolveLlmTimeoutMs("first-event", params);
}

export function streamWithIdleTimeout(
  baseFn: StreamFn,
  timeoutMs: number,
  onIdleTimeout?: (error: Error) => void,
  opts?: {
    runId?: string;
    scope?: "creation-and-gaps" | "creation-only";
    watchdogAttempt?: Pick<SessionControllerWatchdogAttempt, "beginRequest">;
  },
): StreamFn {
  const guardIterationGaps = opts?.scope !== "creation-only";
  const runId = opts?.runId;
  return (model, context, options) => {
    let progressTimeoutMs = clampTimeoutMs(timeoutMs * 2);
    const trackCleanup = captureAsyncWorkTracker();
    const streamAbortController = new AbortController();
    const firstEventTimeoutMs = clampTimeoutMs(getFirstStreamEventTimeoutMs(options) ?? timeoutMs);
    // An earlier idle silence limit (cloud cron 60 s vs 120 s first-event)
    // consumes the response window on the first read; optional recovery must
    // not claim time from that shorter bound.
    const firstEventCapacityWaitMs =
      firstEventTimeoutMs >= 20_000 && timeoutMs >= firstEventTimeoutMs
        ? SESSION_READ_CAPACITY_WAIT_MS
        : 0;
    let watchdogDeadlineAtMs: number | undefined = Date.now() + firstEventTimeoutMs;
    let firstEventDeadlineMonotonicMs: number | undefined =
      performance.now() + firstEventTimeoutMs;
    const endWatchdogRequest = opts?.watchdogAttempt?.beginRequest({
      get deadlineAtMs() {
        return watchdogDeadlineAtMs === undefined
          ? undefined
          : watchdogDeadlineAtMs + SESSION_WATCHDOG_WARNING_MS;
      },
    });
    const startTimer = (
      delay: number,
      reject: (error: Error) => void,
      budget = timeoutMs,
      reason = "no response from model",
      name = "LlmIdleTimeoutError",
    ) => {
      return setTimeout(() => {
        endWatchdogRequest?.(Date.now() + SESSION_WATCHDOG_WARNING_MS);
        if (requestDeadline?.reject === reject) {
          requestTimedOut = true;
        }
        clearRequestDeadline();
        const error = Object.assign(
          new Error(`LLM idle timeout (${Math.floor(budget / 1000)}s): ${reason}`),
          { name },
        );
        streamAbortController.abort(error);
        onIdleTimeout?.(error);
        reject(error);
      }, delay).unref();
    };
    let requestDeadline:
      | { timer: NodeJS.Timeout; reject: (error: Error) => void; accepted: boolean }
      | undefined;
    let iterationWatchdogActive = false;
    let requestTimedOut = false;
    let refundedCapacityWaitMs = 0;
    let requestTimeout: Promise<never> | undefined = new Promise<never>((_, reject) => {
      requestDeadline = {
        timer: startTimer(firstEventTimeoutMs, reject, firstEventTimeoutMs),
        reject,
        accepted: false,
      };
    });
    void requestTimeout.catch(() => {});
    const clearRequestDeadline = () => {
      clearTimeout(requestDeadline?.timer);
      requestDeadline = undefined;
      if (!iterationWatchdogActive) {
        watchdogDeadlineAtMs = undefined;
        firstEventDeadlineMonotonicMs = undefined;
      }
      if (!requestTimedOut) {
        requestTimeout = undefined;
      }
      unsubscribeCreationActivity();
    };
    const finishCreation = () => {
      if (!requestDeadline || requestDeadline.accepted) {
        return;
      }
      requestDeadline.accepted = true;
      unsubscribeCreationActivity();
      if (guardIterationGaps && !iterationWatchdogActive) {
        watchdogDeadlineAtMs = Date.now() + timeoutMs;
        firstEventDeadlineMonotonicMs = performance.now() + timeoutMs;
        if (firstEventTimeoutMs === timeoutMs && refundedCapacityWaitMs === 0) {
          requestDeadline.timer.refresh();
        } else {
          clearTimeout(requestDeadline.timer);
          requestDeadline.timer = startTimer(timeoutMs, requestDeadline.reject);
        }
      } else {
        clearRequestDeadline();
      }
    };
    let producerReportsActivity = false;
    const recordActivity = (reportedProgressTimeoutMs?: number) => {
      producerReportsActivity = true;
      if (reportedProgressTimeoutMs !== undefined) {
        progressTimeoutMs = clampTimeoutMs(Math.max(timeoutMs, reportedProgressTimeoutMs));
      }
    };
    const unsubscribeCreationActivity = onLlmRequestActivity(
      streamAbortController.signal,
      (_progress, reportedProgressTimeoutMs) => {
        recordActivity(reportedProgressTimeoutMs);
        finishCreation();
      },
    );
    const sourceSignal = options?.signal;
    const abortFromSourceSignal = () => {
      clearRequestDeadline();
      streamAbortController.abort(sourceSignal?.reason);
    };
    if (sourceSignal?.aborted) {
      abortFromSourceSignal();
    } else {
      sourceSignal?.addEventListener("abort", abortFromSourceSignal, { once: true });
    }
    const cleanupSourceSignal = () => {
      endWatchdogRequest?.(Date.now() + SESSION_WATCHDOG_WARNING_MS);
      clearRequestDeadline();
      sourceSignal?.removeEventListener("abort", abortFromSourceSignal);
    };
    const withSourceAbort = <T>(promise: Promise<T>) =>
      sourceSignal ? abortable(sourceSignal, promise) : promise;
    const withRequestTimeout = <T>(promise: Promise<T>) =>
      requestTimeout ? Promise.race([promise, requestTimeout]) : promise;
    const deferFirstEventDeadline = (ms: number) => {
      if (
        !(ms > 0) ||
        requestTimedOut ||
        iterationWatchdogActive ||
        !requestDeadline ||
        requestDeadline.accepted ||
        watchdogDeadlineAtMs === undefined ||
        firstEventDeadlineMonotonicMs === undefined
      ) {
        return;
      }
      const refund = Math.min(ms, firstEventCapacityWaitMs - refundedCapacityWaitMs);
      if (!(refund > 0)) {
        return;
      }
      refundedCapacityWaitMs += refund;
      firstEventDeadlineMonotonicMs += refund;
      // Wall-clock deadline is diagnostics-only; enforcement stays monotonic.
      if (watchdogDeadlineAtMs !== undefined) {
        watchdogDeadlineAtMs += refund;
      }
      clearTimeout(requestDeadline.timer);
      requestDeadline.timer = startTimer(
        Math.max(1, firstEventDeadlineMonotonicMs - performance.now()),
        requestDeadline.reject,
        firstEventTimeoutMs,
      );
    };

    let maybeStream: ReturnType<StreamFn>;
    try {
      maybeStream = activeFirstEventWatchdog.run(
        {
          get deadlineAtMs() {
            return watchdogDeadlineAtMs;
          },
          get remainingMs() {
            return firstEventDeadlineMonotonicMs === undefined
              ? undefined
              : Math.max(0, firstEventDeadlineMonotonicMs - performance.now());
          },
          get capacityWaitMs() {
            // When the earlier idle silence bound is armed on the first read,
            // refunds no longer apply and optional recovery must not spend
            // that shorter response window.
            return iterationWatchdogActive ? 0 : firstEventCapacityWaitMs;
          },
          get remainingCapacityWaitMs() {
            // One shared allowance across all encodings under this watchdog.
            return iterationWatchdogActive
              ? 0
              : Math.max(0, firstEventCapacityWaitMs - refundedCapacityWaitMs);
          },
          deferDeadlineBy: deferFirstEventDeadline,
        },
        () =>
          baseFn(
            model,
            context,
            withProviderAcceptanceObserver(
              { ...options, signal: streamAbortController.signal },
              finishCreation,
            ),
          ),
      );
    } catch (error) {
      cleanupSourceSignal();
      throw error;
    }

    const wrapStream = (stream: MutableAssistantMessageEventStream) => {
      const producerCompletion = getEventStreamCompletion(stream);
      void producerCompletion?.then(cleanupSourceSignal, cleanupSourceSignal);
      const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = function () {
        const iterator = originalAsyncIterator();
        let returning: Promise<IteratorResult<AssistantMessageEvent>> | undefined;
        const returnIterator = (value?: unknown) => {
          returning ??= trackCleanup(() =>
            Promise.resolve().then(
              () => iterator.return?.(value) ?? { done: true as const, value: undefined },
            ),
          );
          void returning.catch(() => recordAgentCleanupFailure());
          return returning;
        };
        let idleTimer: NodeJS.Timeout | undefined;
        let progressTimer: NodeJS.Timeout | undefined;
        let progressTimerDelay = 0;
        let progressTimerBudget = 0;
        let lastProgressAt = performance.now();
        let watchdogLastProgressAt = Date.now();
        let rejectIdleTimeout: ((error: Error) => void) | undefined;
        const pendingAborts = new Set<(error: Error) => void>();
        let restartAbortTimer: NodeJS.Timeout | undefined;
        let restartAbortExpired = false;
        const abortIteration = () => {
          if (!sourceSignal) {
            return;
          }
          if (isAgentRunRestartAbortReason(sourceSignal.reason) && !restartAbortExpired) {
            if (!settled) {
              restartAbortTimer ??= setTimeout(() => {
                restartAbortExpired = true;
                abortIteration();
              }, EMBEDDED_ABORT_SETTLE_TIMEOUT_MS).unref();
            }
            return;
          }
          for (const reject of pendingAborts) {
            reject(createAbortableError(sourceSignal));
          }
        };
        sourceSignal?.addEventListener("abort", abortIteration, { once: true });
        let settled = false;

        const clearTimers = () => {
          clearTimeout(idleTimer);
          clearTimeout(progressTimer);
          idleTimer = progressTimer = undefined;
          // Iteration timer cleanup must not erase the deadline owned by a
          // still-pending first-event timer (creation-only mode).
          if (!requestDeadline || requestDeadline.accepted) {
            watchdogDeadlineAtMs = undefined;
            firstEventDeadlineMonotonicMs = undefined;
          }
        };
        const rejectTimeout = (error: Error) => {
          clearTimers();
          rejectIdleTimeout?.(error);
        };
        const armTimer = (progress = false) => {
          if (!guardIterationGaps || settled || (!producerCompletion && !rejectIdleTimeout)) {
            clearTimers();
            return;
          }
          // A longer first-response deadline owns the initial read. When an
          // earlier idle silence limit exists (cloud cron 60 s vs 120 s), keep
          // arming that shorter bound as before.
          if (
            requestDeadline &&
            !requestDeadline.accepted &&
            timeoutMs >= firstEventTimeoutMs
          ) {
            return;
          }
          const now = performance.now();
          if (idleTimer) {
            idleTimer.refresh();
          } else {
            idleTimer = startTimer(timeoutMs, rejectTimeout);
          }
          iterationWatchdogActive = true;
          if (requestDeadline?.accepted) {
            clearRequestDeadline();
          }
          if (progress) {
            lastProgressAt = now;
            watchdogLastProgressAt = Date.now();
          }
          watchdogDeadlineAtMs = Math.min(
            Date.now() + timeoutMs,
            watchdogLastProgressAt + progressTimeoutMs,
          );
          firstEventDeadlineMonotonicMs = Math.min(
            performance.now() + timeoutMs,
            lastProgressAt + progressTimeoutMs,
          );
          if (
            progress &&
            progressTimer &&
            progressTimerDelay === progressTimeoutMs &&
            progressTimerBudget === progressTimeoutMs
          ) {
            progressTimer.refresh();
          } else if (progress || !progressTimer || progressTimerBudget !== progressTimeoutMs) {
            clearTimeout(progressTimer);
            progressTimerBudget = progressTimeoutMs;
            progressTimerDelay = Math.max(1, progressTimeoutMs - (now - lastProgressAt));
            progressTimer = startTimer(
              progressTimerDelay,
              rejectTimeout,
              progressTimeoutMs,
              "no model progress",
              "LlmNoProgressError",
            );
          }
        };
        const unsubscribeLlmActivity = onLlmRequestActivity(
          streamAbortController.signal,
          (progress, reportedProgressTimeoutMs) => {
            recordActivity(reportedProgressTimeoutMs);
            armTimer(progress);
            if (progress && runId && areDiagnosticsEnabledForProcess()) {
              markDiagnosticRunProgress({ runId, reason: "model_call:stream_progress" });
            }
          },
        );
        const unsubscribeStreamToolActivity = runId ? onToolActivity(runId, armTimer) : undefined;
        const settle = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(restartAbortTimer);
          rejectIdleTimeout = undefined;
          clearTimers();
          unsubscribeLlmActivity();
          unsubscribeStreamToolActivity?.();
          cleanupSourceSignal();
        };
        void producerCompletion?.then(settle, settle);
        let iteratorFinished = false;
        const releaseAbortListener = () => {
          if (iteratorFinished && pendingAborts.size === 0) {
            clearTimeout(restartAbortTimer);
            sourceSignal?.removeEventListener("abort", abortIteration);
          }
        };
        const finishIterator = () => {
          settle();
          iteratorFinished = true;
          releaseAbortListener();
        };

        return createStreamIteratorWrapper({
          iterator,
          next: async (streamIterator) => {
            let pendingNext: ReturnType<typeof streamIterator.next> | undefined;
            let rejectAbort: ((error: Error) => void) | undefined;
            try {
              const waiting = new Promise<IteratorResult<AssistantMessageEvent>>(
                (resolve, reject) => {
                  rejectIdleTimeout = reject;
                  rejectAbort = reject;
                  if (sourceSignal) {
                    pendingAborts.add(reject);
                  }
                  armTimer(false);
                  pendingNext = streamIterator.next();
                  void pendingNext.then(resolve, reject);
                  if (sourceSignal?.aborted) {
                    abortIteration();
                  }
                },
              );
              const result = await withRequestTimeout(waiting);
              finishCreation();
              if (requestDeadline?.accepted) {
                clearRequestDeadline();
              }

              if (result.done) {
                finishIterator();
                return result;
              }

              rejectIdleTimeout = undefined;
              armTimer(!producerReportsActivity);
              return result;
            } catch (error) {
              finishIterator();
              void trackCleanup(() => Promise.allSettled([pendingNext, returnIterator()])).catch(
                () => recordAgentCleanupFailure(),
              );
              throw sourceSignal ? toErrorObject(error, "Non-Error rejection") : error;
            } finally {
              if (rejectAbort) {
                pendingAborts.delete(rejectAbort);
              }
              releaseAbortListener();
            }
          },
          onReturn(_streamIterator, value) {
            finishIterator();
            return returnIterator(value);
          },
          onThrow(streamIterator, error) {
            finishIterator();
            return (
              streamIterator.throw?.(error) ??
              Promise.reject(toErrorObject(error, "Non-Error rejection"))
            );
          },
        });
      };

      return stream;
    };

    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      const source = Promise.resolve(maybeStream);
      const streamPromise = withSourceAbort(withRequestTimeout(source));
      return streamPromise.then(wrapStream, (error: unknown) => {
        cleanupSourceSignal();
        void trackCleanup(async () => {
          const late = await source.catch(() => undefined);
          if (late) {
            await late[Symbol.asyncIterator]().return?.();
          }
        }).catch(() => recordAgentCleanupFailure());
        throw error;
      });
    }
    return wrapStream(maybeStream);
  };
}
