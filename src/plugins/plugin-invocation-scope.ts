import { runWithAsyncStore } from "../shared/async-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import {
  getPluginInstance,
  getPluginValueInstance,
  pluginInvocationContext,
  type PluginInstanceHandle,
  type PluginInvocationBinding,
  type PluginInvocationContext,
} from "./plugin-instance-scope.js";
import type { PluginInstanceConsumer } from "./plugin-instance.types.js";
import type { PluginRegistry } from "./registry-types.js";

export async function runPluginCleanupScope<T>(values: readonly object[], run: () => Promise<T>) {
  const instances = new Set(
    values.map(getPluginValueInstance).filter((instance) => instance !== undefined),
  );
  const parent = pluginInvocationContext.getStore();
  let released = false;
  const bindings = new Map(
    [...instances].map((instance) => [
      instance,
      {
        run: <R>(operation: () => R) => instance.runCleanup(operation),
        wrap: <R>(value: R) => instance.wrap(value),
      },
    ]),
  );
  try {
    return await runWithAsyncStore(
      pluginInvocationContext,
      {
        lookup: (instance) =>
          (released ? undefined : bindings.get(instance)) ?? parent?.lookup(instance),
        retainInvocation: (instance) => {
          if (!released) {
            parent?.retainInvocation?.(instance);
          }
        },
      },
      run,
    );
  } finally {
    released = true;
  }
}

export class PluginInvocationScope {
  private readonly bindings: Map<PluginInstanceHandle, PluginInvocationBinding>;
  private readonly consumers?: Map<PluginInstanceHandle, PluginInstanceConsumer>;
  private readonly work?: {
    instances: Iterable<PluginInstanceHandle>;
    prepared?: ReadonlySet<PluginInstanceHandle>;
    retain: (instance: PluginInstanceHandle) => void;
  };
  private readonly parent?: PluginInvocationContext;
  private readonly ownTurn?: () => boolean;
  private readonly turns = new Set<() => boolean>();
  private readonly registryByInstance?: ReadonlyMap<PluginInstanceHandle, PluginRegistry>;
  private released = false;

  constructor(
    readonly registry: PluginRegistry,
    instances: Iterable<PluginInstanceHandle>,
    options: {
      retained?: boolean | ((instance: PluginInstanceHandle) => boolean);
      work?: PluginInvocationScope["work"];
      parent?: PluginInvocationContext;
      canHandOver?: () => boolean;
      kind?: "work" | "custody";
      registryByInstance?: ReadonlyMap<PluginInstanceHandle, PluginRegistry>;
    } = {},
  ) {
    this.bindings = new Map();
    this.consumers = options.retained ? new Map() : undefined;
    this.work = options.work;
    this.parent = options.parent ?? pluginInvocationContext.getStore();
    this.ownTurn = options.canHandOver;
    this.registryByInstance = options.registryByInstance;
    const consumerKind = options.kind ?? "work";
    const invoke = <T>(run: () => T): T => this.run(run);
    try {
      for (const instance of instances) {
        if (this.bindings.has(instance)) {
          continue;
        }
        const instanceRegistry = options.registryByInstance?.get(instance) ?? registry;
        if (
          this.consumers &&
          (typeof options.retained !== "function" || options.retained(instance))
        ) {
          const acquire = () =>
            instance.retainConsumer(invoke, instanceRegistry, consumerKind, {
              reason: "invocation-scope",
            });
          const parent = options.parent?.lookup(instance);
          const consumer = parent ? parent.run(acquire) : acquire();
          this.consumers.set(instance, consumer);
          this.bindings.set(instance, consumer);
        } else if (!this.work) {
          this.bindings.set(instance, {
            run: (run) => this.run(() => instance.runInRegistry(instanceRegistry, run)),
            wrap: instance.createRegistryView(instanceRegistry, invoke),
          });
        }
      }
    } catch (error) {
      this.release();
      throw error;
    }
  }

  readonly canYieldPreparedWork = (instance: PluginInstanceHandle): boolean =>
    !this.released &&
    (!this.ownTurn || this.ownTurn()) &&
    this.work?.prepared?.has(instance) === true &&
    !this.consumers?.has(instance) &&
    (!this.parent?.retainedInstances?.includes(instance) ||
      this.parent.canYieldPreparedWork?.(instance) === true);

  readonly canHandOver = (): boolean =>
    this.ownTurn
      ? this.ownTurn()
      : [...this.turns].some((canHandOver) => canHandOver()) ||
        (!this.work && this.parent?.canHandOver?.() === true);

  readonly admitTurn = (canHandOver: () => boolean): (() => void) | undefined => {
    if (!this.ownTurn) {
      this.turns.add(canHandOver);
      const leaveParent = this.parent?.admitTurn?.(canHandOver);
      return () => {
        this.turns.delete(canHandOver);
        leaveParent?.();
      };
    }
    return undefined;
  };

  get retainedInstances(): readonly PluginInstanceHandle[] {
    return this.released
      ? []
      : [
          ...new Set([
            ...(this.consumers?.keys() ?? []),
            ...(this.work?.instances ?? []),
            ...(this.parent?.retainedInstances ?? []),
          ]),
        ];
  }

  get pendingReplacementInstances(): readonly PluginInstanceHandle[] {
    return this.retainedInstances.filter((instance) => instance.replacementPending);
  }

  get holdsPendingReplacement(): boolean {
    return this.pendingReplacementInstances.length > 0;
  }

  retainInvocation(instance: PluginInstanceHandle): void {
    if (!this.released) {
      if (!this.consumers?.has(instance)) {
        this.work?.retain(instance);
      }
      this.parent?.retainInvocation?.(instance);
    }
  }

  lookup(instance: PluginInstanceHandle): PluginInvocationBinding | undefined {
    if (this.released) {
      return undefined;
    }
    let binding = this.bindings.get(instance);
    const registry = this.registryByInstance?.get(instance);
    if (!binding && this.work && registry) {
      binding = {
        run: (run) => this.run(() => instance.runInRegistry(registry, run)),
        wrap: instance.createRegistryView(registry, (run) => this.run(run)),
      };
      this.bindings.set(instance, binding);
    }
    return binding;
  }

  run<T>(run: () => T): T {
    if (this.released) {
      return run();
    }
    if (this.consumers?.size && pluginInvocationContext.getStore() !== this) {
      return pluginInstanceInvocation.exit(() =>
        runWithAsyncStore(pluginInvocationContext, this, run),
      );
    }
    return runWithAsyncStore(pluginInvocationContext, this, run);
  }

  wrap<T>(value: T): T {
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
      return value;
    }
    const instance = getPluginValueInstance(value);
    return instance ? (this.lookup(instance)?.wrap(value) ?? value) : value;
  }

  beginCleanup(): { scope: PluginInvocationScope; release: () => Promise<void> } {
    if (this.released) {
      return { scope: new PluginInvocationScope(this.registry, []), release: async () => {} };
    }
    const cleanup = new PluginInvocationScope(
      this.registry,
      [...this.bindings.keys()].filter((instance) => !this.consumers?.has(instance)),
    );
    const finished = createDeferredCore();
    const closed = Promise.all(
      [...(this.consumers ?? [])].map(([instance, consumer]) =>
        consumer.close(() => {
          const teardown = pluginInstanceInvocation.getStore();
          if (!teardown) {
            throw new Error("Plugin consumer cleanup has no invocation");
          }
          const run = <T>(operation: () => T): T =>
            cleanup.released
              ? instance.run(operation)
              : cleanup.run(() =>
                  pluginInstanceInvocation.run(teardown, () => instance.runCleanup(operation)),
                );
          cleanup.bindings.set(instance, {
            run,
            wrap: instance.createRegistryView(this.registry, run),
          });
          return finished.promise;
        }),
      ),
    );
    void closed.catch(() => {});
    this.released = true;
    this.bindings.clear();
    return {
      scope: cleanup,
      release: async () => {
        cleanup.release();
        finished.resolve();
        await closed;
      },
    };
  }

  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    this.bindings.clear();
    for (const consumer of this.consumers?.values() ?? []) {
      consumer.release();
    }
  }
}

export function collectRegistryInvocationInstances(
  registry: PluginRegistry,
  overlapOnly = false,
): Set<PluginInstanceHandle> {
  const instances = new Set<PluginInstanceHandle>();
  const add = (instance: PluginInstanceHandle | undefined) => {
    if (instance && (!overlapOnly || instance.owner?.record.generationOverlap === true)) {
      instances.add(instance);
    }
  };
  for (const record of registry.plugins) {
    if (record.status === "loaded") {
      add(getPluginInstance(record));
    }
  }
  for (const { host } of registry.decisionProviders) {
    add(getPluginInstance(host.record));
  }
  for (const { borrowedRuntimeRecord } of registry.channels) {
    if (borrowedRuntimeRecord) {
      add(getPluginInstance(borrowedRuntimeRecord));
    }
  }
  for (const { factory } of registry.tools) {
    add(getPluginValueInstance(factory));
  }
  for (const { plugin } of registry.channels) {
    add(getPluginValueInstance(plugin));
  }
  for (const { factory } of registry.contextEngines.values()) {
    add(getPluginValueInstance(factory));
  }
  for (const { presenter } of registry.widgetPresenters) {
    add(getPluginValueInstance(presenter));
  }
  for (const { supplement } of registry.memoryCorpusSupplements) {
    add(getPluginValueInstance(supplement));
  }
  for (const { prepare } of registry.memoryPromptPreparations) {
    add(getPluginValueInstance(prepare));
  }
  for (const { builder } of registry.memoryPromptSupplements) {
    add(getPluginValueInstance(builder));
  }
  return instances;
}
