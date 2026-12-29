import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { pluginInvocationContext } from "../plugins/plugin-instance-scope.js";
import {
  collectRegistryInvocationInstances,
  PluginInvocationScope,
} from "../plugins/plugin-invocation-scope.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  aggregatePluginRuntimeCloseErrors,
  hasRetainedPluginRuntimeCloseError,
} from "../plugins/runtime-close-error.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { capturePreparedModelRuntimeLifetime } from "./prepared-model-runtime.lifecycle.js";
import type {
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimeResourceClaim,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";
import { releaseRuntimePluginWork, retainRuntimePluginWork } from "./runtime-plugin-work.js";
import {
  acquireAgentRuntimePluginRegistry,
  type AcquiredAgentRuntimePluginRegistry,
} from "./runtime-plugins.js";

const state = resolveGlobalSingleton(
  Symbol.for("openclaw.ephemeralPreparedRegistryResources"),
  () => ({
    views: new Set<PreparedRegistryResources>(),
    registries: new WeakMap<PluginRegistry, PreparedRegistryResources>(),
  }),
);

class PreparedRegistryResources {
  private readonly completion = createDeferredCore();
  private readonly releases = new Set<Promise<void>>();
  private readonly failures: unknown[] = [];
  private claims = 0;
  private closed = false;
  private finishing = false;

  constructor(
    private readonly acquired: Extract<AcquiredAgentRuntimePluginRegistry, { resources: unknown }>,
  ) {
    state.views.add(this);
    state.registries.set(acquired.registry, this);
  }

  get primaryRegistry(): PluginRegistry {
    return this.acquired.primaryRegistry;
  }

  assertOpen(): void {
    if (this.closed) {
      throw new Error("Prepared plugin registry resources have been released");
    }
  }

  retain(): PreparedModelRuntimeResourceClaim {
    this.assertOpen();
    const claim = this.acquired.resources.retain();
    this.claims++;
    let release: Promise<void> | undefined;
    return {
      release: () => {
        if (!release) {
          const completion = createDeferredCore();
          release = completion.promise;
          const pending = this.trackRelease(claim.release);
          this.claims--;
          void (this.claims === 0 ? this.close() : pending).then(
            completion.resolve,
            completion.reject,
          );
        }
        return release;
      },
    };
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      void this.trackRelease(this.acquired.releaseRegistry);
    }
    if (this.claims === 0 && !this.finishing) {
      this.finishing = true;
      void (async () => {
        while (this.releases.size > 0) {
          await Promise.all(this.releases);
        }
        if (this.failures.length > 0) {
          this.completion.reject(
            aggregatePluginRuntimeCloseErrors(
              this.failures,
              "Prepared plugin resources failed to close",
            ),
          );
        } else {
          state.views.delete(this);
          this.completion.resolve();
        }
      })();
    }
    return this.completion.promise;
  }

  private trackRelease(release: () => Promise<void>): Promise<void> {
    const operation = createDeferredCore();
    const pending = operation.promise
      .catch((error: unknown) => {
        this.failures.push(error);
      })
      .finally(() => this.releases.delete(pending));
    this.releases.add(pending);
    try {
      operation.resolve(release());
    } catch (error) {
      operation.reject(error);
    }
    return pending;
  }
}

export class PreparedModelRuntimeBuildResources {
  private readonly registries = new Set<PluginRegistry>();
  private readonly releases = new AsyncDisposableStack();

  constructor(
    private readonly retainPhysicalRegistry: (
      registry: PluginRegistry,
    ) => (() => void | Promise<void>) | undefined,
  ) {}

  private assertOpen(): void {
    if (this.releases.disposed) {
      throw new Error("Prepared registry construction resources have been released");
    }
  }

  retainRegistry(registry: PluginRegistry): void {
    this.assertOpen();
    if (this.registries.has(registry)) {
      return;
    }
    const release = this.retainPhysicalRegistry(registry);
    let releaseWork = () => {};
    let completion: Promise<void> | undefined;
    const releaseClaim = () => (completion ??= releaseRuntimePluginWork(release, releaseWork));
    this.releases.defer(releaseClaim);
    try {
      releaseWork = retainRuntimePluginWork([registry], "prepared-construction");
    } catch (error) {
      void releaseClaim().catch(() => {});
      throw error;
    }
    this.registries.add(registry);
  }

  retainGeneration(generation: PreparedModelRuntimePluginGeneration | undefined): void {
    for (const registry of [generation?.pluginRegistry, generation?.inboundPluginRegistry]) {
      if (registry) {
        this.retainRegistry(registry);
      }
    }
  }

  async load(
    params: Parameters<typeof acquireAgentRuntimePluginRegistry>[0],
    onPrimaryRegistry: (registry: PluginRegistry) => void,
  ): Promise<PluginRegistry> {
    this.assertOpen();
    const assertLifetime = capturePreparedModelRuntimeLifetime();
    const acquired = await acquireAgentRuntimePluginRegistry(params);
    if ("resources" in acquired) {
      const resources = new PreparedRegistryResources(acquired);
      try {
        assertLifetime();
        this.retainRegistry(acquired.registry);
        acquired.releaseWork();
      } catch (error) {
        await releaseRuntimePluginWork(() => resources.close(), acquired.releaseWork);
        throw error;
      }
    } else {
      this.retainRegistry(acquired.registry);
    }
    onPrimaryRegistry(
      state.registries.get(acquired.registry)?.primaryRegistry ?? acquired.primaryRegistry,
    );
    return acquired.registry;
  }

  [Symbol.asyncDispose](): Promise<void> {
    this.registries.clear();
    return this.releases.disposeAsync();
  }
}

export function retainPreparedModelRuntimeSnapshotResources(
  snapshot: Pick<PreparedModelRuntimeSnapshot, "pluginRegistry">,
): (PreparedModelRuntimeResourceClaim & { assertOpen: () => void }) | undefined {
  const resources = snapshot.pluginRegistry && state.registries.get(snapshot.pluginRegistry);
  if (!resources) {
    return undefined;
  }
  const claim = resources.retain();
  return { release: claim.release, assertOpen: () => resources.assertOpen() };
}

export function acquirePreparedModelRuntimeSnapshotInvocation(
  snapshot: Pick<PreparedModelRuntimeSnapshot, "pluginRegistry">,
) {
  const registry = snapshot.pluginRegistry;
  if (registry) {
    state.registries.get(registry)?.assertOpen();
  }
  const overlapInstances = registry && collectRegistryInvocationInstances(registry, true);
  const scope =
    registry && overlapInstances?.size
      ? new PluginInvocationScope(registry, overlapInstances, {
          retained: true,
          parent: pluginInvocationContext.getStore(),
        })
      : undefined;
  let claim: ReturnType<typeof retainPreparedModelRuntimeSnapshotResources>;
  try {
    claim = retainPreparedModelRuntimeSnapshotResources(snapshot);
  } catch (error) {
    scope?.release();
    throw error;
  }
  let release: Promise<void> | undefined;
  const assertOpen = () => {
    if (release) {
      throw new Error("Prepared snapshot invocation has been released");
    }
    claim?.assertOpen();
  };
  return {
    assertOpen,
    run<T>(run: () => T): T {
      assertOpen();
      return scope ? scope.run(run) : run();
    },
    release() {
      if (!release) {
        scope?.release();
        release = claim?.release() ?? Promise.resolve();
      }
      return release;
    },
  };
}

export async function closeEphemeralPreparedModelRuntimeResources(): Promise<void> {
  const results = await Promise.allSettled(
    [...state.views].map(async (view) => {
      try {
        await view.close();
      } catch (error) {
        if (hasRetainedPluginRuntimeCloseError(error) || state.views.delete(view)) {
          throw error;
        }
      }
    }),
  );
  throwSettledAggregate(results, "Prepared plugin resources failed to close");
}
