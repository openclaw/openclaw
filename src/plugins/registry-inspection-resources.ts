import {
  collectNestedErrorCandidates,
  materializeErrorStack,
} from "../infra/error-graph-internal.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getPluginInstance, type PluginInstanceHandle } from "./plugin-instance-scope.js";
import {
  collectRegistryInvocationInstances,
  PluginInvocationScope,
} from "./plugin-invocation-scope.js";
import { adoptPluginRegistryRecords, markPluginRegistriesRetired } from "./registry-lifecycle.js";
import {
  PluginRegistrationResourceSource,
  type RegistrationDisposer,
  type RegistrationCleanup,
} from "./registry-registration-resources.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  hasRetainedPluginRuntimeCloseError,
  PluginRuntimeCloseCompletedError,
} from "./runtime-close-error.js";

const inspections = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginRegistryInspectionResources"),
  () => new WeakMap<PluginRegistry, PluginRegistryInspectionResources>(),
);

export function getPluginRegistryInspectionResources(registry: PluginRegistry) {
  return inspections.get(registry);
}

function throwDisposalFailures(failures: Error[]): void {
  if (failures.length > 0) {
    for (const failure of failures.flatMap(collectNestedErrorCandidates)) {
      try {
        materializeErrorStack(failure);
      } catch {}
    }
    const Failure = failures.some(hasRetainedPluginRuntimeCloseError)
      ? AggregateError
      : PluginRuntimeCloseCompletedError;
    throw new Failure(failures, "Plugin inspection resources could not all be disposed");
  }
}

export class PluginRegistryInspectionResources {
  readonly #rollbackInstances = new Set<object>();
  readonly #source = new PluginRegistrationResourceSource(
    () => this.retire?.(this.#registry, this.#rollbackInstances),
    () => {
      this.retire = undefined;
      this.#registry = undefined;
      this.#rollbackInstances.clear();
      this.#adoptedInvocations = undefined;
    },
  );
  readonly #claim = this.#source.acquireClaim("inspection");
  readonly #registries = new Set<PluginRegistry>();
  readonly #dependencies = new WeakSet<PluginRegistryInspectionResources>();
  #registry?: PluginRegistry;
  #adoptedInvocations?: PluginInvocationScope;
  #release?: Promise<void>;

  constructor(
    private retire:
      | ((
          registry: PluginRegistry | undefined,
          rollbackInstances: ReadonlySet<object>,
        ) => Promise<void>)
      | undefined,
  ) {}

  attach(registry: PluginRegistry): void {
    if (this.#release) {
      throw new Error("Plugin inspection resources have been released");
    }
    this.#registry ??= registry;
    this.#registries.add(registry);
    inspections.set(registry, this);
  }

  register(pluginId: string, disposer: RegistrationDisposer): void {
    this.#source.register(pluginId, disposer);
  }

  runRegistration(pluginId: string, run: () => void, runCleanup?: RegistrationCleanup): void {
    this.#source.runRegistration(pluginId, run, runCleanup);
  }

  trackRegistration(pending: Promise<unknown>): void {
    this.#source.trackRegistration(pending);
  }

  rollback(pluginId: string, retire?: () => Promise<void>, instance?: object): void {
    if (instance) {
      this.#rollbackInstances.add(instance);
    }
    this.#source.rollback(pluginId, retire);
  }

  adoptRetainedRegistrations(previous: PluginRegistry): void {
    const source = inspections.get(previous);
    const registry = this.#registry;
    if (!source || !registry || source.#release || this.#release) {
      throw new Error("Plugin inspection handoff requires live source and successor registries");
    }
    if (source === this) {
      return;
    }
    for (const record of registry.plugins) {
      if (
        previous.plugins.includes(record) &&
        getPluginInstance(record)?.owner?.registry === previous
      ) {
        source.#source.transferRegistrationTo(record.id, this.#source);
      }
    }
    adoptPluginRegistryRecords(registry);
  }

  retainDependency(dependency: PluginRegistryInspectionResources): void {
    if (this.#release) {
      throw new Error("Plugin inspection resources have been released");
    }
    if (dependency !== this) {
      this.#source.retainDependency(() => dependency.retain());
      this.#dependencies.add(dependency);
    }
  }

  adoptInvocations(registry: PluginRegistry, donor: PluginRegistry | undefined): void {
    if (this.#release || this.#adoptedInvocations) {
      throw new Error("Plugin inspection invocation adoption is closed");
    }
    const primaryInstances = new Set(
      this.#registry?.plugins.flatMap((record) => {
        const instance = getPluginInstance(record);
        return instance ? [instance] : [];
      }) ?? [],
    );
    const borrowed = [...collectRegistryInvocationInstances(registry)].filter(
      (instance) => !primaryInstances.has(instance),
    );
    const donorSource = donor && getPluginRegistryInspectionResources(donor);
    let physical: { release: () => Promise<void> } | undefined;
    this.#source.retainDependency(() => ({
      release: async () => {
        this.#adoptedInvocations?.release();
        await physical?.release();
      },
    }));
    if (donorSource && donorSource !== this) {
      physical = donorSource.retain();
      this.#dependencies.add(donorSource);
    }
    this.#adoptedInvocations = new PluginInvocationScope(registry, borrowed, {
      retained: true,
      kind: "custody",
    });
  }

  wrapAdoptedValue<T>(value: T): T {
    if (!this.retire) {
      throw new Error("Plugin inspection resources have been released");
    }
    return this.#adoptedInvocations ? this.#adoptedInvocations.wrap(value) : value;
  }

  createInvocationScope(
    registry: PluginRegistry,
    instances: Iterable<PluginInstanceHandle> = collectRegistryInvocationInstances(registry),
  ): PluginInvocationScope {
    if (this.#release) {
      throw new Error("Plugin inspection resources have been released");
    }
    return new PluginInvocationScope(registry, instances, {
      retained: true,
      parent: this.#adoptedInvocations,
    });
  }

  coversSource(source: PluginRegistryInspectionResources): boolean {
    return source === this || this.#dependencies.has(source);
  }

  retain(): { release: () => Promise<void> } {
    if (this.#release) {
      throw new Error("Plugin inspection resources have been released");
    }
    const claim = this.#source.acquireClaim("borrower");
    let release: Promise<void> | undefined;
    return { release: () => (release ??= claim.release().then(throwDisposalFailures)) };
  }

  release(): Promise<void> {
    if (!this.#release) {
      this.#release = this.#claim.release().then(throwDisposalFailures);
      markPluginRegistriesRetired(this.#registries);
      this.#registries.clear();
    }
    return this.#release;
  }
}
