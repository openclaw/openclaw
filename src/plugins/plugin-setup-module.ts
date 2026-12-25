import { isMainThread } from "node:worker_threads";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import {
  getPluginCache,
  getPluginCacheRetirementSignal,
  retainPluginCache,
  retirePluginCacheInstance,
  withPluginCache,
  type PluginCache,
} from "./plugin-cache.js";
import {
  hasPluginGenerationSourceCustody,
  withPluginGenerationSourceCustody,
} from "./plugin-generation-source-lookup.js";
import type { PreparedPluginGenerationArtifact } from "./plugin-generation-worker.js";
import { isPluginSourceAcquisitionError } from "./plugin-instance-error.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { PluginInstance } from "./plugin-instance.js";
import { resolveBundledPluginStateOperationCapture } from "./plugin-state-operation-module-loader.js";
import { preparePluginLoaderAliases } from "./sdk-alias.js";

export class PluginSetupPreparationRequiredError extends Error {
  constructor(
    readonly record: PluginManifestRecord,
    readonly source: string,
    readonly rootDir: string,
    readonly stateOperations?: false,
    readonly configRepairOnly?: boolean,
    readonly cache: PluginCache = getPluginCache(),
  ) {
    super(`Plugin ${record.id} Doctor source must be prepared before loading`);
  }
}

export async function withPreparedPluginSetupRead<T>(read: () => T): Promise<T> {
  return withPluginGenerationSourceCustody(() =>
    withPluginSetupPreparation({}, async ({ cache, assertCurrent }) => {
      for (;;) {
        try {
          return read();
        } catch (error) {
          if (!(error instanceof PluginSetupPreparationRequiredError)) {
            throw error;
          }
          await withPluginCache(error.cache, () =>
            preparePluginSetupModuleLoader(error.record, error.source, error.rootDir, {
              stateOperations: error.stateOperations,
              configRepairOnly: error.configRepairOnly,
              assertCurrent: () => withPluginCache(cache, assertCurrent),
            }),
          );
          assertCurrent();
        }
      }
    }),
  );
}

function setupKey(
  record: PluginManifestRecord,
  source: string,
  { stateOperations, configRepairOnly }: SetupOptions,
) {
  return `setup:${record.id}:${source}${configRepairOnly ? ":config-repair" : stateOperations === false ? ":no-state-operations" : ""}`;
}

type SetupOptions = { stateOperations?: false; configRepairOnly?: boolean };

export function getPluginSetupModuleLoader(
  record: PluginManifestRecord,
  source: string,
  rootDir: string,
  options: SetupOptions & {
    // null means a bundled scan found no operation files. Bind without a
    // second scan, but keep the caller's state-operations policy in the cache key.
    preparedArtifact?: PreparedPluginGenerationArtifact | null;
  } = {},
) {
  const cache = getPluginCache();
  const key = setupKey(record, source, options);
  const cached = cache.setupModules.get(key);
  if (cached?.setupPreparationFailure) {
    throw cached.setupPreparationFailure;
  }
  if (!cached && cache.retirement) {
    throw new Error(`Plugin ${record.id} setup inventory has retired`);
  }
  if (
    !cached &&
    hasPluginGenerationSourceCustody() &&
    options.preparedArtifact === undefined &&
    isMainThread &&
    (record.origin !== "bundled" ||
      (options.stateOperations !== false &&
        !isEmbeddedStandaloneModule(source) &&
        resolveBundledPluginStateOperationCapture({ rootDir, source })))
  ) {
    throw new PluginSetupPreparationRequiredError(
      record,
      source,
      rootDir,
      options.stateOperations,
      options.configRepairOnly,
      cache,
    );
  }
  const instance = cached ?? new PluginInstance(record.id, { cache });
  const discard = () => {
    if (instance.controlPlaneInitialized) {
      return;
    }
    if (cache.setupModules.get(key) === instance) {
      cache.setupModules.delete(key);
    }
    void retirePluginCacheInstance(instance, cache).catch(() => {});
  };
  const discardOnFailure = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      discard();
      throw error;
    }
  };
  if (!cached) {
    cache.setupModules.set(key, instance);
    discardOnFailure(() => {
      bindPluginInstanceModuleLoader({
        instance,
        origin: record.origin,
        source,
        rootDir,
        stateOperations: options.preparedArtifact === null ? false : options.stateOperations,
        preparedArtifact: options.preparedArtifact ?? undefined,
      });
    });
  }
  return Object.assign((entry: string) => discardOnFailure(() => instance.loadModule(entry)), {
    initialize<T>(this: void, run: () => T): T {
      return discardOnFailure(() => {
        const result = run();
        instance.controlPlaneInitialized = true;
        return result;
      });
    },
  });
}

export async function withPluginSetupPreparation<T>(
  options: { assertCurrent?: () => void; signal?: AbortSignal },
  run: (scope: {
    cache: ReturnType<typeof getPluginCache>;
    assertCurrent: () => void;
  }) => Promise<T>,
): Promise<T> {
  const cache = getPluginCache();
  const metadata = cache.metadata;
  const signal = getAsyncWorkSignal();
  const retirement = getPluginCacheRetirementSignal(cache);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    options.signal?.throwIfAborted();
    retirement.throwIfAborted();
    options.assertCurrent?.();
    if (cache.retirement || getPluginCache() !== cache || cache.metadata !== metadata) {
      throw new Error("Plugin setup inventory has retired");
    }
  };
  assertCurrent();
  const release = retainPluginCache(cache);
  try {
    const result = await run({ cache, assertCurrent });
    assertCurrent();
    return result;
  } finally {
    release();
  }
}

type PendingSetupModule = {
  record: PluginManifestRecord;
  source: string;
  rootDir: string;
  options: SetupOptions;
  prepared?: PreparedPluginGenerationArtifact | null;
  failure?: Error;
};

// A registry can lose its caller between captures. Keep the whole cold set private
// until registration so cancellation never has to evict another reader's loader.
export class PluginSetupModuleBatch {
  readonly #pending = new Map<string, PendingSetupModule>();

  readonly #cache: PluginCache;
  readonly #assertCurrent: () => void;

  constructor(cache: PluginCache, assertCurrent: () => void) {
    this.#cache = cache;
    this.#assertCurrent = assertCurrent;
  }

  async prepare(
    record: PluginManifestRecord,
    source: string,
    rootDir: string,
    options: SetupOptions = {},
  ): Promise<void> {
    const key = setupKey(record, source, options);
    if (this.#cache.setupModules.has(key) || this.#pending.has(key)) {
      return;
    }
    const entry: PendingSetupModule = { record, source, rootDir, options };
    this.#pending.set(key, entry);
    try {
      const bundled = record.origin === "bundled";
      if (!isMainThread || (bundled && isEmbeddedStandaloneModule(source))) {
        return;
      }
      const capture =
        bundled && options.stateOperations !== false
          ? resolveBundledPluginStateOperationCapture({ rootDir, source })
          : undefined;
      if (bundled && !capture) {
        entry.prepared = null;
        return;
      }
      const { preparePluginGenerationArtifact } = await import("./plugin-generation-worker.js");
      this.#assertCurrent();
      const hostRoot =
        preparePluginLoaderAliases({
          modulePath: source,
          moduleUrl: import.meta.url,
        }).packageRoot ?? undefined;
      if (options.configRepairOnly) {
        const { isPackageLocalConfigRepair } = await import("./doctor-config-repair-source.js");
        this.#assertCurrent();
        entry.prepared = await preparePluginGenerationArtifact({
          rootDir,
          source: rootDir,
          standalone: true,
          hostRoot,
        });
        this.#assertCurrent();
        if (!isPackageLocalConfigRepair(entry.prepared.artifact, source)) {
          const discard = entry.prepared;
          entry.prepared = undefined;
          await discard.artifact.disposeAsync();
          this.#assertCurrent();
        }
      }
      entry.prepared ??= await preparePluginGenerationArtifact({
        ...(capture ??
          (options.stateOperations === false
            ? { rootDir, source: [source, rootDir], standalone: true }
            : { rootDir, source })),
        hostRoot,
      });
      this.#assertCurrent();
    } catch (error) {
      this.#assertCurrent();
      if (!isPluginSourceAcquisitionError(error)) {
        throw error;
      }
      entry.failure = error;
    }
  }

  publish(): void {
    this.#assertCurrent();
    for (const [key, entry] of this.#pending) {
      // A concurrent reader may have finished while we were capturing. Its
      // loader wins and the unused copy stays in this batch for disposal.
      if (this.#cache.setupModules.has(key)) {
        continue;
      }
      const { record, source, rootDir, options, prepared } = entry;
      if (!entry.failure) {
        try {
          getPluginSetupModuleLoader(record, source, rootDir, {
            ...options,
            preparedArtifact: prepared,
          });
          this.#pending.delete(key);
          continue;
        } catch (error) {
          if (!isPluginSourceAcquisitionError(error)) {
            throw error;
          }
          entry.failure = error;
        }
      }
      const failed = new PluginInstance(record.id, { cache: this.#cache });
      failed.setupPreparationFailure = entry.failure;
      this.#cache.setupModules.set(key, failed);
    }
  }

  async [Symbol.asyncDispose]() {
    const failures: unknown[] = [];
    for (const { prepared } of this.#pending.values()) {
      try {
        await prepared?.artifact.disposeAsync();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "Plugin setup cleanup failed");
    }
  }
}

export async function preparePluginSetupModuleLoader(
  record: PluginManifestRecord,
  source: string,
  rootDir: string,
  options: SetupOptions & { assertCurrent?: () => void; signal?: AbortSignal } = {},
): Promise<void> {
  return await withPluginSetupPreparation(options, async ({ cache, assertCurrent }) => {
    await using batch = new PluginSetupModuleBatch(cache, assertCurrent);
    await batch.prepare(record, source, rootDir, options);
    batch.publish();
  });
}
