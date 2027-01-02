import { AsyncLocalStorage } from "node:async_hooks";
import {
  getPluginValueInstance,
  wrapCurrentPluginInstance,
} from "../../plugins/plugin-instance-scope.js";
import type { PluginInstanceConsumer } from "../../plugins/plugin-instance.types.js";
import type {
  ChannelIngressMonitorRetention,
  CreateChannelIngressMonitorOptions,
} from "./ingress-monitor-types.js";
import type { ChannelIngressQueue } from "./ingress-queue.js";

export const CHANNEL_INGRESS_RETENTION_DEFAULTS = Object.freeze({
  pruneIntervalMs: 60 * 60 * 1_000,
  completedTtlMs: 30 * 24 * 60 * 60 * 1_000,
  completedMaxEntries: 20_000,
  failedTtlMs: 30 * 24 * 60 * 60 * 1_000,
  failedMaxEntries: 20_000,
} satisfies ChannelIngressMonitorRetention);

export function createIngressMonitorOwner<TRaw, TBody, TStoredPayload, TMetadata>(
  params: CreateChannelIngressMonitorOptions<TRaw, TBody, TStoredPayload, TMetadata>,
) {
  const runInOwnerContext = AsyncLocalStorage.snapshot();
  const {
    queue: suppliedQueue,
    now: clock = Date.now,
    onError,
    onActivityChange,
    createStoppedError: stoppedError,
    drain = {},
    ...callbacks
  } = params;
  const { onLog, formatError, resolveNonRetryableFailure, ...drainCallbacks } = drain;
  const options = wrapCurrentPluginInstance({ ...callbacks, drain: drainCallbacks });
  const pluginOwner = getPluginValueInstance(options);
  const runInBackground = <T>(run: () => T): T =>
    pluginOwner ? pluginOwner.lifecycle.runInBackgroundContext(run) : runInOwnerContext(run);
  const rawMaintenance = {
    now: clock,
    onError,
    onActivityChange,
    stoppedError,
    onLog,
    formatError,
    resolveNonRetryableFailure,
  };
  let maintenance = rawMaintenance;
  let custody: PluginInstanceConsumer | undefined;
  let unsubscribeResume: (() => void) | undefined;
  type Queue = ChannelIngressQueue<TStoredPayload, TMetadata>;
  let queue: Queue | undefined = typeof suppliedQueue === "function" ? undefined : suppliedQueue;
  let custodyQueue: Queue | undefined;
  const getQueue = (): Queue =>
    (queue ??= typeof suppliedQueue === "function" ? suppliedQueue() : suppliedQueue);
  const getCustodyQueue = (): Queue => {
    const source = getQueue();
    if (!pluginOwner) {
      return source;
    }
    custodyQueue ??= new Proxy(
      { ...source },
      {
        get: (_target, key) => {
          const read = () => Reflect.get(source, key, source);
          const value = custody ? custody.run(read) : read();
          return typeof value === "function"
            ? (...args: unknown[]) => {
                const call = () => Reflect.apply(value, source, args);
                return custody ? custody.run(call) : call();
              }
            : value;
        },
      },
    );
    return custodyQueue;
  };
  const retention =
    options.retention === "standard"
      ? CHANNEL_INGRESS_RETENTION_DEFAULTS
      : { ...CHANNEL_INGRESS_RETENTION_DEFAULTS, ...options.retention };
  const { pruneIntervalMs, ...pruneOptions } = retention;
  let lastPrunedAt = 0;

  const pruneIfDue = async (owner: "admission" | "pump"): Promise<void> => {
    if ((owner === "admission") !== pruneIntervalMs <= 0) {
      return;
    }
    const currentTime = maintenance.now();
    if (owner === "pump" && currentTime - lastPrunedAt < pruneIntervalMs) {
      return;
    }
    await (owner === "pump" ? getCustodyQueue() : getQueue()).prune({
      ...pruneOptions,
      now: currentTime,
    });
    lastPrunedAt = currentTime;
  };

  return {
    options,
    pruneIfDue,
    get maintenance() {
      return maintenance;
    },
    now: () => maintenance.now(),
    getQueue,
    getCustodyQueue,
    isPluginQuiesced: () => pluginOwner?.acceptingCalls === false,
    reportError: (error: unknown): void => {
      try {
        maintenance.onError?.(error);
      } catch {}
    },
    runPump: (pump: () => Promise<void>) => runInBackground(pump),
    runIdleDispatch: <T>(dispatch: () => T) => runInBackground(dispatch),
    start: (wake: () => void) => {
      custody ??= pluginOwner?.retainConsumer(undefined, undefined, "custody");
      maintenance = custody ? custody.wrap(rawMaintenance) : rawMaintenance;
      unsubscribeResume ??= pluginOwner?.onResume(wake);
    },
    release: () => {
      unsubscribeResume?.();
      const released = custody;
      custody = undefined;
      released?.release();
      maintenance = rawMaintenance;
    },
  };
}
