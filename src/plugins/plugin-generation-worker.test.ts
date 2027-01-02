import fs from "node:fs";
import path from "node:path";
import { setTimeout as nextTimer } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireSqliteStagingToken } from "../infra/sqlite-staging-token.js";
import { NativeWorker } from "../infra/worker-native-handle.js";
import {
  captureRetainedNativeWorkerSource,
  closeDefaultRetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
import { resolvePluginInstallRoots, withPluginInstallRoots } from "./install-root-context.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import {
  createPluginCache,
  invalidatePluginCacheMetadata,
  retirePluginCache,
  withPluginCache,
} from "./plugin-cache.js";
import * as captureResource from "./plugin-capture-native-resource.client.js";
import { createFixture } from "./plugin-generation-artifact.admission.test-support.js";
import { capturePluginGenerationArtifact } from "./plugin-generation-artifact.js";
import { expectBytes } from "./plugin-generation-capture.test-support.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { GenerationCodec } from "./plugin-generation-worker-codec.js";
import type { GenerationWorkerInput } from "./plugin-generation-worker-contract.js";
import {
  inspectPluginGenerationSourcesAsync,
  preparePluginGenerationArtifact,
} from "./plugin-generation-worker.js";
import { isPluginSourceAcquisitionError } from "./plugin-instance-error.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { PluginInstance } from "./plugin-instance.js";
import {
  nativeAdmissionStateFor,
  preparePluginNativeAdmissions,
  settlePluginNativeAdmissions,
} from "./plugin-native-admission-state.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import type { PluginSourceAdmissionReceipt } from "./plugin-source-admission.types.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

type Fixture = ReturnType<typeof createFixture>;
const prepare = (fixture: Fixture, pluginId = fixture.admission.pluginId) =>
  preparePluginGenerationArtifact({ pluginId, rootDir: fixture.root, source: fixture.entry });
async function withPrepared<T>(
  preparing: ReturnType<typeof prepare>,
  run: (artifact: Awaited<ReturnType<typeof prepare>>["artifact"]) => T,
) {
  const { artifact } = await preparing;
  try {
    return await run(artifact);
  } finally {
    await artifact.disposeAsync();
  }
}
const workersActive = () =>
  captureRetainedNativeWorkerSource({ runtimeGeneration: undefined }).hasActiveWorkers;
const expectSource = (
  source: { resolve(filename: string): string },
  filename: string,
  text = "fixture",
) => expect(fs.readFileSync(source.resolve(filename), "utf8")).toContain(text);
const withStorage = <T>(stateDir: string, run: () => T) =>
  withPluginSourceCaptureStorage({ stateDir, placement: "temporary" }, run);
const withInstalledCapture = <T>(
  root: string,
  cache: ReturnType<typeof createPluginCache>,
  run: () => T,
) =>
  withPluginCache(cache, () =>
    withPluginInstallRoots({ ...resolvePluginInstallRoots(), stateDir: root }, () =>
      withStorage(root, run),
    ),
  );

function sourceFixture(version?: string) {
  const root = fs.realpathSync(temp.make("plugin-generation-worker-"));
  const source = path.join(root, "source");
  const entry = path.join(source, "index.js");
  writeTree(source, {
    "package.json": { name: "fixture", version, type: "module" },
    "index.js": "export const value = 42;",
  });
  return { root, source, entry };
}

it("binds and loads an asynchronously prepared dependency graph without synchronous worker waits", async () => {
  const { root, source, entry } = sourceFixture();
  writeTree(source, {
    "package.json": { name: "fixture", type: "commonjs", dependencies: { dependency: "1.0.0" } },
    "index.js": 'module.exports = { value: require("dependency") };',
    "node_modules/dependency/package.json": { name: "dependency", main: "index.js" },
    "node_modules/dependency/index.js": 'module.exports = require("./leaf.js");',
    "node_modules/dependency/leaf.js": "module.exports = 42;",
  });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      using observedFs = observeMainThreadFs();
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      const instance = new PluginInstance("prepared-fixture");
      const wait = vi.spyOn(Atomics, "wait");
      try {
        bindPluginInstanceModuleLoader({
          instance,
          origin: "config",
          rootDir: source,
          source: entry,
          preparedArtifact: prepared,
        });
        expect(instance.loadModule(entry)).toMatchObject({ value: 42 });
        expect(wait).not.toHaveBeenCalled();
      } finally {
        wait.mockRestore();
        await instance.dispose();
        await prepared.artifact.disposeAsync();
      }
      expect(
        observedFs
          .stacks()
          .filter(
            ({ api, stack }) =>
              api === "readFileSync" && stack.includes("plugin-package-metadata-capture"),
          ),
      ).toEqual([]);
    }),
  );
});

it("retains optional malformed metadata through asynchronous preparation without reopening it", async () => {
  const { root, source, entry } = sourceFixture();
  writeTree(source, {
    "package.json": {
      name: "fixture",
      type: "commonjs",
      imports: {
        "#selected": { "module-sync": "invalid-dependency", default: "valid-dependency" },
      },
    },
    "index.js": 'exports.value = 42; exports.read = () => require("#selected").value;',
    "node_modules/invalid-dependency/package.json": "invalid JSON",
    "node_modules/invalid-dependency/index.js": "exports.value = 42;",
    "node_modules/valid-dependency/package.json": { main: "index.js" },
    "node_modules/valid-dependency/index.js": "exports.value = 42;",
  });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      using observedFs = observeMainThreadFs();
      const prepared = await preparePluginGenerationArtifact({
        rootDir: source,
        source: entry,
        standalone: true,
      });
      const instance = new PluginInstance("prepared-optional-metadata");
      try {
        bindPluginInstanceModuleLoader({
          instance,
          origin: "config",
          rootDir: source,
          source: entry,
          standalone: true,
          preparedArtifact: prepared,
        });
        const plugin = instance.loadModule(entry) as { value: number; read(): unknown };
        expect(plugin.value).toBe(42);
        expect(() => plugin.read()).toThrow(
          expect.objectContaining({ code: "ERR_INVALID_PACKAGE_CONFIG" }),
        );
      } finally {
        await instance.dispose();
        await prepared.artifact.disposeAsync();
      }
      expect(
        observedFs
          .stacks()
          .filter(
            ({ api, stack }) =>
              api === "readFileSync" && stack.includes("plugin-package-metadata-capture"),
          ),
      ).toEqual([]);
    }),
  );
});

it("transports source acquisition classification and errno after worker cleanup", async () => {
  const root = temp.make("plugin-worker-unavailable-");
  const missing = path.join(root, "missing");
  await withStorage(root, async () => {
    let failure: unknown;
    try {
      await preparePluginGenerationArtifact({
        rootDir: missing,
        source: path.join(missing, "index.cjs"),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ name: "Error", code: "ENOENT" });
    expect(isPluginSourceAcquisitionError(failure)).toBe(true);
    expect(workersActive()).toBe(false);
  });
});

it.each(["missing", "directory"] as const)(
  "classifies an owned %s entry preparation call after initial capture",
  async (kind) => {
    const { root, source, entry } = sourceFixture();
    writeTree(source, { "directory.cjs/index.cjs": "module.exports = {};" });
    await withStorage(root, async () => {
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      let failure: unknown;
      try {
        const target = path.join(source, `${kind}.cjs`);
        prepared.artifact.prepareModule(prepared.artifact.resolve(target));
      } catch (error) {
        failure = error;
      } finally {
        await prepared.artifact.disposeAsync();
      }
      expect(failure).toBeInstanceOf(Error);
      expect(isPluginSourceAcquisitionError(failure)).toBe(true);
      expect(workersActive()).toBe(false);
    });
  },
);

it("maps first-demand source locally after asynchronous preparation", async () => {
  const { root, source, entry } = sourceFixture();
  writeTree(source, { "dependency.js": "export const value = 7;" });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      const mappings: string[] = [];
      prepared.attachModuleSource((filename) => {
        mappings.push(filename);
        return filename;
      });
      try {
        const capturedEntry = prepared.artifact.resolve(entry);
        prepared.artifact.prepareModule(capturedEntry);
        const captured = prepared.artifact.captureModule(capturedEntry, "./dependency.js", [
          "node",
          "import",
        ]);
        expect(mappings.length).toBeGreaterThan(0);
        expect(captured && "target" in captured && fs.readFileSync(captured.target, "utf8")).toBe(
          "export const value = 7;",
        );
      } finally {
        await prepared.artifact.disposeAsync();
      }
    }),
  );
});

async function withWorkerFixture(
  label: string,
  run: (context: {
    state: OpenClawTestState;
    fixture: Fixture;
    cache: ReturnType<typeof createPluginCache>;
  }) => Promise<void>,
  readOnly = true,
) {
  await withOpenClawTestState({ label }, async (state) => {
    const fixture = createFixture(state.path("installed"), false);
    const cache = createPluginCache();
    const work = () =>
      withPluginCache(cache, () =>
        withStorage(state.stateDir, () => run({ state, fixture, cache })),
      );
    try {
      await (readOnly ? withArtifactPreservingStateReads(work) : work());
    } finally {
      await retirePluginCache(cache);
    }
  });
}

it("scopes worker admission metadata while reusing native captures from another plugin", async () => {
  await withWorkerFixture("worker-admission-scope", async ({ state, fixture, cache }) => {
    const neighbor = createFixture(state.path("installed-neighbor"), false);
    const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
    preparePluginNativeAdmissions(fixture.index, cache);
    preparePluginNativeAdmissions(neighbor.index, cache);
    const shared = capturePluginGenerationArtifact(neighbor.root);
    try {
      const sharedNative = fs.realpathSync(shared.resolve(neighbor.filename));
      for (const warm of [false, true]) {
        posts.mockClear();
        await withPrepared(prepare(fixture), async (artifact) => {
          const task = posts.mock.calls
            .map(([value]) => (isRecord(value) ? value.input : undefined))
            .find((input) => isRecord(input) && input.operation === "capture");
          expect(task).toBeDefined();
          const { admission } = task as Extract<GenerationWorkerInput, { operation: "capture" }>;
          expect([...admission.owners.keys()]).toEqual([fixture.root]);
          expect(admission.owners.get(fixture.root)).toEqual({
            ...fixture.admission,
            source: fixture.entry,
            setupSource: undefined,
            installRecordHash: undefined,
          });
          expect([...admission.receipts.keys()]).toEqual(warm ? [`${fixture.root}\0`] : []);
          expect(nativeAdmissionStateFor().receipts.size).toBe(2);
          expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
          const captured = artifact.captureResolvedModule(neighbor.filename)!;
          const sharedStat = fs.statSync(sharedNative, { bigint: true });
          expect(fs.statSync(captured, { bigint: true })).toMatchObject({
            dev: sharedStat.dev,
            ino: sharedStat.ino,
          });
          expectBytes(captured, neighbor.bytes);
        });
        expect(workersActive()).toBe(false);
        expect(nativeAdmissionStateFor().roots.size).toBeGreaterThan(0);
      }
    } finally {
      await shared.disposeAsync();
    }
  });
});

it.each(["content", "source-path"] as const)(
  "keeps one native namespace while worker receipts replace %s",
  async (change) => {
    await withWorkerFixture("worker-namespace-retention", async ({ fixture }) => {
      let filename = fixture.filename;
      for (const edit of [1, 2, 3]) {
        if (change === "source-path") {
          const next = path.join(fixture.root, `native-${edit}.so`);
          fs.renameSync(filename, next);
          filename = next;
        }
        fs.writeFileSync(filename, Buffer.alloc(fixture.bytes.length, String(edit)));
        await withPrepared(prepare(fixture), () => undefined);
        expect(nativeAdmissionStateFor().namespaces.size).toBe(1);
        expect([...nativeAdmissionStateFor().files.keys()]).toEqual([filename]);
      }
    });
  },
);

it.each(["rotation", "invalidation", "shared dependency invalidation"] as const)(
  "keeps a warm native capture across %s between children of one preparation scope",
  async (change) => {
    await withOpenClawTestState({ label: "worker-warm-custody" }, async (state) => {
      await using cache = createPluginCache();
      await withPluginCache(cache, async () => {
        const fixture = createFixture(state.path("installed"), false);
        const other = createFixture(state.path("other"), false);
        const shared = change === "shared dependency invalidation";
        const warm = shared
          ? capturePluginGenerationArtifact(other.admission, undefined, (run) => run())
          : capturePluginGenerationArtifact(fixture.admission);
        try {
          if (shared) {
            expectBytes(warm.captureResolvedModule(fixture.filename)!, fixture.bytes);
          }
        } finally {
          await warm.disposeAsync();
        }
        const view = nativeAdmissionStateFor(cache);
        const original = view.files.get(fixture.filename)!.namespace;
        if (shared) {
          const third = createFixture(state.path("third"), false);
          const release = vi.spyOn(GenerationCodec.prototype, "releaseReceivedHandles");
          release.mockImplementationOnce(function (this: GenerationCodec, handles) {
            release.mockRestore();
            capturePluginGenerationArtifact(third.admission).dispose();
            this.releaseReceivedHandles(handles);
          });
        }
        const child = withPluginGenerationSourceCustody(async () => {
          await withPrepared(prepare(fixture), (artifact) => {
            expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
          });
          if (change === "rotation") {
            await capturePluginGenerationArtifact(other.admission).disposeAsync();
          } else {
            invalidatePluginCacheMetadata(cache);
          }
          return await prepare(fixture);
        });
        await withPrepared(child, async (artifact) => {
          await settlePluginNativeAdmissions(cache);
          expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
        });
        await settlePluginNativeAdmissions(cache);
        expect(view.roots.size).toBe(change === "rotation" ? 1 : 0);
        invalidatePluginCacheMetadata(cache);
        await settlePluginNativeAdmissions(cache);
        expect(fs.existsSync(original)).toBe(false);
      });
    });
  },
);

it("keeps native worker captures exclusive until invalidation releases custody", async () => {
  await withOpenClawTestState({ label: "worker-busy-retirement" }, async (state) => {
    await using cache = createPluginCache();
    await withPluginCache(cache, async () => {
      const fixture = createFixture(state.path("installed"), false);
      await withPrepared(prepare(fixture), () => undefined);
      const [root] = nativeAdmissionStateFor(cache).roots;
      if (!root) {
        throw new Error("Expected an idle native capture after worker preparation");
      }
      const instance = path.dirname(path.dirname(root.directory));
      expect(() => acquireSqliteStagingToken(instance, "read")()).toThrow(/locked|busy/i);
      invalidatePluginCacheMetadata(cache);
      await settlePluginNativeAdmissions(cache);
      expect(fs.existsSync(instance)).toBe(false);
      await withPrepared(prepare(fixture), (artifact) => {
        expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
      });
      expect(fs.existsSync(instance)).toBe(false);
    });
  });
  const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
  expect(await source.retireIdleBroker()).toBe(true);
});

it("returns the inspected digest while the previous native release retires", async () => {
  await withWorkerFixture("worker-source-inspection", async ({ fixture, state, cache }) => {
    const inspect = (rootDir: string) =>
      inspectPluginGenerationSourcesAsync([{ pluginId: "fixture", rootDir }]);
    const next = createFixture(state.path("release"), false);
    const previous = inspect(fixture.root);
    const inspected = vi.fn();
    const inspection = inspect(next.root).then(inspected);
    await previous;
    const old = [...nativeAdmissionStateFor(cache).roots][0]!;
    const started = vi.fn();
    const resume = Promise.withResolvers<void>();
    const remove = old.disposeAsync.bind(old);
    old.disposeAsync = async () => {
      started();
      await resume.promise;
      await remove();
    };
    try {
      await vi.waitFor(() => {
        expect(started).toHaveBeenCalled();
        expect(inspected).toHaveBeenCalledWith({
          sourceDigests: { fixture: expect.any(String) },
        });
      });
      const settled = vi.fn();
      const settlement = settlePluginNativeAdmissions(cache).then(settled);
      await nextTimer(0);
      expect(settled).not.toHaveBeenCalled();
      expect(fs.existsSync(old.directory)).toBe(true);
      resume.resolve();
      await settlement;
      expect(fs.existsSync(old.directory)).toBe(false);
    } finally {
      resume.resolve();
      await inspection;
    }
  });
});

it.each([true, false])(
  "uses the loader identity without retaining manifest metadata (manifest: %s)",
  async (manifest) => {
    await withWorkerFixture("loader-native-identity", async ({ state, cache }) => {
      const roots: string[] = [];
      for (let release = 0; release < 4; release++) {
        const item = createFixture(state.path(`release-${release}`), false);
        roots.push(item.root);
        if (!manifest) {
          fs.unlinkSync(path.join(item.root, "openclaw.plugin.json"));
        }
        const instance = new PluginInstance("configured");
        try {
          bindPluginInstanceModuleLoader({
            instance,
            origin: "config",
            rootDir: item.root,
            source: item.entry,
            standalone: false,
          });
        } finally {
          await instance.dispose();
        }
      }
      await settlePluginNativeAdmissions(cache);
      expect(nativeAdmissionStateFor(cache).receipts.size).toBe(1);
      expect(
        roots.flatMap((root) =>
          [...(cache.roots.get(root)?.files.values() ?? [])].filter((f) => f.ok && f.manifest),
        ),
      ).toHaveLength(0);
    });
  },
);

it("reuses both unchanged unindexed plugins across alternating worker preparations", async () => {
  await withWorkerFixture("worker-native-alternation", async ({ state, fixture, cache }) => {
    const other = createFixture(state.path("other"), false);
    fs.writeFileSync(
      path.join(other.root, "openclaw.plugin.json"),
      JSON.stringify({ id: "other", configSchema: { type: "object" } }),
    );
    const paths = new Map<string, string>();
    for (const item of [fixture, other, fixture, other]) {
      const prepared = await prepare(item, item === other ? "other" : "fixture");
      try {
        const real = fs.realpathSync(prepared.artifact.resolve(item.filename));
        expectBytes(real, item.bytes);
        expect(real).toBe(paths.get(item.root) ?? real);
        paths.set(item.root, real);
      } finally {
        await prepared.artifact.disposeAsync();
      }
    }
    await settlePluginNativeAdmissions(cache);
    expect(new Set(paths.values()).size).toBe(2);
    expect(nativeAdmissionStateFor(cache).roots.size).toBe(2);
  });
});

it("joins the final broker-backed recovery release in the successor cache", async () => {
  await withWorkerFixture("worker-final-recovery", async ({ fixture, cache }) => {
    const prepared = await prepare(fixture);
    const recovery = await prepared.artifact.captureRecoverySourceAsync!();
    const fork = recovery.native!.fork();
    await recovery.disposeAsync();
    await prepared.artifact.disposeAsync();
    await retirePluginCache(cache);
    await using successor = createPluginCache();
    fork.retain(successor);
    const view = nativeAdmissionStateFor(successor);
    const old = [...view.roots][0]!;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const dispose = old.disposeAsync.bind(old);
    old.disposeAsync = async () => {
      started.resolve();
      await resume.promise;
      await dispose();
    };
    const releasing = fork.disposeAsync();
    await started.promise;
    const settled = vi.fn();
    const retired = vi.fn();
    const settlement = settlePluginNativeAdmissions(successor).then(settled);
    const retirement = retirePluginCache(successor).then(retired);
    try {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(fs.existsSync(old.directory)).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      expect(retired).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await Promise.all([releasing, settlement, retirement]);
    }
    expect(fs.existsSync(old.directory)).toBe(false);
  });
});

it("bounds unindexed worker admission state across distinct roots while preserving a live sibling", async () => {
  await withWorkerFixture("worker-changed-roots", async ({ state, fixture, cache }) => {
    const sibling = await prepare(fixture);
    try {
      let lastFilename = "";
      for (const release of [1, 2, 3, 4]) {
        const next = createFixture(state.path(`release-${release}`), false);
        await withPrepared(prepare(next), () => undefined);
        lastFilename = next.filename;
      }
      await settlePluginNativeAdmissions(cache);
      expectBytes(sibling.artifact.resolve(fixture.filename), fixture.bytes);

      const whileLive = nativeAdmissionStateFor(cache);
      expect(whileLive.receipts.size).toBe(2);
      expect(whileLive.files.size).toBe(2);
      expect(whileLive.namespaces.size).toBe(2);
      expect(whileLive.roots.size).toBe(2);
      expect(whileLive.pins.size).toBe(4);

      await sibling.artifact.disposeAsync();
      await settlePluginNativeAdmissions(cache);

      const afterDispose = nativeAdmissionStateFor(cache);
      expect(afterDispose.receipts.size).toBe(1);
      expect([...afterDispose.files.keys()]).toEqual([lastFilename]);
      expect(afterDispose.namespaces.size).toBe(1);
      expect(afterDispose.roots.size).toBe(1);
      expect(afterDispose.pins.size).toBe(2);
    } finally {
      await sibling.artifact.disposeAsync();
    }
  });
});

it.each(["sync", "async"] as const)(
  "keeps a native-only %s recovery fork after its worker and admission cache retire",
  async (mode) => {
    await withWorkerFixture("worker-native-fork", async ({ fixture, cache }) => {
      preparePluginNativeAdmissions(fixture.index, cache);
      const { prepared, rootCalls } = await (async () => {
        using observedFs = observeMainThreadFs();
        const capture = await prepare(fixture);
        return {
          prepared: capture,
          rootCalls: observedFs
            .stacks()
            .filter(({ stack }) => stack.includes("plugin-source-capture-directory")),
        };
      })();
      const captured = fs.realpathSync(prepared.artifact.resolve(fixture.filename));
      const recovery =
        mode === "async"
          ? await prepared.artifact.captureRecoverySourceAsync!()
          : prepared.artifact.captureRecoverySource();
      const native = recovery.native!.fork();
      try {
        await recovery.disposeAsync();
        await prepared.artifact.disposeAsync();
        expect(workersActive()).toBe(false);
        await retirePluginCache(cache);
        expectBytes(captured, fixture.bytes);
        const child = native.fork();
        await child.disposeAsync();
        expectBytes(captured, fixture.bytes);
      } finally {
        await native.disposeAsync();
        await recovery.disposeAsync();
        await prepared.artifact.disposeAsync();
      }
      expect(fs.existsSync(captured)).toBe(false);
      expect(rootCalls).toEqual([]);
    });
  },
);

it.each([false, true])(
  "hands off operation bytes while a sibling owns the preparation worker (seeded: %s)",
  async (seeded) => {
    await withWorkerFixture("worker-operation-handoff", async ({ fixture, cache }) => {
      const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
      preparePluginNativeAdmissions(fixture.index, cache);
      const entry = path.join(fixture.root, "native-operation-api.js");
      fs.writeFileSync(entry, "import './fixture.so'; export { default } from './index.js';");
      const sibling = await prepare(fixture);
      try {
        const worker = posts.mock.contexts.find(
          (owner): owner is NativeWorker =>
            owner instanceof NativeWorker &&
            owner.sourcePath?.includes("plugin-generation-preparation") === true,
        )!;
        expect(worker).toBeDefined();
        const capture = () =>
          preparePluginGenerationArtifact({
            rootDir: fixture.root,
            source: [entry],
            standalone: true,
            independentOperationSource: true,
          });
        let directory: string | undefined;
        await withPrepared(
          seeded ? withPluginGenerationSourceCustody(capture) : capture(),
          async (artifact) => {
            directory = artifact.boundaryRoot;
            expect(
              new Set(
                posts.mock.contexts.filter(
                  (owner) =>
                    owner instanceof NativeWorker && owner.sourcePath === worker.sourcePath,
                ),
              ),
            ).toEqual(new Set([worker]));
            expect(worker.executionStopped).toBe(false);
            expectSource(sibling.artifact, fixture.entry);
            await sibling.artifact.disposeAsync();
            expect(worker.executionStopped).toBe(true);
            fs.unlinkSync(fixture.filename);
            expectBytes(artifact.resolve(fixture.filename), fixture.bytes);
            expectSource(artifact, entry, "index.js");
            const absentAtCapture = path.join(fixture.root, "unadmitted.so");
            fs.writeFileSync(absentAtCapture, "outside the captured graph");
            expect(() => artifact.resolve(absentAtCapture)).toThrow(
              "outside its captured source package",
            );
          },
        );
        expect(fs.existsSync(directory!)).toBe(false);
      } finally {
        await sibling.artifact.disposeAsync();
      }
    });
  },
);

function instrumentRecoveryOwner(
  instrument: (owner: Awaited<ReturnType<typeof captureResource.createPluginCaptureOwner>>) => void,
) {
  const createOwner = captureResource.createPluginCaptureOwner;
  vi.spyOn(captureResource, "createPluginCaptureOwner").mockImplementation(async (...args) => {
    const owner = await createOwner(...args);
    if (!args[1]) {
      instrument(owner);
    }
    return owner;
  });
}

it("joins a pending broker release when operation binding starts synchronous disposal", async () => {
  const { root, source, entry } = sourceFixture();
  const requested = createDeferredCore();
  const allowRelease = createDeferredCore();
  instrumentRecoveryOwner((owner) => {
    const release = owner.releaseSource;
    owner.releaseSource = async (id) => {
      requested.resolve();
      await allowRelease.promise;
      await release(id);
    };
  });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      const { artifact } = await preparePluginGenerationArtifact({
        rootDir: source,
        source: entry,
        standalone: true,
        independentOperationSource: true,
      });
      try {
        artifact.dispose();
        await requested.promise;
        let settled = false;
        const joined = artifact.disposeAsync().then(() => {
          settled = true;
        });
        await nextTimer(0);
        expect(settled).toBe(false);
        allowRelease.resolve();
        await joined;
        expect(fs.existsSync(artifact.boundaryRoot)).toBe(false);
      } finally {
        allowRelease.resolve();
        await artifact.disposeAsync();
      }
    }),
  );
});

it("joins both physical owners when the operation source handoff fails", async () => {
  const { root, source, entry } = sourceFixture();
  const failure = new Error("fixture recovery reply failed");
  let copied: string | undefined;
  instrumentRecoveryOwner((owner) => {
    const copyRecovery = owner.copyRecovery.bind(owner);
    owner.copyRecovery = async (...input) => {
      const destination = await copyRecovery(...input);
      copied = destination.root.directory;
      throw failure;
    };
  });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      await expect(
        preparePluginGenerationArtifact({
          rootDir: source,
          source: entry,
          standalone: true,
          independentOperationSource: true,
        }),
      ).rejects.toBe(failure);
      expect(copied).toBeDefined();
      expect(fs.existsSync(copied!)).toBe(false);
      expect(workersActive()).toBe(false);
    }),
  );
});

it("keeps a prepared child's native bytes after its source custody retires", async () => {
  await withWorkerFixture("worker-child-native-custody", async ({ fixture, cache }) => {
    const companion = path.join(fixture.root, "companion.txt");
    fs.writeFileSync(companion, "retained native companion");
    preparePluginNativeAdmissions(fixture.index, cache);
    let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
    let captured = "";
    try {
      await withPluginGenerationSourceCustody(async () => {
        prepared = await prepare(fixture);
      });
      expect(workersActive()).toBe(true);
      captured = fs.realpathSync(prepared!.artifact.resolve(fixture.filename));
      const capturedCompanion = prepared!.artifact.resolve(companion);
      expectBytes(captured, fixture.bytes);
      expect(fs.readFileSync(capturedCompanion, "utf8")).toBe("retained native companion");
      expectSource(prepared!.artifact, fixture.entry);
    } finally {
      await prepared?.artifact.disposeAsync();
      await retirePluginCache(cache);
    }
    expect(workersActive()).toBe(false);
    expect(fs.existsSync(captured)).toBe(false);
  });
});

it("releases host preparation custody after unexpected worker exit with an outstanding artifact", async () => {
  await withWorkerFixture("worker-native-exit", async ({ fixture, cache }) => {
    const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
    try {
      preparePluginNativeAdmissions(fixture.index, cache);
      const prepared = await prepare(fixture);
      const captured = fs.realpathSync(prepared.artifact.resolve(fixture.filename));
      const capture = posts.mock.calls.findIndex(
        ([value]) =>
          isRecord(value) && isRecord(value.input) && value.input.operation === "capture",
      );
      expect(capture).toBeGreaterThanOrEqual(0);
      const worker = posts.mock.contexts[capture] as NativeWorker;
      await worker.terminate();
      prepared.artifact.dispose();
      await prepared.artifact.disposeAsync();
      expectBytes(captured, fixture.bytes);
      await retirePluginCache(cache);
      await vi.waitFor(() => expect(fs.existsSync(captured)).toBe(false));
    } finally {
      await closeDefaultRetainedNativeWorkerSource();
    }
  });
});

it.each(["deferred", "superseded", "terminal"] as const)(
  "hands %s lazy-capture publication to the host before retiring its worker",
  async (mode) => {
    await withWorkerFixture(
      "worker-lazy-admission",
      async ({ state, fixture, cache }) => {
        const neighbor = createFixture(state.path("dependency"), false);
        const accepted: PluginSourceAdmissionReceipt[] = [];
        let writable = false;
        await withPluginSourceAdmissionPublisher(
          async (publication) => {
            if (writable) {
              accepted.push(publication.receipt);
            }
            return writable;
          },
          async () => {
            preparePluginNativeAdmissions(fixture.index, cache);
            preparePluginNativeAdmissions(neighbor.index, cache);
            const prepared = await prepare(fixture);
            writable = mode === "superseded";
            let captured: string;
            try {
              captured = fs.realpathSync(
                prepared.artifact.captureResolvedModule(neighbor.filename)!,
              );
              expectBytes(captured, neighbor.bytes);
            } finally {
              if (mode === "terminal") {
                await closeDefaultRetainedNativeWorkerSource();
              }
              await prepared.artifact.disposeAsync();
            }
            expect(workersActive()).toBe(false);
            if (mode !== "superseded") {
              expect(accepted).toEqual([]);
            }
            writable = true;
            await settlePluginNativeAdmissions(cache);
            expect(accepted.at(-1)?.nativeArtifacts[neighbor.filename]).toBeDefined();
            expect(accepted.every((receipt) => receipt.nativeArtifacts[neighbor.filename])).toBe(
              true,
            );
            await retirePluginCache(cache);
            expectBytes(captured!, neighbor.bytes);
          },
        );
      },
      false,
    );
  },
);

it("releases admission when shutdown interrupts a yielding host capture", async () => {
  const { source, entry } = sourceFixture();
  const imports = Array.from({ length: 64 }, (_, index) => {
    fs.writeFileSync(path.join(source, `part-${index}.js`), "export default 1;");
    return `import "./part-${index}.js";`;
  });
  fs.writeFileSync(entry, imports.join("\n"));
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const view = nativeAdmissionStateFor(cache);
    const handoff = createDeferredCore();
    const add = view.consumers.add.bind(view.consumers);
    vi.spyOn(view.consumers, "add").mockImplementation((consumer) => {
      const consumers = add(consumer);
      if (consumers.size > 1) {
        handoff.resolve();
      }
      return consumers;
    });
    const pending = preparePluginGenerationArtifact({ rootDir: source, source: entry });
    try {
      await Promise.race([handoff.promise, pending]);
    } finally {
      await closeDefaultRetainedNativeWorkerSource();
    }
    await expect(pending).rejects.toThrow("Plugin preparation worker has closed");
    invalidatePluginCacheMetadata(cache);
    await settlePluginNativeAdmissions(cache);
    expect(view.consumers.size).toBe(0);
    expect(view.borrowers.size).toBe(0);
    expect(view.pins.size).toBe(0);
    expect(view.roots.size).toBe(0);
  });
});

it("joins retained capture workers before terminal native-source shutdown", async () => {
  const { root, source, entry } = sourceFixture();
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      const recovery = prepared.artifact.captureRecoverySource();
      const nativeSource = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
      expect(nativeSource.hasActiveWorkers).toBe(true);
      expectSource(prepared.artifact, entry, "42");
      await closeDefaultRetainedNativeWorkerSource();
      expect(nativeSource.hasActiveWorkers).toBe(false);
      expect(fs.existsSync(prepared.artifact.boundaryRoot)).toBe(false);
      await prepared.artifact.disposeAsync();
      expectSource(recovery, entry, "42");
      await recovery.disposeAsync();
      expect(fs.existsSync(recovery.sourceCapture.directory)).toBe(false);
      prepared.artifact.dispose();
      expect(() => prepared.artifact.prepareModule(entry)).toThrow(
        "Plugin preparation worker has closed",
      );
    }),
  );
});

it("finishes a capture after more than two minutes without retiring its worker", async () => {
  const root = fs.realpathSync(temp.make("plugin-generation-worker-long-capture-"));
  const fixture = createFixture(path.join(root, "installed"), false);
  const cache = createPluginCache();
  const { promise: gate, resolve: releasePublication } = createDeferredCore();
  const { promise: started, resolve: publicationStarted } = createDeferredCore();
  const transport = await captureRetainedNativeWorkerSource({
    runtimeGeneration: undefined,
  }).captureIndependentResource(
    new URL(
      `data:text/javascript,${encodeURIComponent(
        "export function createNativeWorkerResource() { return { async close() {} }; }",
      )}`,
    ),
  );
  await transport.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await withInstalledCapture(root, cache, async () => {
      preparePluginNativeAdmissions(fixture.index, cache);
      const preparing = withPluginSourceAdmissionPublisher(
        async () => {
          publicationStarted();
          await gate;
          return false;
        },
        () => prepare(fixture),
      );
      void preparing.catch(() => {});
      await started;
      try {
        await vi.advanceTimersByTimeAsync(120_001);
        releasePublication();
        await withPrepared(preparing, (artifact) => expectSource(artifact, fixture.entry));
      } finally {
        vi.useRealTimers();
      }
    });
  } finally {
    vi.useRealTimers();
    releasePublication();
    await retirePluginCache(cache);
  }
});

it("keeps redirected capture storage receipts out of the pinned operator index", async () => {
  await withOpenClawTestState({ label: "worker-pinned-admission" }, async (state) => {
    const fixture = createFixture(state.path("installed"), false);
    const roots = { ...resolvePluginInstallRoots(state.env), stateDir: state.path("operator") };
    const cache = createPluginCache();
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: roots.stateDir });
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    try {
      await withPluginCache(cache, () =>
        withPluginInstallRoots(roots, () =>
          withStorage(state.stateDir, async () => {
            preparePluginNativeAdmissions(fixture.index, cache);
            await withPrepared(prepare(fixture), async (artifact) => {
              expect(fs.existsSync(state.statePath("tmp", "plugin-captures"))).toBe(false);
              const captured = fs.realpathSync(artifact.resolve(fixture.filename));
              expectBytes(captured, fixture.bytes);
              // The worker keeps the live capture without publishing it to either index.
              for (const stateDir of [roots.stateDir, state.stateDir]) {
                const persisted = await readPersistedInstalledPluginIndex({ stateDir });
                expect(persisted?.plugins).toHaveLength(1);
                expect(Object.keys(persisted?.plugins[0]?.sourceAdmissions ?? {})).toHaveLength(0);
              }
            });
          }),
        ),
      );
    } finally {
      await retirePluginCache(cache);
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ ...state.env, OPENCLAW_STATE_DIR: roots.stateDir }),
      );
    }
  });
});

it.each(["capture", "captureAsync", "custody", "fork"] as const)(
  "keeps host-local %s recovery alive after owner disposal",
  async (operation) => {
    const { root, source, entry } = sourceFixture("1.0.0");
    await withArtifactPreservingStateReads(() =>
      withStorage(root, async () => {
        const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
        prepared.attachModuleSource((filename) => filename);
        const artifact = prepared.artifact;
        let moduleFactCallbacks: WeakRef<object>[] | undefined;
        expectSource(artifact, entry, "42");
        if (operation === "capture") {
          moduleFactCallbacks = (() => {
            const capturedEntry = artifact.resolve(entry);
            artifact.prepareModule(capturedEntry);
            const facts = artifact.moduleFacts(capturedEntry)!;
            expect(facts.isRequireReference("./missing.js")).toBe(false);
            return [
              new WeakRef(facts.isRequireReference),
              new WeakRef(facts.prepareDependency),
              new WeakRef(facts.capture),
            ];
          })();
        }
        const parentRecovery = operation === "fork" ? artifact.captureRecoverySource() : undefined;
        const now = performance.now();
        const clock = vi
          .spyOn(performance, "now")
          .mockReturnValue(now + (operation === "captureAsync" ? 120_001 : 30_001));
        clock.mockReturnValueOnce(now);
        let recovery: ReturnType<typeof artifact.captureRecoverySource>;
        try {
          recovery = parentRecovery
            ? parentRecovery.fork()
            : operation === "custody"
              ? artifact.retainSourceCustody().source
              : operation === "captureAsync"
                ? await artifact.captureRecoverySourceAsync!()
                : artifact.captureRecoverySource();
        } finally {
          clock.mockRestore();
          await parentRecovery?.disposeAsync();
        }
        expectSource(artifact, entry, "42");
        await artifact.disposeAsync();
        await expectCollected(...(moduleFactCallbacks ?? []));
        expectSource(recovery, entry, "42");
        const recoveredEntry = recovery.resolve(entry);
        await recovery.disposeAsync();
        expect(recovery.resolve(entry)).toBe(recoveredEntry);
        expect(() => recovery.resolve(path.join(root, "outside.js"))).toThrow(
          "Plugin recovery entry is outside its captured source package",
        );
      }),
    );
  },
);

it("shares one worker while a sibling capture waits on host publication", async () => {
  const root = fs.realpathSync(temp.make("plugin-generation-worker-sibling-"));
  const fixture = createFixture(path.join(root, "installed"), false);
  const cache = createPluginCache();
  const siblingCache = createPluginCache();
  const { promise: gate, resolve: releasePublication } = createDeferredCore();
  const { promise: started, resolve: publicationStarted } = createDeferredCore();
  const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
  try {
    await withInstalledCapture(root, cache, async () => {
      preparePluginNativeAdmissions(fixture.index, cache);
      preparePluginNativeAdmissions(fixture.index, siblingCache);
      const first = await withPluginSourceAdmissionPublisher(
        async () => false,
        () => prepare(fixture),
      );
      const firstDirectory = path.dirname(first.artifact.boundaryRoot);
      const preparing = withPluginSourceAdmissionPublisher(
        async () => {
          publicationStarted();
          await gate;
          return false;
        },
        () => withPluginCache(siblingCache, () => prepare(fixture)),
      );
      try {
        const now = performance.now();
        const clock = vi.spyOn(performance, "now").mockReturnValue(now + 30_001);
        clock.mockReturnValueOnce(now);
        try {
          first.artifact.prepareModule(first.artifact.resolve(fixture.entry));
        } finally {
          clock.mockRestore();
        }
        await Promise.race([
          started,
          preparing.then(() => {
            throw new Error("Sibling capture completed without entering publication");
          }),
        ]);
        await nextTimer(0);
        expectSource(first.artifact, fixture.entry);
        const captureWorkers = posts.mock.calls.flatMap(([value], index) =>
          isRecord(value) && isRecord(value.input) && value.input.operation === "capture"
            ? [posts.mock.contexts[index]]
            : [],
        );
        expect(captureWorkers).toHaveLength(2);
        expect(new Set(captureWorkers).size).toBe(1);
        await expect(
          preparePluginGenerationArtifact({
            rootDir: path.join(root, "missing"),
            source: fixture.entry,
          }),
        ).rejects.toThrow();
      } finally {
        releasePublication();
        const second = await preparing;
        expect(path.dirname(second.artifact.boundaryRoot)).not.toBe(firstDirectory);
        const secondDirectory = path.dirname(second.artifact.boundaryRoot);
        const recovery = first.artifact.captureRecoverySource();
        await first.artifact.disposeAsync();
        await second.artifact.disposeAsync();
        expectSource(recovery, fixture.entry);
        await recovery.disposeAsync();
        expect(fs.existsSync(firstDirectory)).toBe(false);
        expect(fs.existsSync(secondDirectory)).toBe(false);
        await retirePluginCache(cache);
        await retirePluginCache(siblingCache);
      }
    });
  } finally {
    releasePublication();
    await retirePluginCache(cache);
    await retirePluginCache(siblingCache);
  }
});
