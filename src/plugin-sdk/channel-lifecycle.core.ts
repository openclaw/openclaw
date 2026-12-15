import { AsyncResource } from "node:async_hooks";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.core.js";
import { createRunStateMachine, type RunStateStatusSink } from "../channels/run-state-machine.js";
import { KeyedAsyncQueue } from "./keyed-async-queue.js";

type CloseAwareServer = {
  once: (event: "close", listener: () => void) => unknown;
};

type PassiveAccountLifecycleParams<Handle> = {
  abortSignal?: AbortSignal;
  start: () => Promise<Handle>;
  stop?: (handle: Handle) => void | Promise<void>;
  onStop?: () => void | Promise<void>;
};

export type ChannelRunQueueTaskContext = {
  lifecycleSignal?: AbortSignal;
};

export type ChannelRunQueue = {
  enqueue: (key: string, task: (context: ChannelRunQueueTaskContext) => Promise<void>) => void;
  deactivate: () => void;
};

export type ChannelRunQueueParams = {
  setStatus?: RunStateStatusSink;
  abortSignal?: AbortSignal;
  onError?: (error: unknown) => void;
};

export function createAccountStatusSink(params: {
  accountId: string;
  setStatus: (next: ChannelAccountSnapshot) => void;
}): (patch: Omit<ChannelAccountSnapshot, "accountId">) => void {
  return (patch) => {
    params.setStatus({ accountId: params.accountId, ...patch });
  };
}

export function createChannelRunQueue(params: ChannelRunQueueParams): ChannelRunQueue {
  const queue = new KeyedAsyncQueue();
  const runStarts = new Map<symbol, number>();
  const runState = createRunStateMachine({
    setStatus: (patch) => {
      params.setStatus?.({
        ...patch,
        activeRunStartedAt: runStarts.size > 0 ? Math.min(...runStarts.values()) : null,
      });
    },
    abortSignal: params.abortSignal,
  });

  const reportError = (error: unknown) => {
    try {
      params.onError?.(error);
    } catch {}
  };

  return {
    enqueue(key, task) {
      void queue
        .enqueue(key, async () => {
          if (!runState.isActive()) {
            return;
          }
          const runHandle = Symbol("channel-run");
          runStarts.set(runHandle, Date.now());
          runState.onRunStart();
          try {
            if (!runState.isActive()) {
              return;
            }
            await task({ lifecycleSignal: params.abortSignal });
          } finally {
            runStarts.delete(runHandle);
            runState.onRunEnd();
          }
        })
        .catch(reportError);
    },
    deactivate: runState.deactivate,
  };
}

async function runAbortCleanup(onAbort: (() => void | Promise<void>) | undefined): Promise<void> {
  return onAbort?.();
}

export function waitUntilAbort(
  signal?: AbortSignal,
  onAbort?: () => void | Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const complete = () => {
      void runAbortCleanup(onAbort).then(resolve, reject);
    };
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      complete();
      return;
    }
    signal.addEventListener("abort", AsyncResource.bind(complete), { once: true });
  });
}

export async function runPassiveAccountLifecycle<Handle>(
  params: PassiveAccountLifecycleParams<Handle>,
): Promise<void> {
  const handle = await params.start();

  try {
    await waitUntilAbort(params.abortSignal);
  } finally {
    await params.stop?.(handle);
    await params.onStop?.();
  }
}

export async function keepHttpServerTaskAlive(params: {
  server: CloseAwareServer;
  abortSignal?: AbortSignal;
  onAbort?: () => void | Promise<void>;
}): Promise<void> {
  const { server, abortSignal, onAbort } = params;
  const closed = new Promise<void>((resolve) => {
    server.once("close", () => resolve());
  });
  let abortTask: Promise<void> = Promise.resolve();

  const triggerAbort = () => {
    abortTask = runAbortCleanup(onAbort);
    void abortTask.catch(() => {});
  };

  if (abortSignal) {
    if (abortSignal.aborted) {
      triggerAbort();
    } else {
      abortSignal.addEventListener("abort", triggerAbort, { once: true });
    }
  }

  await closed;
  abortSignal?.removeEventListener("abort", triggerAbort);
  await abortTask;
}
