import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { EmbeddedAgentEvent } from "./embedded-agent-subscribe.shared-types.js";

export function serializeAgentEventCallback(
  callback: ((event: EmbeddedAgentEvent) => void | Promise<void>) | undefined,
) {
  return callback && serializeAgentCallback(callback);
}

export function serializeAgentCallback<Args extends unknown[]>(
  callback: (...args: Args) => void | Promise<void>,
) {
  let pending: Promise<void> | undefined;
  return (...args: Args) => {
    const result = pending ? pending.then(() => callback(...args)) : callback(...args);
    if (!isPromiseLike(result)) {
      return undefined;
    }
    const task = Promise.resolve(result);
    const settled = task.then(
      () => {},
      () => {},
    );
    pending = settled;
    void settled.then(() => {
      if (pending === settled) {
        pending = undefined;
      }
    });
    return task;
  };
}

export function runBestEffortCallback(params: {
  callback: () => unknown;
  label: string;
  log: {
    warn(message: string): void;
  };
  pending?: Set<Promise<void>>;
  onSuccess?: () => void;
  onError?: (error: unknown) => void;
}): void {
  const failed = (error: unknown) => {
    params.onError?.(error);
    params.log.warn(`${params.label} callback failed: ${String(error)}`);
  };
  try {
    const result = params.callback();
    if (isPromiseLike(result)) {
      const task = Promise.resolve(result).then(() => params.onSuccess?.(), failed);
      if (params.pending) {
        params.pending.add(task);
        void task.finally(() => params.pending?.delete(task));
      }
    } else {
      params.onSuccess?.();
    }
  } catch (error) {
    failed(error);
  }
}
