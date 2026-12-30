import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { InternalGetReplyOptions } from "./reply/get-reply.types.js";
import type { ReplyDispatchReceipt, ReplyDispatcher } from "./reply/reply-dispatcher.types.js";

type ReplyDispatcherSettledTask = () => Promise<void> | void;
type PendingSettledTask = { run: () => Promise<void>; settled: Promise<void> };

const settledTasksByDispatcher = resolveGlobalSingleton(
  Symbol.for("openclaw.replyDispatcherSettledTasks"),
  () => new WeakMap<ReplyDispatcher, Set<PendingSettledTask>>(),
);
const progressAdoptersByDispatcher = resolveGlobalSingleton(
  Symbol.for("openclaw.replyDispatcherProgressAdopters"),
  () =>
    new WeakMap<
      ReplyDispatcher,
      NonNullable<InternalGetReplyOptions["adoptSilentProgressDraft"]>
    >(),
);

export function bindReplyDispatcherSilentProgress(
  dispatcher: ReplyDispatcher,
  adopt: NonNullable<InternalGetReplyOptions["adoptSilentProgressDraft"]>,
): () => void {
  progressAdoptersByDispatcher.set(dispatcher, adopt);
  return () => {
    progressAdoptersByDispatcher.delete(dispatcher);
  };
}

export function readReplyDispatcherSilentProgress(dispatcher: ReplyDispatcher) {
  return progressAdoptersByDispatcher.get(dispatcher);
}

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
}): Promise<ReplyDispatchReceipt | undefined> {
  params.dispatcher.markComplete();
  let receipt: ReplyDispatchReceipt | void = undefined;
  const failures: unknown[] = [];
  try {
    receipt = await params.dispatcher.waitForIdle();
  } catch (error) {
    failures.push(error);
  }
  const tasks = settledTasksByDispatcher.get(params.dispatcher) ?? [];
  for (const task of [...Array.from(tasks, (pending) => pending.run), params.onSettled]) {
    try {
      await task?.();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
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
  try {
    const receipt = await settleReplyDispatcher(params);
    params.onSettledReceipt?.(receipt);
  } catch (error) {
    if ("value" in run) {
      throw error;
    }
  }
  if ("error" in run) {
    throw run.error;
  }
  return run.value;
}
