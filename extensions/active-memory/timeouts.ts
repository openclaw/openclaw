import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

type HookPhase = "eligibility" | "preflight" | "recall";

export function createActiveMemoryHookDeadline(
  hookTimeoutMs: number,
  invocationSignal: AbortSignal | undefined,
  onTimeout: (phase: HookPhase, timeoutMs: number) => void,
) {
  const controller = new AbortController();
  const signal = invocationSignal
    ? AbortSignal.any([controller.signal, invocationSignal])
    : controller.signal;
  const hookEndsAt = performance.now() + hookTimeoutMs;
  let endsAt = hookEndsAt;
  let phase: HookPhase = "eligibility";
  let timeoutMs = hookTimeoutMs;
  const expire = () => {
    controller.abort(new Error(`active-memory ${phase} timeout after ${timeoutMs}ms`));
    onTimeout(phase, timeoutMs);
  };
  let timer = setTimeout(expire, timeoutMs);
  timer.unref?.();
  const assertActive = (now = performance.now()) => {
    if (!signal.aborted && now >= hookEndsAt) {
      expire();
    }
    signal.throwIfAborted();
  };
  const arm = (budgetMs: number, nextPhase: "preflight" | "recall") => {
    const now = performance.now();
    assertActive(now);
    clearTimeout(timer);
    endsAt = Math.min(hookEndsAt, now + budgetMs);
    timeoutMs = Math.ceil(endsAt - now);
    phase = nextPhase;
    timer = setTimeout(expire, timeoutMs);
    timer.unref?.();
  };
  return {
    signal,
    assertActive,
    arm,
    remainingMs: () => Math.max(0, Math.floor(endsAt - performance.now())),
    stop: () => clearTimeout(timer),
  };
}

export function partialResultGraceMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.active-memory.partial-result-grace", 500, config);
}

export function hookRecoveryGraceMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs(
    "plugin.active-memory.hook-recovery",
    Math.min(MAX_TIMER_TIMEOUT_MS, partialResultGraceMs(config) + 1000),
    config,
  );
}
