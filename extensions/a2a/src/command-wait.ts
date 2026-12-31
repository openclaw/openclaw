import { waitForCommandResumeV1 } from "openclaw/plugin-sdk/gateway-config-runtime";
import { logError } from "openclaw/plugin-sdk/logging-core";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { getA2aChannelRuntime } from "./runtime.js";
import type { A2aTaskStore } from "./task-store.js";

type WaitingTask = {
  store: A2aTaskStore;
  taskId: string;
  peerName: string;
  accountId: string;
  waitingText: string | undefined;
  resumedRunId?: string;
  abort: AbortController;
};
const waitingTasks = new Map<string, WaitingTask>();
const RUN_WAIT_SLICE_MS = 10 * 60_000;
const REPLY_GRACE_MS = 15_000;

async function finish(sessionKey: string, task: WaitingTask, end: () => Promise<unknown>) {
  if (waitingTasks.get(sessionKey) !== task) {
    return;
  }
  waitingTasks.delete(sessionKey);
  task.abort.abort();
  await end();
}

/** Completes the waiting task of the session with its waiting reply, as without a wait. */
export async function releaseA2aCommandWait(sessionKey: string): Promise<void> {
  const task = waitingTasks.get(sessionKey);
  if (task) {
    await finish(sessionKey, task, () => task.store.complete(task.taskId, task.waitingText));
  }
}

/** Keeps the task open while its run waits for a background command. */
export async function holdA2aCommandWait(params: {
  sessionKey: string;
  runId: string;
  task: Omit<WaitingTask, "abort">;
}): Promise<void> {
  await releaseA2aCommandWait(params.sessionKey);
  const task: WaitingTask = { ...params.task, abort: new AbortController() };
  waitingTasks.set(params.sessionKey, task);
  const complete = () => task.store.complete(task.taskId, task.waitingText);
  const resume = await waitForCommandResumeV1(params.runId, params.sessionKey, task.abort.signal);
  if (!resume.awaited || !resume.runId) {
    await finish(params.sessionKey, task, complete);
    return;
  }
  task.resumedRunId = resume.runId;
  let result: Awaited<ReturnType<PluginRuntime["subagent"]["waitForRun"]>>;
  do {
    result = await getA2aChannelRuntime().subagent.waitForRun({
      runId: resume.runId,
      timeoutMs: RUN_WAIT_SLICE_MS,
    });
  } while (
    result.status === "timeout" &&
    result.endedAt === undefined &&
    waitingTasks.get(params.sessionKey) === task
  );
  if (result.status === "ok") {
    setTimeout(() => {
      void finish(params.sessionKey, task, complete).catch(reportError);
    }, REPLY_GRACE_MS).unref?.();
    return;
  }
  const reason =
    result.status === "error"
      ? result.error || "Agent run failed"
      : `Agent run ${result.stopReason || "stopped"}`;
  await finish(params.sessionKey, task, () => task.store.fail(task.taskId, reason));
}

/**
 * Stores an outbound reply on the waiting task of its session. Returns false when no task waits
 * for this reply, and throws when the task does not take it.
 */
export async function answerA2aCommandWait(params: {
  sessionKey?: string;
  accountId: string;
  peerName: string;
  text: string;
}): Promise<boolean> {
  const task = params.sessionKey ? waitingTasks.get(params.sessionKey) : undefined;
  if (
    !params.sessionKey ||
    !task?.resumedRunId ||
    task.accountId !== params.accountId ||
    task.peerName !== params.peerName ||
    task.store.get(task.taskId, task.peerName)?.status.state !== "TASK_STATE_WORKING"
  ) {
    return false;
  }
  let stored: Awaited<ReturnType<A2aTaskStore["complete"]>> | undefined;
  await finish(params.sessionKey, task, async () => {
    stored = await task.store.complete(task.taskId, params.text);
  });
  if (stored?.status.state !== "TASK_STATE_COMPLETED") {
    throw new Error(`A2A task ${task.taskId} did not store the reply`);
  }
  return true;
}

function reportError(error: unknown) {
  logError(`A2A task persistence failed: ${String(error)}`);
}

export { reportError as reportA2aCommandWaitError };
