import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import { createPluginValueInstances } from "./plugin-instance-owned-values.js";
import type {
  PluginInvocationInstance,
  PluginInstanceResource,
  PluginInstanceConsumer,
  PluginInstanceDisposalResult,
  PluginInstanceExecution,
  PluginRetentionSnapshot,
  PluginRetentionReason,
  PluginRetentionOwner,
  PluginWorkRelease,
} from "./plugin-instance.types.js";
import type { PluginReplacementOperation } from "./plugin-replacement-operation.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";

export type PluginInstanceCall = {
  registry?: PluginRegistry;
  cleanup: boolean;
  ownerJoined: boolean;
  ownerLifetime?: true;
  joinedByServiceStop?: true;
};

export type PluginInstanceConsumerState = {
  active: boolean;
  registry?: PluginRegistry;
  kind: "work" | "custody";
};

/** Runtime consumers retain capabilities, never the concrete loader implementation. */
export interface PluginInstanceHandle extends PluginInvocationInstance, PluginInstanceExecution {
  readonly disposing: boolean;
  readonly acceptingCalls: boolean;
  readonly replacementPending: boolean;
  readonly hasRetainedConsumers: boolean;
  readonly owner?: PluginInstanceOwner;
  toolRegistrationComplete: boolean;
  runConsumer<T>(consume: () => T): T;
  retainOwnerWork(): { run<T>(run: () => T): T; release(this: void): void };
  markServiceSchedulerCall(): void;
  adopt<T>(value: T): T;
  admitFactory(
    factory: (...args: never[]) => unknown,
    resultCallbacks?: "tool" | readonly PropertyKey[],
  ): void;
  retainWork(reason?: PluginRetentionReason): PluginWorkRelease;
  retentionSnapshot(options?: { limit?: number; includeOwners?: boolean }): PluginRetentionSnapshot;
  readonly retainedWorkCount: number;
  readonly ordinaryCallCount: number;
  readonly admittedWorkCount: number;
  waitForAdmittedWork(signal: AbortSignal): Promise<void>;
  waitForRetainedWork(
    signal: AbortSignal,
    options?: { includeConsumers?: boolean; includeCalls?: boolean },
  ): Promise<void>;
  waitForIdle(signal: AbortSignal): Promise<void>;
  reserveReplacement(operation?: PluginReplacementOperation): () => void;
  retainConsumer(
    invoke?: <T>(run: () => T) => T,
    registry?: PluginRegistry,
    kind?: "work" | "custody",
    diagnostics?: { reason?: PluginRetentionReason; owner?: PluginRetentionOwner },
  ): PluginInstanceConsumer;
  runInRegistry<T>(
    registry: PluginRegistry | undefined,
    run: () => T,
    options?: { joinDisposal?: boolean },
  ): T;
  createRegistryView(registry: PluginRegistry, invoke: <T>(run: () => T) => T): <T>(value: T) => T;
  drain(options?: {
    includeConsumers?: boolean;
    signal?: AbortSignal;
  }): Promise<PluginInstanceDisposalResult>;
  resume(): void;
  onResume(wake: () => void): () => void;
}

export type PluginInvocationBinding = {
  run: <T>(run: () => T) => T;
  wrap: <T>(value: T) => T;
};

export type PluginInvocationContext = {
  readonly retainedInstances?: readonly PluginInstanceHandle[];
  readonly holdsPendingReplacement?: boolean;
  readonly pendingReplacementInstances?: readonly PluginInstanceHandle[];
  lookup: (instance: PluginInstanceHandle) => PluginInvocationBinding | undefined;
  retainInvocation?: (instance: PluginInstanceHandle) => void;
};

export type PluginInstanceOwner = {
  record: PluginRecord;
  instance?: PluginInstanceHandle;
  incarnationId?: string;
} & (
  | { revoked: false; registry: PluginRegistry }
  | { revoked: true; registry: PluginRegistry | undefined }
);
// SDK source transforms and native core chunks must observe the same exact owner.
export const pluginInstanceState = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginInstanceState"),
  () => ({
    records: new WeakMap<PluginRecord | PluginInstanceResource, PluginInstanceOwner>(),
    values: createPluginValueInstances<PluginInstanceHandle>(),
  }),
);

export const pluginInvocationContext = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginInvocationContext"),
  () => new AsyncLocalStorage<PluginInvocationContext>(),
);

/** Host-owned work admits a fresh plugin call without inheriting a finished turn's lease. */
export function runOutsidePluginInvocationScope<T>(run: () => T): T {
  return pluginInvocationContext.exit(() => pluginInstanceInvocation.exit(run));
}

/** Compatibility query for callers holding a published plugin invocation context. */
/** A refused host caller may await replacement, but never if the reload may be awaiting it. */
export function createPluginInstanceCallRefusal(
  pluginId: string,
  accepting: boolean,
  settled: Promise<void> | undefined,
): PluginInstanceUnavailableError {
  const replacement =
    settled &&
    !accepting &&
    !pluginInstanceInvocation.getStore() &&
    !currentPluginWorkHoldsPendingReplacement()
      ? settled
      : undefined;
  return new PluginInstanceUnavailableError(pluginId, replacement);
}

export function currentPluginWorkHoldsPendingReplacement(): boolean {
  return (
    currentPluginWorkPendingReplacements().length > 0 ||
    pluginInvocationContext.getStore()?.holdsPendingReplacement === true
  );
}

/** Enumerate only live invocation/consumer holds, never a plugin-id match. */
export function currentPluginWorkPendingReplacements(): readonly Pick<
  PluginInvocationInstance,
  "pluginId"
>[] {
  const call = pluginInstanceInvocation.getStore();
  const instance = call?.instance;
  return [
    ...new Set([
      ...(instance && call && instance.holdsPendingReplacement(call.token) ? [instance] : []),
      ...(pluginInvocationContext.getStore()?.pendingReplacementInstances ?? []),
    ]),
  ];
}

export function resolvePluginInstanceOwner(record: PluginRecord, registry: PluginRegistry) {
  let owner = pluginInstanceState.records.get(record);
  if (!owner) {
    owner = { record, registry, revoked: false };
    pluginInstanceState.records.set(record, owner);
  }
  return owner;
}

/** Record and resource keys resolve the same owner through adoption and failed registration. */
export function getPluginInstanceOwner(
  instance: PluginInstanceResource,
): PluginInstanceOwner | undefined {
  return pluginInstanceState.records.get(instance);
}

/**
 * Checks the exact invocation authority currently carrying plugin runtime scope.
 *
 * A plugin ID is stable across replacement, so it cannot fence delayed work by
 * itself. The invocation token and instance lifecycle together identify the
 * still-admitted instance that may read prepared capability inputs.
 */
export function hasCurrentPluginInstanceAuthority(pluginId: string): boolean {
  const current = pluginInstanceInvocation.getStore();
  // SAFETY: PluginInstance is the only producer of this private invocation scope.
  const instance = current?.instance as PluginInstanceHandle | undefined;
  return (
    instance?.pluginId === pluginId &&
    instance.hasActiveCall &&
    !instance.owner?.revoked &&
    !instance.lifecycle.signal.aborted
  );
}

/**
 * Captures the plugin instance carrying runtime scope for a multi-step effect: its registry
 * record (manifest facts) and a guard that throws once that instance is replaced, revoked,
 * or disposed, or when called from another instance's scope. Undefined outside a plugin call.
 */
export function captureCurrentPluginInstanceAuthority():
  | { record: PluginRecord; assertCurrent: () => void }
  | undefined {
  // SAFETY: PluginInstance is the only producer of this private invocation scope.
  const instance = pluginInstanceInvocation.getStore()?.instance as
    | PluginInstanceHandle
    | undefined;
  const record = instance?.owner?.record;
  if (!instance || !record) {
    return undefined;
  }
  return {
    record,
    assertCurrent: () => {
      if (
        pluginInstanceInvocation.getStore()?.instance !== instance ||
        !hasCurrentPluginInstanceAuthority(instance.pluginId)
      ) {
        throw new PluginInstanceUnavailableError(instance.pluginId);
      }
    },
  };
}

/** Direct SDK registrars retain the same owner as registrations made through api. */
export function wrapCurrentPluginInstance<T>(value: T, host?: (value: T) => T): T {
  const owner = pluginInstanceInvocation.getStore()?.instance;
  return owner ? owner.wrap(value) : host ? host(value) : value;
}

/** Host callback records retain their plugin owner without taking ownership of caller data. */
export function bindCurrentPluginInstanceCallbacks<T extends object | undefined>(callbacks: T): T {
  const owner = pluginInstanceInvocation.getStore()?.instance;
  if (!owner || !callbacks) {
    return callbacks;
  }
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(callbacks);
  const seen = new Set(Reflect.ownKeys(descriptors));
  // Class adapters publish methods on their prototypes, not on the instance.
  for (
    let prototype = Object.getPrototypeOf(callbacks);
    prototype && prototype !== Object.prototype;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    for (const key of Reflect.ownKeys(prototype)) {
      if (key === "constructor" || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)!;
      if (typeof descriptor.value === "function" || descriptor.get || descriptor.set) {
        Object.defineProperty(descriptors, key, {
          value: descriptor,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      }
    }
  }
  const bound = Object.create(Object.getPrototypeOf(callbacks));
  const bindCallback = <V>(value: V): V =>
    typeof value === "function"
      ? new Proxy(value, {
          apply: (target, receiver, args) =>
            owner.run(() => Reflect.apply(target, receiver === bound ? callbacks : receiver, args)),
        })
      : value;
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key]!;
    if (descriptor.get) {
      // oxlint-disable-next-line typescript/unbound-method -- The proxy supplies the original accessor receiver via Reflect.apply.
      descriptor.get = new Proxy(descriptor.get, {
        apply: (target, receiver, args) =>
          owner.run(() =>
            bindCallback(Reflect.apply(target, receiver === bound ? callbacks : receiver, args)),
          ),
      });
    }
    if (descriptor.set) {
      // oxlint-disable-next-line typescript/unbound-method -- bindCallback restores the original receiver via Reflect.apply.
      descriptor.set = bindCallback(descriptor.set);
    }
    if ("value" in descriptor) {
      descriptor.value = bindCallback(descriptor.value);
    }
  }
  // Payloads and results keep their exact identities; only the callback view's
  // receiver maps back to the original adapter, including its private fields.
  return Object.defineProperties(bound, descriptors);
}

/** Teardown admission comes from the host owner, never a plugin method name. */
export function runPluginCleanup<T>(value: object, run: () => T): T {
  const instance = pluginInstanceState.values.get(value);
  return instance ? instance.runCleanup(run) : run();
}

/** Named SDK slots share only within the exact managed plugin instance. */
export function getPluginInstanceRuntimeSlot(
  key: string | symbol,
): { runtime: unknown } | undefined {
  const owner = pluginInstanceInvocation.getStore()?.instance;
  if (!owner) {
    return undefined;
  }
  let slot = owner.slots.get(key);
  if (!slot) {
    owner.slots.set(key, (slot = { runtime: null }));
  }
  return slot;
}

export function getPluginInstance(record: PluginRecord): PluginInstanceHandle | undefined {
  return pluginInstanceState.records.get(record)?.instance;
}

/**
 * Digest of a live instance's captured plugin generation source. Core-bundled plugins load
 * host-owned modules and have none; `getPluginInstanceCodeIdentity` covers both.
 */
export function getPluginInstanceSourceDigest(record: PluginRecord): string | undefined {
  return getPluginInstanceIncarnation(record)
    ? pluginInstanceState.records.get(record)?.instance?.sourceDigest
    : undefined;
}

/** Process-local exact-instance identity, preserved by adoption, never reconstructed on reload. */
export function getPluginInstanceIncarnation(record: PluginRecord): string | undefined {
  const owner = pluginInstanceState.records.get(record);
  if (
    !owner?.instance ||
    owner.revoked ||
    !owner.instance.acceptingCalls ||
    owner.instance.lifecycle.signal.aborted
  ) {
    return undefined;
  }
  return (owner.incarnationId ??= randomUUID());
}

/** Exact owner of a callable public view; never inferred from a plugin id or path. */
export function getPluginValueInstance(value: object): PluginInstanceHandle | undefined {
  return pluginInstanceState.values.get(value);
}

/** Only a view's creating instance may restore the original passed back to it. */
export function getPluginOriginalValue(
  value: object,
  instance: PluginInstanceHandle,
): object | undefined {
  return pluginInstanceState.values.getOriginal(value, instance);
}

/** The caller must have created this object; foreign plugin objects remain unmodified. */
export function setPluginOriginalValue(
  value: object,
  original: object,
  instance: PluginInstanceHandle,
): void {
  pluginInstanceState.values.setOriginal(value, original, instance);
}

/** Host consumers retain the exact stream owner until their terminal work settles. */
export function runPluginStreamConsumer<T>(stream: object, consume: () => T): T {
  const instance = getPluginValueInstance(stream);
  return instance ? instance.runConsumer(consume) : consume();
}
