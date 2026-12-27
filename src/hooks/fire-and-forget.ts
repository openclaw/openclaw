import {
  asPositiveInteger,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const DEFAULT_MAX_CONCURRENT_FIRE_AND_FORGET_HOOKS = 16;
const DEFAULT_MAX_QUEUED_FIRE_AND_FORGET_HOOKS = 256;
const getDefaultFireAndForgetHookTimeoutMs = () =>
  resolveTimeoutMs("hooks.fire-and-forget-hook", 2_000);
const MAX_HOOK_LOG_MESSAGE_LENGTH = 500;

type FireAndForgetHookJob = {
  task: () => Promise<unknown>;
  label: string;
  logger: (message: string) => void;
  timeoutMs: number;
};

type FireAndForgetHookState = {
  active: number;
  queue: FireAndForgetHookJob[];
};

type FireAndForgetBoundedHookOptions = {
  maxConcurrency?: number;
  maxQueue?: number;
  timeoutMs?: number;
};

const getFireAndForgetHookState = () =>
  resolveGlobalSingleton<FireAndForgetHookState>(
    Symbol.for("openclaw.fireAndForgetHookState"),
    () => ({
      active: 0,
      queue: [],
    }),
  );

export function formatHookErrorForLog(err: unknown): string {
  const formatted = formatErrorMessage(err)
    .replace(/\p{Cc}/gu, (char) => (char.charCodeAt(0) <= 0x7f ? " " : char))
    .replace(/\s+/g, " ")
    .trim();
  return truncateUtf16Safe(formatted || "unknown error", MAX_HOOK_LOG_MESSAGE_LENGTH);
}

export function fireAndForgetHook(
  task: Promise<unknown>,
  label: string,
  logger: (message: string) => void = logVerbose,
): void {
  void task.catch((err: unknown) => {
    logger(`${label}: ${formatHookErrorForLog(err)}`);
  });
}

function runFireAndForgetHookJob(
  state: FireAndForgetHookState,
  { task, ...job }: FireAndForgetHookJob,
  maxConcurrency: number,
): void {
  state.active += 1;
  let didLogTimeout = false;
  const timeout = setTimeout(() => {
    didLogTimeout = true;
    job.logger(`${job.label}: timed out after ${job.timeoutMs}ms`);
  }, job.timeoutMs);

  void Promise.resolve()
    .then(task)
    .catch((err: unknown) => {
      if (!didLogTimeout) {
        job.logger(`${job.label}: ${formatHookErrorForLog(err)}`);
      }
    })
    .finally(() => {
      clearTimeout(timeout);
      state.active -= 1;
      drainFireAndForgetHookQueue(state, maxConcurrency);
    });
}

function drainFireAndForgetHookQueue(state: FireAndForgetHookState, maxConcurrency: number): void {
  while (state.active < maxConcurrency) {
    const next = state.queue.shift();
    if (!next) {
      return;
    }
    runFireAndForgetHookJob(state, next, maxConcurrency);
  }
}

export function fireAndForgetBoundedHook(
  task: () => Promise<unknown>,
  label: string,
  logger: (message: string) => void = logVerbose,
  options: FireAndForgetBoundedHookOptions = {},
): void {
  const state = getFireAndForgetHookState();
  const maxConcurrency =
    asPositiveInteger(options.maxConcurrency) ?? DEFAULT_MAX_CONCURRENT_FIRE_AND_FORGET_HOOKS;
  const maxQueue = asPositiveInteger(options.maxQueue) ?? DEFAULT_MAX_QUEUED_FIRE_AND_FORGET_HOOKS;
  const timeoutMs = resolveTimerTimeoutMs(
    asPositiveInteger(options.timeoutMs) ?? getDefaultFireAndForgetHookTimeoutMs(),
    getDefaultFireAndForgetHookTimeoutMs(),
  );

  if (state.active >= maxConcurrency && state.queue.length >= maxQueue) {
    logger(`${label}: queue full; dropping hook`);
    return;
  }

  state.queue.push({ task, label, logger, timeoutMs });
  drainFireAndForgetHookQueue(state, maxConcurrency);
}
