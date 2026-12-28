import type {
  ChannelIngressResolver,
  CreateChannelIngressResolverParams,
  ResolveChannelMessageIngressParams,
  ResolveStableChannelMessageIngressParams,
  ResolvedChannelMessageIngress,
} from "../channels/message-access/runtime-types.js";
import {
  createChannelIngressPolicyResolver,
  resolveChannelIngressPolicy,
  resolveStableChannelIngressPolicy,
} from "../channels/message-access/runtime.js";
import {
  createChannelIngressMonitor,
  type ChannelIngressMonitorDrainOptions,
  type ChannelIngressMonitorFacts,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressMonitorPayloadCodec,
  type CreateChannelIngressMonitorOptions,
} from "../channels/message/ingress-monitor.js";
import { pluginInstanceInvocation } from "../plugins/plugin-instance-invocation.js";
import {
  getPluginInstanceOwner,
  getPluginValueInstance,
  type PluginInstanceHandle,
} from "../plugins/plugin-instance-scope.js";
import { getPluginRecordRegistry } from "../plugins/registry-lifecycle.js";
export { prepareChannelIngressEvent } from "../channels/message/ingress-hooks.js";
export { channelIngressRoutes } from "../channels/message-access/runtime.js";
export {
  meetsIdentifierAuthentication,
  type IdentifierAuthentication,
} from "../channels/message-access/identifier-authentication.js";
export {
  defineStableChannelIngressIdentity,
  identityEntryAuthenticationClassifier,
} from "../channels/message-access/runtime-identity.js";
export { readChannelIngressStoreAllowFromForDmPolicy } from "../channels/message-access/store-allow-from.js";
export { resolveChannelImplicitMentions } from "../config/implicit-mentions.js";
export type {
  ChannelIngressAccessGroupMembershipResolver,
  ChannelIngressCommandPresetInput,
  ChannelIngressConfigInput,
  ChannelIngressContextBinding,
  ChannelIngressEventPresetInput,
  ChannelIngressIdentityDescriptor,
  ChannelIngressIdentityAlias,
  ChannelIngressIdentityField,
  ChannelIngressIdentitySubjectInput,
  ChannelIngressRouteAccess,
  ChannelIngressRouteDescriptor,
  ChannelIngressResolver,
  ChannelIngressResolverMessageParams,
  ChannelMessageIngressCommandInput,
  CreateChannelIngressResolverParams,
  ResolvedChannelMessageIngress,
  ResolveChannelMessageIngressParams,
  ResolveStableChannelMessageIngressParams,
  StableChannelIngressIdentityParams,
} from "../channels/message-access/runtime-types.js";
export type {
  AccessGroupMembershipFact,
  ChannelIngressDecision,
  ChannelIngressEventInput,
  ChannelIngressIdentifierKind,
  ChannelIngressPolicyInput,
  ChannelIngressState,
  ChannelIngressStateInput,
  IngressReasonCode,
} from "../channels/message-access/types.js";
export type { ResolvedChannelImplicitMentions } from "../config/implicit-mentions.js";

function currentIngressInstance(): PluginInstanceHandle | undefined {
  const instance = pluginInstanceInvocation.getStore()?.instance;
  const owner = instance && getPluginInstanceOwner(instance);
  return owner?.instance?.hasActiveCall && owner.instance === instance && !owner.revoked
    ? owner.instance
    : undefined;
}

function registeredIngress(instance: PluginInstanceHandle | undefined, channelId: string) {
  const owner = instance?.owner;
  if (!instance?.hasActiveCall || instance.lifecycle.signal.aborted || !owner || owner.revoked) {
    return undefined;
  }
  const registry = getPluginRecordRegistry(owner.registry, owner.record);
  const registration = registry.channels.find(
    (entry) =>
      entry.pluginId === owner.record.id &&
      entry.plugin.id === channelId.trim() &&
      getPluginValueInstance(entry.plugin) === instance,
  );
  return registration?.captureReadAuthority?.()?.()
    ? registration.resolveChannelRuntime?.().inbound.ingress
    : undefined;
}

export function createChannelIngressResolver(
  base: CreateChannelIngressResolverParams,
): ChannelIngressResolver {
  const instance = currentIngressInstance();
  const policy = createChannelIngressPolicyResolver(base);
  const resolve = () => registeredIngress(instance, base.channelId)?.createResolver(base) ?? policy;
  return {
    message: (params) => resolve().message(params),
    command: (params) => resolve().command(params),
    event: (params) => resolve().event(params),
  };
}

export async function resolveChannelMessageIngress(
  params: ResolveChannelMessageIngressParams,
): Promise<ResolvedChannelMessageIngress> {
  const ingress = registeredIngress(currentIngressInstance(), params.channelId);
  return await (ingress ? ingress.resolve(params) : resolveChannelIngressPolicy(params));
}

export async function resolveStableChannelMessageIngress(
  params: ResolveStableChannelMessageIngressParams,
): Promise<ResolvedChannelMessageIngress> {
  const ingress = registeredIngress(currentIngressInstance(), params.channelId);
  return await (ingress
    ? ingress.resolveStable(params)
    : resolveStableChannelIngressPolicy(params));
}

type ChannelIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;

type StandardRawEventPayload = { version: 1; rawEvent: string };
type StandardRawEventAdmission<TInspection> =
  | { kind: "invalid"; message: string }
  | { kind: "durable" | (null extends TInspection ? "ignored" : never) };
type StandardRawEventIngressOptions<TRaw, TMetadata, TInspection> = Omit<
  CreateChannelIngressMonitorOptions<TRaw, string, StandardRawEventPayload, TMetadata>,
  | "admissionMode"
  | "drain"
  | "inspect"
  | "inspectAsync"
  | "payload"
  | "pollIntervalMs"
  | "retention"
> & {
  inspect: (raw: TRaw) => TInspection;
  payload: Omit<
    ChannelIngressMonitorPayloadCodec<TRaw, string, StandardRawEventPayload, TMetadata>,
    "storage" | "version"
  >;
  pollIntervalMs?: number;
  drain?: Omit<ChannelIngressMonitorDrainOptions<StandardRawEventPayload, TMetadata>, "startLimit">;
  classifyAdmissionError: (error: unknown) => string | undefined;
};

export function createStandardRawEventIngressMonitor<
  TRaw,
  TMetadata,
  TInspection extends ChannelIngressMonitorFacts | null,
>(options: StandardRawEventIngressOptions<TRaw, TMetadata, TInspection>) {
  const { classifyAdmissionError, createStoppedError, drain, payload, pollIntervalMs, ...base } =
    options;
  const stoppedError =
    createStoppedError ?? (() => new Error("Channel ingress monitor is stopped."));
  const monitor = createChannelIngressMonitor({
    ...base,
    inspect: options.inspect,
    payload: { ...payload, storage: "raw-event", version: 1 },
    pollIntervalMs: pollIntervalMs ?? 500,
    retention: "standard",
    drain: { ...drain, startLimit: 8 },
    admissionMode: "while-running",
    createStoppedError: stoppedError,
  });
  return {
    receive: async (raw: TRaw): Promise<StandardRawEventAdmission<TInspection>> => {
      if (!monitor.isRunning()) {
        throw stoppedError();
      }
      let facts: TInspection;
      try {
        facts = options.inspect(raw);
      } catch (error) {
        const message = classifyAdmissionError(error);
        if (message === undefined) {
          throw error;
        }
        return { kind: "invalid", message };
      }
      if (!facts) {
        return { kind: "ignored" } as StandardRawEventAdmission<TInspection>;
      }
      await monitor.admit(raw, { facts });
      return { kind: "durable" };
    },
    start: monitor.start,
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}

export function fanInChannelIngressLifecycles(
  inputs: readonly (ChannelIngressLifecycle | undefined)[],
): {
  lifecycle: ChannelIngressLifecycle | undefined;
  settle: () => Promise<void>;
  abandon: (error?: unknown) => Promise<void>;
  cancel: () => Promise<void>;
} {
  const lifecycles = inputs.filter((lifecycle) => lifecycle !== undefined);
  const first = lifecycles[0];
  if (!first) {
    return {
      lifecycle: undefined,
      settle: async () => {},
      abandon: async () => {},
      cancel: async () => {},
    };
  }

  let abortSignal = first.abortSignal;
  let retireClaimCancellation: (() => void) | undefined;
  if (lifecycles.length > 1) {
    const claims = AbortSignal.any(lifecycles.map((source) => source.abortSignal));
    const batch = new AbortController();
    const cancel = () => batch.abort(claims.reason);
    if (claims.aborted) {
      cancel();
    } else {
      claims.addEventListener("abort", cancel, { once: true });
      retireClaimCancellation = () => claims.removeEventListener("abort", cancel);
    }
    abortSignal = batch.signal;
  }

  let handedOff = false;
  let settledAll = false;
  const settleOnce = async (run: () => Promise<void>) => {
    if (settledAll) {
      return;
    }
    settledAll = true;
    try {
      await run();
    } finally {
      retireClaimCancellation?.();
    }
  };
  const fanOut = async (
    invoke: (lifecycle: ChannelIngressLifecycle) => void | Promise<void>,
    targets: readonly ChannelIngressLifecycle[] = lifecycles,
  ) => {
    const outcomes = await Promise.allSettled(
      targets.map(async (lifecycle) => await invoke(lifecycle)),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
  };
  let abandonAll = () => settleOnce(() => fanOut((lifecycle) => lifecycle.onAbandoned()));
  const dropAll = (reason: Parameters<NonNullable<ChannelIngressLifecycle["onDropped"]>>[0]) =>
    settleOnce(() => fanOut((lifecycle) => lifecycle.onDropped?.(reason)));
  const failEach = (targets: readonly ChannelIngressLifecycle[], error: unknown) =>
    fanOut(
      (lifecycle) => (lifecycle.onFailed ? lifecycle.onFailed(error) : lifecycle.onAbandoned()),
      targets,
    );
  const failAll = (error: unknown) => settleOnce(() => failEach(lifecycles, error));
  const adoptAll: ChannelIngressLifecycle["onAdopted"] = async (batch) => {
    // One reply takes custody of the whole batch. Keep the writes ordered,
    // but don't let shutdown of a later claim cancel an already adopted turn.
    retireClaimCancellation?.();
    for (const [index, lifecycle] of lifecycles.entries()) {
      try {
        // A nested batch inherits the outer prefix, even for its first claim.
        await lifecycle.onAdopted(index === 0 ? batch : { priorClaimAdopted: true });
      } catch (error) {
        await Promise.allSettled([settleOnce(() => failEach(lifecycles.slice(index), error))]);
        throw error;
      }
    }
  };
  const supportsCancellation = lifecycles.every((lifecycle) => lifecycle.onCancelled !== undefined);
  const supportsDrops = lifecycles.every((lifecycle) => lifecycle.onDropped !== undefined);
  const deferredHeartbeatIntervals = lifecycles
    .map((lifecycle) => lifecycle.deferredHeartbeatIntervalMs)
    .filter(
      (interval): interval is number =>
        interval !== undefined && Number.isFinite(interval) && interval > 0,
    );
  const cancelAll = () =>
    settleOnce(() =>
      fanOut((lifecycle) =>
        lifecycle.onCancelled ? lifecycle.onCancelled() : lifecycle.onAbandoned(),
      ),
    );
  return {
    lifecycle: {
      abortSignal,
      // Check the whole batch before its first write. After that point even
      // a disconnect must let every claim finish taking custody.
      assertDispatchable: () => {
        try {
          for (const lifecycle of lifecycles) {
            lifecycle.assertDispatchable?.();
          }
        } catch (error) {
          // Mailbox retirement carries no error. Give every claim the same
          // refusal so its owner can distinguish cancellation from failure.
          abandonAll = () => failAll(error);
          throw error;
        }
      },
      onAdopted: async (batch) => {
        handedOff = true;
        await adoptAll(batch);
      },
      onDeferred: () => {
        handedOff = true;
        for (const lifecycle of lifecycles) {
          lifecycle.onDeferred();
        }
      },
      onDeferredHeartbeat: () => {
        for (const lifecycle of lifecycles) {
          lifecycle.onDeferredHeartbeat?.();
        }
      },
      ...(deferredHeartbeatIntervals.length > 0
        ? { deferredHeartbeatIntervalMs: Math.min(...deferredHeartbeatIntervals) }
        : {}),
      onAdoptionFinalizing: () => {
        for (const lifecycle of lifecycles) {
          lifecycle.onAdoptionFinalizing();
        }
      },
      onFailed: async (error) => {
        handedOff = true;
        await failAll(error);
      },
      ...(supportsCancellation
        ? {
            onCancelled: async () => {
              handedOff = true;
              await cancelAll();
            },
          }
        : {}),
      onAbandoned: async () => {
        handedOff = true;
        await abandonAll();
      },
      ...(supportsDrops
        ? {
            onDropped: async (
              reason: Parameters<NonNullable<ChannelIngressLifecycle["onDropped"]>>[0],
            ) => {
              handedOff = true;
              await dropAll(reason);
            },
          }
        : {}),
    },
    settle: async () => {
      if (!handedOff) {
        handedOff = true;
        await adoptAll();
      }
    },
    abandon: async (error?: unknown) => {
      if (!handedOff) {
        handedOff = true;
        await (error === undefined ? abandonAll() : failAll(error));
      }
    },
    cancel: async () => {
      if (!handedOff) {
        handedOff = true;
        await cancelAll();
      }
    },
  };
}
