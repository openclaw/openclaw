import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { FeishuTimeoutConfig } from "./types.js";

interface SequentialQueueOptions {
  cfg?: FeishuTimeoutConfig;
  onTaskTimeout?: (key: string, timeoutMs: number) => void;
}

export function createSequentialQueue(options: SequentialQueueOptions = {}) {
  const queues = new Map<string, Promise<void>>();
  const onTaskTimeout = options.onTaskTimeout;

  return (key: string, task: () => Promise<void>): Promise<void> =>
    enqueueKeyedTask({
      tails: queues,
      key,
      task: () => {
        const timeoutMs = resolveTimeoutMs("plugin.feishu.chat-task", 300_000, options.cfg);
        return raceWithTimeout(task, timeoutMs, () => onTaskTimeout?.(key, timeoutMs));
      },
    });
}
