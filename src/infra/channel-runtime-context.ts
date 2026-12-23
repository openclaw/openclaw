import type {
  ChannelRuntimeContextKey,
  ChannelRuntimeSurface,
} from "../channels/plugins/channel-runtime-surface.types.js";

const NOOP_DISPOSE = () => {};

export function registerChannelRuntimeContext(
  params: ChannelRuntimeContextKey & {
    channelRuntime?: ChannelRuntimeSurface;
    context: unknown;
    abortSignal?: AbortSignal;
  },
): { dispose: () => void } | null {
  return (
    params.channelRuntime?.runtimeContexts?.register({
      channelId: params.channelId,
      accountId: params.accountId,
      capability: params.capability,
      context: params.context,
      abortSignal: params.abortSignal,
    }) ?? null
  );
}

export function getChannelRuntimeContext(
  params: ChannelRuntimeContextKey & {
    channelRuntime?: ChannelRuntimeSurface;
  },
): unknown {
  return params.channelRuntime?.runtimeContexts?.get({
    channelId: params.channelId,
    accountId: params.accountId,
    capability: params.capability,
  });
}

export function watchChannelRuntimeContexts(
  params: ChannelRuntimeContextKey & {
    channelRuntime?: ChannelRuntimeSurface;
    onEvent: Parameters<ChannelRuntimeSurface["runtimeContexts"]["watch"]>[0]["onEvent"];
  },
): (() => void) | null {
  return (
    params.channelRuntime?.runtimeContexts?.watch({
      channelId: params.channelId,
      accountId: params.accountId,
      capability: params.capability,
      onEvent: params.onEvent,
    }) ?? null
  );
}

export function createTaskScopedChannelRuntime<T extends ChannelRuntimeSurface>(params: {
  channelRuntime?: T;
}): {
  channelRuntime?: T;
  dispose: () => void;
} {
  const baseRuntime = params.channelRuntime;
  if (!baseRuntime) {
    return {
      channelRuntime: undefined,
      dispose: NOOP_DISPOSE,
    };
  }
  const runtimeContexts = baseRuntime.runtimeContexts;

  const trackedLeases = new Set<{ dispose: () => void }>();
  const scopedRuntime = {
    ...baseRuntime,
    runtimeContexts: {
      ...runtimeContexts,
      register: (registerParams) => {
        const lease = runtimeContexts.register(registerParams);
        const trackedLease = {
          dispose: () => {
            if (trackedLeases.delete(trackedLease)) {
              lease.dispose();
            }
          },
        };
        trackedLeases.add(trackedLease);
        return trackedLease;
      },
    },
  } as T;

  return {
    channelRuntime: scopedRuntime,
    dispose: () => {
      for (const lease of Array.from(trackedLeases)) {
        lease.dispose();
      }
    },
  };
}
