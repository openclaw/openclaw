import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  noteDeliverySettlementFailure,
  noteDispatchProcessedOutcome,
  type DispatchProcessedNote,
} from "./reply/dispatch-processed-outcome.js";
import type { ReplyDispatchReceipt, ReplyDispatcher } from "./reply/reply-dispatcher.types.js";

type ReplyDispatcherSettledTask = () => Promise<void> | void;
type PendingSettledTask = { run: () => Promise<void>; settled: Promise<void> };

const settledTasksByDispatcher = resolveGlobalSingleton(
  Symbol.for("openclaw.replyDispatcherSettledTasks"),
  () => new WeakMap<ReplyDispatcher, Set<PendingSettledTask>>(),
);

export function registerReplyDispatcherSettledTask(
  dispatcher: ReplyDispatcher,
  task: ReplyDispatcherSettledTask,
): void {
  const tasks = settledTasksByDispatcher.get(dispatcher) ?? new Set<PendingSettledTask>();
  const settled = createDeferredCore();
  let running: Promise<void> | undefined;
  const pending: PendingSettledTask = {
    settled: settled.promise,
    run: () =>
      (running ??= Promise.resolve()
        .then(task)
        .finally(() => {
          tasks.delete(pending);
          if (tasks.size === 0 && settledTasksByDispatcher.get(dispatcher) === tasks) {
            settledTasksByDispatcher.delete(dispatcher);
          }
          settled.resolve();
        })),
  };
  tasks.add(pending);
  settledTasksByDispatcher.set(dispatcher, tasks);
}

export async function waitForReplyDispatcherSettlement(dispatcher: ReplyDispatcher): Promise<void> {
  try {
    await dispatcher.waitForIdle();
  } finally {
    await Promise.all(
      Array.from(settledTasksByDispatcher.get(dispatcher) ?? [], (task) => task.settled),
    );
  }
}

export async function runReplyDispatcherSettledTasks(dispatcher: ReplyDispatcher): Promise<void> {
  try {
    await dispatcher.waitForIdle();
  } catch {}
  await yieldToEventLoop();
  for (const task of Array.from(settledTasksByDispatcher.get(dispatcher) ?? [])) {
    await task.run().catch((error: unknown) => {
      logVerbose(`reply dispatcher settled task failed: ${formatErrorMessage(error)}`);
    });
  }
}

export function receiptFailure(
  receipt: ReplyDispatchReceipt | undefined,
  observedDelivery?: boolean,
): DispatchProcessedNote | undefined {
  if (!receipt) {
    return undefined;
  }
  const counts = Object.values(receipt.counts);
  if (counts.some((value) => value.failedAfterSend > 0)) {
    return { outcome: "error", errorType: "CHANNEL_DELIVERY_UNCONFIRMED" };
  }
  if (
    !receipt.hasPendingDelivery &&
    !receipt.anyVisibleDelivered &&
    !observedDelivery &&
    counts.some((value) => value.failedBeforeSend > 0)
  ) {
    return { outcome: "error", errorType: "CHANNEL_DELIVERY_FAILED" };
  }
  return undefined;
}

type SettlementParams = {
  dispatcher: ReplyDispatcher;
  onSettled?: () => void | Promise<void>;
};

export function settleReplyDispatcher(
  params: SettlementParams,
): Promise<ReplyDispatchReceipt | undefined> {
  return settle(params);
}

async function settle(
  params: SettlementParams,
  onTaskFailure?: () => void,
): Promise<ReplyDispatchReceipt | undefined> {
  params.dispatcher.markComplete();
  let receipt: ReplyDispatchReceipt | void = undefined;
  let failure: { error: unknown; task: boolean } | undefined;
  try {
    receipt = await params.dispatcher.waitForIdle();
  } catch (error) {
    failure = { error, task: false };
  }
  const tasks = settledTasksByDispatcher.get(params.dispatcher) ?? [];
  const onSettled = params.onSettled;
  for (const task of [...Array.from(tasks, (pending) => pending.run), onSettled]) {
    try {
      await task?.();
    } catch (error) {
      failure ??= { error, task: task !== onSettled };
    }
  }
  if (failure) {
    if (failure.task) {
      onTaskFailure?.();
    }
    throw failure.error;
  }
  return receipt || undefined;
}

export async function withReplyDispatcher<T>(params: {
  dispatcher: ReplyDispatcher;
  run: () => Promise<T>;
  onSettled?: () => void | Promise<void>;
  onSettledReceipt?: (receipt: ReplyDispatchReceipt | undefined) => void;
}): Promise<T> {
  let run: { value: T } | { error: unknown };
  try {
    run = { value: await params.run() };
  } catch (error) {
    run = { error };
  }
  let taskFailed = false;
  try {
    const receipt = await settle(params, () => {
      taskFailed = true;
    });
    params.onSettledReceipt?.(receipt);
  } catch (error) {
    if ("value" in run) {
      if (taskFailed) {
        noteDispatchProcessedOutcome({ outcome: "error", errorType: "REPLY_SETTLEMENT_FAILED" });
      } else {
        noteDeliverySettlementFailure();
      }
      throw error;
    }
  }
  if ("error" in run) {
    throw run.error;
  }
  return run.value;
}
