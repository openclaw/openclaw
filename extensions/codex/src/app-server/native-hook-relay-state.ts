import { addAbortListener } from "node:events";
import {
  addTimerTimeoutGraceMs,
  finiteSecondsToTimerSafeMilliseconds,
} from "openclaw/plugin-sdk/number-runtime";
import type { CodexNativeHookRelay } from "./native-hook-relay.js";

const CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC = 10;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS = 10_000;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS = 5_000;

type PendingUnregister = {
  cancel: () => void;
  unregister: () => void;
};

const pending = new Set<PendingUnregister>();
const closing = new Set<Promise<void>>();

export const nativeHookRelayUnregisterQueue = {
  schedule(
    relay: { childRouteSignal: AbortSignal; unregister(): void; drain(): Promise<void> },
    delayMs: number,
  ): void {
    if (relay.childRouteSignal.aborted) {
      nativeHookRelayUnregisterQueue.track(relay.drain());
      return;
    }
    const cancel = () => {
      pending.delete(entry);
      clearTimeout(timeout);
      listener[Symbol.dispose]();
    };
    const unregister = () => {
      cancel();
      relay.unregister();
      nativeHookRelayUnregisterQueue.track(relay.drain());
    };
    const entry = { cancel, unregister };
    const timeout = setTimeout(unregister, delayMs);
    const listener = addAbortListener(relay.childRouteSignal, () => {
      cancel();
      nativeHookRelayUnregisterQueue.track(relay.drain());
    });
    pending.add(entry);
    timeout.unref();
  },
  track(operation: Promise<void>): void {
    closing.add(operation);
    void operation.then(
      () => closing.delete(operation),
      () => closing.delete(operation),
    );
  },
  async flush(): Promise<void> {
    for (const entry of pending) {
      entry.unregister();
    }
    await nativeHookRelayUnregisterQueue.clear();
  },
  async clear(): Promise<void> {
    for (const entry of pending) {
      entry.cancel();
    }
    while (closing.size > 0) {
      await Promise.allSettled(closing);
    }
  },
};

/** Defers relay unregister so late native hook subprocesses can still resolve. */
export function scheduleCodexNativeHookRelayUnregister(params: {
  relay: CodexNativeHookRelay;
  hookTimeoutSec?: number;
}): void {
  const hookTimeoutMs =
    finiteSecondsToTimerSafeMilliseconds(normalizeHookTimeoutSec(params.hookTimeoutSec)) ?? 0;
  nativeHookRelayUnregisterQueue.schedule(
    params.relay,
    Math.max(
      CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS,
      addTimerTimeoutGraceMs(hookTimeoutMs, CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS) ?? 0,
    ),
  );
}

export function normalizeHookTimeoutSec(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC;
}
