import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { logVerbose } from "../../globals.js";

const getDefaultPendingToolDrainIdleTimeoutMs = () =>
  resolveTimeoutMs("auto-reply.pending-tool-drain-idle", 30_000);

type DrainOptions = {
  tasks: Set<Promise<void>>;
};

type PendingTaskObserver = { settled?: (task: Promise<void>) => void };

function observePendingTask(task: Promise<void>, observer: PendingTaskObserver): void {
  const settled = () => observer.settled?.(task);
  void task.then(settled, settled);
}

export async function drainPendingToolTasks({ tasks }: DrainOptions): Promise<void> {
  if (tasks.size === 0) {
    return;
  }

  const observed = new WeakSet<Promise<void>>();
  const observer: PendingTaskObserver = {};
  const outcome = await new Promise<"settled" | "timeout">((resolve) => {
    const finish = (result: "settled" | "timeout") => {
      observer.settled = undefined;
      clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => finish("timeout"), getDefaultPendingToolDrainIdleTimeoutMs());
    timeout.unref?.();
    const observeNewTasks = () => {
      for (const task of tasks) {
        if (!observed.has(task)) {
          observed.add(task);
          observePendingTask(task, observer);
        }
      }
    };
    observer.settled = (task) => {
      observed.delete(task);
      tasks.delete(task);
      if (tasks.size === 0) {
        finish("settled");
      } else {
        timeout.refresh();
        observeNewTasks();
      }
    };
    observeNewTasks();
  });
  if (outcome === "timeout") {
    const remaining = tasks.size;
    logVerbose(
      `pending tool tasks made no progress within ${getDefaultPendingToolDrainIdleTimeoutMs()}ms; proceeding with ${remaining} task(s) still pending to avoid session deadlock`,
    );
  }
}
