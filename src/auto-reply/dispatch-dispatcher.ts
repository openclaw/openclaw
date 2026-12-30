import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  noteDeliverySettlementFailure,
  noteDispatchProcessedOutcome,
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

export async function settleReplyDispatcher(params: {
  dispatcher: ReplyDispatcher;
  onSettled?: () => void | Promise<void>;
  onFailure?: (source: "delivery" | "task") => void;
}): Promise<ReplyDispatchReceipt | undefined> {
  params.dispatcher.markComplete();
  let receipt: ReplyDispatchReceipt | void = undefined;
  const failures: Array<{ error: unknown; source: "delivery" | "task" }> = [];
  try {
    receipt = await params.dispatcher.waitForIdle();
  } catch (error) {
    failures.push({ error, source: "delivery" });
  }
  const tasks = settledTasksByDispatcher.get(params.dispatcher) ?? [];
  const operations = [
    ...Array.from(tasks, (pending) => ({ run: pending.run, source: "task" as const })),
    { run: params.onSettled, source: "delivery" as const },
  ];
  for (const operation of operations) {
    try {
      await operation.run?.();
    } catch (error) {
      failures.push({ error, source: operation.source });
    }
  }
  const firstFailure = failures[0];
  if (firstFailure) {
    params.onFailure?.(firstFailure.source);
    throw firstFailure.error;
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
  const settlementFailure: { source: "delivery" | "task" } = { source: "delivery" };
  try {
    const receipt = await settleReplyDispatcher({
      ...params,
      onFailure: (source) => {
        settlementFailure.source = source;
      },
    });
    params.onSettledReceipt?.(receipt);
  } catch (error) {
    if ("value" in run) {
      if (settlementFailure.source === "task") {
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
