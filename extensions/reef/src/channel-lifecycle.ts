import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { isRetryableReefRelayFailure } from "./transport.js";

const REEF_RECONCILE_INTERVAL_MS = 30_000;
const CONTINUE_AFTER_RECONCILE_ERROR = () => true;

async function runReconcileStep(params: {
  reconcile: (signal: AbortSignal) => Promise<void>;
  onReconcileError: (error: unknown) => void;
  shouldContinueAfterError: (error: unknown) => boolean;
  signal: AbortSignal;
}): Promise<void> {
  try {
    await params.reconcile(params.signal);
  } catch (error) {
    if (params.signal.aborted) {
      return;
    }
    if (!params.shouldContinueAfterError(error)) {
      throw error;
    }
    params.onReconcileError(error);
  }
}

export async function runReefChannelLifecycle(params: {
  scheduler: PluginServiceSchedulerV1;
  startInbox: (signal: AbortSignal) => Promise<void>;
  reconcile: (signal: AbortSignal) => Promise<void>;
  onReconcileError: (error: unknown) => void;
  onReady?: () => Promise<void>;
}): Promise<void> {
  if (params.scheduler.signal.aborted) {
    return;
  }
  const lifecycle = params.scheduler.scope();
  let inboxTask: Promise<void> | undefined;
  try {
    await runReconcileStep({
      ...params,
      shouldContinueAfterError: isRetryableReefRelayFailure,
      signal: lifecycle.signal,
    });
    if (lifecycle.signal.aborted) {
      return;
    }
    await params.onReady?.();
    if (lifecycle.signal.aborted) {
      return;
    }
    lifecycle.schedule({
      id: "reconcile",
      delayMs: REEF_RECONCILE_INTERVAL_MS,
      everyMs: REEF_RECONCILE_INTERVAL_MS,
      run: () =>
        runReconcileStep({
          ...params,
          shouldContinueAfterError: CONTINUE_AFTER_RECONCILE_ERROR,
          signal: lifecycle.signal,
        }),
    });
    inboxTask = params.startInbox(lifecycle.signal);
    await inboxTask;
  } finally {
    lifecycle.beginClose();
    await Promise.allSettled([inboxTask, lifecycle.stop()]);
  }
}
