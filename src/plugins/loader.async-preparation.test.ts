import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { StandaloneBuildInfo } from "../../cli-invocation.mjs";
import { nextEventLoopTurn } from "../../test/helpers/promise.js";
import { createGatewayStartupTrace } from "../gateway/server-startup-trace.js";
import { NativeWorker } from "../infra/worker-native-handle.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as jitiFactory from "./jiti-factory.js";
import { pluginFixtureConfig, writeFixtureJson } from "./loader-fixture-builders.test-support.js";
import type { PluginLoadOptions } from "./loader-types.js";
import { loadOpenClawPlugins, loadOpenClawPluginsAsync } from "./loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import {
  createPluginCache,
  getPluginCache,
  getPluginCacheRetention,
  withPluginCache,
} from "./plugin-cache.js";
import * as preparation from "./plugin-generation-worker.js";
import { markPluginSourceAcquisitionError } from "./plugin-instance-error.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import * as runtimeArtifactFingerprint from "./plugin-runtime-artifact-fingerprint.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import * as sourceReferences from "./plugin-source-references.js";
import { capturePluginStateOperationModuleSource } from "./plugin-state-operation-source.js";
import { loadValidatedPublicSurfaceModule } from "./public-surface-loader.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetPluginLoaderTestStateForTest();
});
afterAll(cleanupPluginLoaderFixturesForTest);

it.each(["async", "sync"] as const)(
  "loads a bundled plugin (%s) without walking its directory or spawning a fingerprint worker",
  async (mode) => {
    const bundled = makePluginLoaderTempDir();
    const plugin = writePlugin({
      id: "bundled-artifact",
      dir: path.join(bundled, "bundled-artifact"),
      filename: "index.cjs",
      registration: "",
    });
    const assets = path.join(plugin.dir, "assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "resource.txt"), "bundled content");
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = bundled;
    delete process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
    const openDirectory = vi.spyOn(fs, "opendirSync");
    const fingerprint = vi.spyOn(
      runtimeArtifactFingerprint,
      "fingerprintPluginRuntimeArtifactFiles",
    );
    const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
    await using cache = createPluginCache();
    const options = {
      activate: false,
      config: {
        plugins: {
          allow: [plugin.id],
          entries: { [plugin.id]: { enabled: true } },
          slots: { memory: "none" },
        },
      },
    };
    const registry = await withPluginCache(cache, () =>
      mode === "async" ? loadOpenClawPluginsAsync(options) : loadOpenClawPlugins(options),
    );
    expect(registry.plugins.find(({ id }) => id === plugin.id)).toMatchObject({
      origin: "bundled",
      status: "loaded",
    });
    expect(openDirectory.mock.calls.map(([directory]) => directory)).not.toContain(assets);
    expect(fingerprint).not.toHaveBeenCalled();
    expect(
      posts.mock.contexts.filter(
        (worker): worker is NativeWorker =>
          worker instanceof NativeWorker && worker.sourcePath?.includes("fs-safe-copy") === true,
      ),
    ).toEqual([]);
  },
);

it("prepares a shared bundled entry and its operations together at activation", async () => {
  const bundled = makePluginLoaderTempDir();
  const plugin = writePlugin({
    id: "staged-operations",
    dir: path.join(bundled, "staged-operations"),
    filename: "index.cjs",
    registration: "",
  });
  const operation = path.join(plugin.dir, "state-operation-api.cjs");
  fs.writeFileSync(operation, 'exports.value = "before";');
  const outside = path.join(makePluginLoaderTempDir(), "outside.cjs");
  fs.copyFileSync(plugin.file, outside);
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = bundled;
  delete process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
  const load = async (change: () => void) => {
    const stagedArtifacts: NonNullable<PluginLoadOptions["stagedArtifacts"]> = {
      capturing: true,
      entries: new Map(),
      sources: new Map(),
    };
    const run = () =>
      loadOpenClawPluginsAsync({
        activate: false,
        cache: false,
        stagedArtifacts,
        config: {
          plugins: {
            allow: [plugin.id],
            entries: { [plugin.id]: { enabled: true } },
            slots: { memory: "none" },
          },
        },
      });
    try {
      await run();
      change();
      stagedArtifacts.capturing = false;
      return (await run()).plugins.find(({ id }) => id === plugin.id)!;
    } finally {
      await Promise.all(
        [...stagedArtifacts.entries.values()].map(({ artifact }) => artifact.disposeAsync()),
      );
    }
  };
  await withPluginSourceCaptureStorage(
    { stateDir: makePluginLoaderTempDir(), placement: "state" },
    async () => {
      await using cache = createPluginCache();
      await withPluginCache(cache, async () => {
        const record = await load(() => fs.writeFileSync(operation, 'exports.value = "after";'));
        expect(record).toMatchObject({ origin: "bundled", status: "loaded" });
        const source = capturePluginStateOperationModuleSource(
          getPluginInstance(record),
          () => {},
        )!;
        expect(
          loadValidatedPublicSurfaceModule({
            ...source.resolve("state-operation-api.cjs"),
            capturedSource: true,
            surfaceLabel: "staged operation fixture",
          }),
        ).toMatchObject({ value: "after" });
      });
      await using retargeted = createPluginCache();
      await withPluginCache(retargeted, async () => {
        const record = await load(() => {
          fs.rmSync(plugin.file);
          fs.symlinkSync(outside, plugin.file);
        });
        expect(record).toMatchObject({
          status: "error",
          error: expect.stringContaining("plugin entry path escapes plugin root"),
        });
      });
    },
  );
});

it.each(["async", "sync"] as const)(
  "resolves state operations from the standalone image with %s loading",
  async (mode) => {
    const bundled = makePluginLoaderTempDir();
    const plugin = writePlugin({
      id: "image-operations",
      dir: path.join(bundled, "image-operations"),
      filename: "index.cjs",
      registration: "",
    });
    const operation = path.join(plugin.dir, "upload-operation-api.cjs");
    vi.stubGlobal("__openclawStandaloneIsEmbeddedModule", (filename: string) =>
      [plugin.file, operation].includes(filename),
    );
    vi.stubGlobal("__openclawStandaloneBuildInfo", {
      mode: "aot",
      openclaw: { version: "2026.12.21" },
      bun: { version: "1.5.0" },
      build: {
        id: "image-one",
        flavor: "standard",
        pluginSetSha256: "a".repeat(64),
        moduleGraphSha256: "b".repeat(64),
      },
    } satisfies StandaloneBuildInfo);
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = bundled;
    delete process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
    await using cache = createPluginCache();
    const options = {
      activate: false,
      config: {
        plugins: {
          allow: [plugin.id],
          entries: { [plugin.id]: { enabled: true } },
          slots: { memory: "none" },
        },
      },
    };
    const registry = await withPluginCache(cache, () =>
      mode === "async" ? loadOpenClawPluginsAsync(options) : loadOpenClawPlugins(options),
    );
    const record = registry.plugins.find(({ id }) => id === plugin.id);
    expect(record).toMatchObject({ origin: "bundled", status: "loaded" });
    const source = capturePluginStateOperationModuleSource(getPluginInstance(record!), () => {});

    expect(source?.resolve("upload-operation-api.js")).toMatchObject({
      modulePath: operation,
      boundaryRoot: plugin.dir,
      origin: "bundled",
      pluginId: plugin.id,
    });
    expect(() => source?.resolve("missing-operation-api.js")).toThrow(
      "absent from its captured source family",
    );
  },
);

it.each([
  ["async", "relative"],
  ["synchronous CLI", "relative"],
  ["async", "package import"],
  ["synchronous CLI", "package import"],
])(
  "captures bundled operation bytes with %s preparation and %s dependencies",
  async (mode, dependencyKind) => {
    const bundled = makePluginLoaderTempDir();
    const plugin = writePlugin({
      id: "bundled-operations",
      dir: path.join(bundled, "bundled-operations"),
      filename: "index.cjs",
      registration: "",
    });
    const reference = dependencyKind === "relative" ? "./operation.cjs" : "#dep";
    fs.writeFileSync(
      path.join(plugin.dir, "state-operation-api.cjs"),
      `module.exports = require(${JSON.stringify(reference)});`,
    );
    fs.writeFileSync(
      path.join(plugin.dir, "other-operation-api.cjs"),
      `module.exports = require(${JSON.stringify(reference)});`,
    );
    const dependencyRoot = path.join(plugin.dir, "node_modules", "operation-dependency");
    if (dependencyKind === "package import") {
      const manifestPath = path.join(plugin.dir, "package.json");
      const manifest = { name: "bundled-operations", imports: { "#dep": "operation-dependency" } };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      fs.mkdirSync(dependencyRoot, { recursive: true });
      fs.writeFileSync(
        path.join(dependencyRoot, "package.json"),
        JSON.stringify({ name: "operation-dependency", main: "operation.cjs" }),
      );
    }
    const dependency = path.join(
      dependencyKind === "relative" ? plugin.dir : dependencyRoot,
      "operation.cjs",
    );
    fs.writeFileSync(dependency, "exports.value = 'captured';");
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = bundled;
    delete process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS;
    await using cache = createPluginCache();
    await withPluginSourceCaptureStorage(
      { stateDir: makePluginLoaderTempDir(), placement: "state" },
      () =>
        withPluginCache(cache, async () => {
          const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
          const visit = vi.spyOn(sourceReferences, "visitPluginSourceReferences");
          const createResolver = vi.spyOn(jitiFactory, "createJiti");
          const options = {
            activate: false,
            config: {
              plugins: {
                allow: [plugin.id],
                entries: { [plugin.id]: { enabled: true } },
                slots: { memory: "none" },
              },
            },
          };
          const registry =
            mode === "async"
              ? await loadOpenClawPluginsAsync(options)
              : loadOpenClawPlugins(options);
          const record = registry.plugins.find(({ id }) => id === plugin.id)!;
          expect(record).toMatchObject({ origin: "bundled", status: "loaded" });
          if (mode === "async") {
            expect(visit).not.toHaveBeenCalled();
            expect(createResolver).not.toHaveBeenCalled();
            const workers = new Set(
              posts.mock.contexts.filter(
                (worker): worker is NativeWorker =>
                  worker instanceof NativeWorker &&
                  worker.sourcePath?.includes("plugin-generation-preparation") === true,
              ),
            );
            expect(workers.size).toBe(1);
            expect([...workers][0]?.executionStopped).toBe(true);
          } else {
            expect(visit).toHaveBeenCalled();
          }
          const source = capturePluginStateOperationModuleSource(
            getPluginInstance(record),
            () => {},
          )!;
          fs.unlinkSync(dependency);
          const readOperation = (owner: typeof source, name: string) =>
            loadValidatedPublicSurfaceModule({
              ...owner.resolve(name),
              capturedSource: true,
              surfaceLabel: "bundled operation fixture",
            });
          expect(readOperation(source, "state-operation-api.cjs")).toMatchObject({
            value: "captured",
          });
          if (mode === "async") {
            fs.writeFileSync(dependency, "exports.value = 'replacement';");
            const nextRoot = makePluginLoaderTempDir();
            fs.cpSync(bundled, nextRoot, { recursive: true });
            process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = nextRoot;
            await using replacement = createPluginCache();
            await withPluginCache(replacement, async () => {
              const next = await loadOpenClawPluginsAsync({ ...options, cache: false });
              const nextRecord = next.plugins.find(({ id }) => id === plugin.id)!;
              const nextSource = capturePluginStateOperationModuleSource(
                getPluginInstance(nextRecord),
                () => {},
              )!;
              expect(readOperation(nextSource, "other-operation-api.cjs")).toMatchObject({
                value: "replacement",
              });
            });
          }
          expect(readOperation(source, "other-operation-api.cjs")).toMatchObject({
            value: "captured",
          });
        }),
    );
  },
);

function fixture() {
  useNoBundledPlugins();
  const provider = (id: string, label: string) =>
    writePlugin({
      id: `${id}-external`,
      registration: `api.registerProvider({ id: "${id}", label: "${label}", auth: [] });`,
    });
  const first = provider("first", "First");
  const second = provider("second", "Second");
  return {
    first,
    second,
    options: {
      activate: false,
      config: {
        plugins: {
          allow: [first.id, second.id],
          load: { paths: [first.file, second.file] },
          slots: { memory: "none" },
        },
      },
    },
  };
}

async function isolated<T>(run: (input: ReturnType<typeof fixture>) => Promise<T>) {
  await using cache = createPluginCache();
  return await withPluginSourceCaptureStorage(
    { stateDir: makePluginLoaderTempDir(), placement: "state" },
    () => withPluginCache(cache, () => run(fixture())),
  );
}

it.each([
  { label: "below threshold", registerMs: 4_999, warning: false },
  { label: "at threshold", registerMs: 5_000, warning: false },
  { label: "above threshold", registerMs: 5_001, warning: true },
  { label: "slow acquisition and import only", registerMs: 0, loadMs: 6_001, warning: false },
  { label: "failed registration", registerMs: 6_001, fail: true, warning: false },
  { label: "no tool registrations", registerMs: 6_001, noTools: true, warning: true },
])("emits only advisory slow-registration warnings: $label", (scenario) =>
  isolated(async ({ first, options }) => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const event = `registration-timing:${first.file}`;
    const phases: string[] = [];
    const advance = (phase: string) => {
      phases.push(phase);
      clock += phase === "load" ? (scenario.loadMs ?? 0) : scenario.registerMs;
    };
    const prepare = preparation.preparePluginGenerationArtifact;
    vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementation(async (params) => {
      const artifact = await prepare(params);
      clock += scenario.loadMs ?? 0;
      return artifact;
    });
    const tools = scenario.noTools
      ? ""
      : `api.registerTool(() => { throw new Error("factory must stay lazy"); }, {
          names: ["timing_first", "timing_second", "timing_first"],
        });
        api.registerTool(() => { throw new Error("unnamed factory must stay lazy"); });`;
    fs.writeFileSync(
      first.file,
      `const process = require("node:process");
      process.emit(${JSON.stringify(event)}, "load");
      module.exports = { id: ${JSON.stringify(first.id)}, register(api) {
        ${tools}
        process.emit(${JSON.stringify(event)}, "register");
        ${scenario.fail ? 'throw new Error("register failed");' : ""}
      } };`,
    );
    writeFixtureJson(first.dir, "openclaw.plugin.json", {
      id: first.id,
      configSchema: { type: "object", additionalProperties: false },
      contracts: { tools: ["timing_first", "timing_second"] },
    });
    const warn = vi.fn();
    process.on(event, advance);
    try {
      const registry = await loadOpenClawPluginsAsync({
        ...options,
        logger: { info() {}, warn, error() {} },
      });
      expect(phases).toEqual(["load", "register"]);
      expect(registry.plugins.find(({ id }) => id === first.id)?.status).toBe(
        scenario.fail ? "error" : "loaded",
      );
      expect(registry.tools.filter(({ pluginId }) => pluginId === first.id)).toHaveLength(
        scenario.fail || scenario.noTools ? 0 : 2,
      );
      const warnings = warn.mock.calls
        .map(([message]) => message)
        .filter((message) => message.includes("plugin registration took"));
      expect(warnings).toEqual(
        scenario.warning
          ? [
              `[plugins] first-external plugin registration took ${scenario.registerMs.toFixed(1)}ms (>5000ms); ` +
                (scenario.noTools
                  ? "0 tool registrations; 0 registered tool names. "
                  : "2 tool registrations; 2 registered tool names. ") +
                "Registration completed (advisory only).",
            ]
          : [],
      );
    } finally {
      process.off(event, advance);
    }
  }),
);

it("reports the shared external preparation worker once in ordinary startup logs", () =>
  isolated(async ({ options }) => {
    const info = vi.fn();
    const trace = createGatewayStartupTrace({ info } as never);
    try {
      const registry = await loadOpenClawPluginsAsync({ ...options, startupTrace: trace });
      expect(registry.plugins.filter((plugin) => plugin.status === "loaded")).toHaveLength(2);
      const preparationMessages = info.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.startsWith("startup trace: plugins.gateway-load.plugin."));
      expect(
        preparationMessages.filter((message) =>
          message.includes("plugin-generation-preparation.worker.js:1"),
        ),
        preparationMessages.join("\n"),
      ).toHaveLength(1);
    } finally {
      trace.close();
    }
  }));

it.each(["preparing", "registering", "acquisition fails", "disposal fails"])(
  "finishes one tool load when a sync caller arrives while %s",
  (phase) =>
    isolated(async ({ first, second, options }) => {
      const input = { ...options, toolDiscovery: true };
      const event = `register-tool:${first.file}`;
      const scope = new AsyncLocalStorage<string>();
      const registrations: [string, string | undefined][] = [];
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const disposed = vi.fn();
      let reentry: unknown;
      const observe = (id: string) => {
        registrations.push([id, scope.getStore()]);
        if (id === first.id) {
          try {
            loadOpenClawPlugins(input);
          } catch (error) {
            reentry = error;
          }
          if (phase === "registering") {
            entered.resolve();
          }
        }
      };
      for (const [plugin, name] of [
        [first, "first_tool"],
        [second, "second_tool"],
      ] as const) {
        writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
          id: plugin.id,
          configSchema: { type: "object", additionalProperties: false },
          contracts: { tools: [name] },
        });
        fs.writeFileSync(
          plugin.file,
          `module.exports = { id: ${JSON.stringify(plugin.id)}, register(api) {
            api.registerTool(() => null, { names: [${JSON.stringify(name)}] });
            require("node:process").emit(${JSON.stringify(event)}, ${JSON.stringify(plugin.id)});
          } };`,
        );
      }
      const failure = new Error(phase);
      if (phase !== "registering") {
        const prepare = preparation.preparePluginGenerationArtifact;
        vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementationOnce(
          async (params) => {
            if (phase === "acquisition fails") {
              entered.resolve();
              await release.promise;
              throw markPluginSourceAcquisitionError(failure);
            }
            const prepared = await prepare(params);
            const dispose = prepared.artifact.disposeAsync;
            prepared.artifact.disposeAsync = async () => {
              await dispose();
              disposed();
              if (phase === "disposal fails") {
                throw failure;
              }
            };
            entered.resolve();
            await release.promise;
            return prepared;
          },
        );
      }
      process.on(event, observe);
      const loading = scope.run("first", () => loadOpenClawPluginsAsync(input));
      try {
        await Promise.race([
          entered.promise,
          loading.then(() => {
            throw new Error("Tool load finished before the expected suspension");
          }),
        ]);
        const waiting = Promise.allSettled([
          loadOpenClawPluginsAsync(input),
          loadOpenClawPluginsAsync({ ...input, throwOnLoadError: true }),
        ]);
        const sync = scope.run("second", () => loadOpenClawPlugins(input));
        expect(sync.tools.flatMap((tool) => tool.names)).toEqual(["first_tool", "second_tool"]);
        expect(getPluginCacheRetention(getPluginCache())).toBeDefined();
        // Cache hits retain the registry synchronously, before the original worker can settle.
        const retain = vi.fn();
        const later = loadOpenClawPluginsAsync(input, retain);
        const retainedBeforeRelease = retain.mock.calls.length;
        // Finish a turn with the worker still held so cleanup cannot settle the waiters.
        const early = await Promise.race([waiting, nextEventLoopTurn().then(() => [])]);
        release.resolve();
        if (phase === "disposal fails") {
          await expect(loading).rejects.toBe(failure);
        } else {
          expect(await loading).toBe(sync);
        }
        await expect(later).resolves.toBe(sync);
        expect(retainedBeforeRelease).toBe(1);
        expect(early).toHaveLength(2);
        for (const result of early) {
          expect(result.status === "fulfilled" && result.value).toBe(sync);
        }
        expect(getPluginCacheRetention(getPluginCache())).toBeUndefined();
        expect(registrations).toEqual([
          [first.id, "first"],
          [second.id, "first"],
        ]);
        expect(reentry).toBeInstanceOf(Error);
        expect(String(reentry)).toContain("plugin load reentry");
        const acquired = phase === "preparing" || phase === "disposal fails";
        expect(disposed).toHaveBeenCalledTimes(acquired ? 1 : 0);
      } finally {
        release.resolve();
        process.off(event, observe);
        await Promise.allSettled([loading]);
      }
    }),
);

it("bounds source acquisition and waits before publishing registrations in order", () =>
  isolated(async ({ options }) => {
    const more = Array.from({ length: 4 }, (_, index) =>
      writePlugin({ id: `extra-${index}`, registration: "" }),
    );
    options.config.plugins.allow.push(...more.map(({ id }) => id));
    options.config.plugins.load.paths.push(...more.map(({ file }) => file));
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const prepare = preparation.preparePluginGenerationArtifact;
    const detail = vi.fn();
    const now = performance.now.bind(performance);
    let preparationDelay = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + preparationDelay);
    let published = false;
    let active = 0;
    let peak = 0;
    vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementation(async (params) => {
      peak = Math.max(peak, ++active);
      if (active === Math.min(4, availableParallelism())) {
        entered.resolve();
      }
      try {
        await release.promise;
        preparationDelay += 1_000;
        return await prepare(params);
      } finally {
        active--;
      }
    });
    const loading = loadOpenClawPluginsAsync({ ...options, startupTrace: { detail } }).then(
      (registry) => {
        published = true;
        return registry;
      },
    );
    try {
      await Promise.race([
        entered.promise,
        loading.then(() => {
          throw new Error("Registry published before source acquisition");
        }),
      ]);
      expect(published).toBe(false);
    } finally {
      release.resolve();
    }
    const registry = await loading;
    expect(peak).toBe(Math.min(4, availableParallelism()));
    expect(registry.providers.map(({ provider }) => provider.label)).toEqual(["First", "Second"]);
    expect(registry.plugins.map(({ id, status }) => [id, status])).toEqual([
      ["first-external", "loaded"],
      ["second-external", "loaded"],
      ...more.map(({ id }) => [id, "loaded"]),
    ]);
    expect(registry.diagnostics.filter(({ level }) => level === "error")).toEqual([]);
    for (const id of ["first-external", "second-external"]) {
      const metrics = Object.fromEntries(
        detail.mock.calls.find(([name]) => name === `plugins.gateway-load.plugin.${id}`)![1],
      );
      expect(metrics.modulePreparationMs).toBeGreaterThanOrEqual(1_000);
      expect(metrics.modulePreparationMs).toBeLessThanOrEqual(metrics.loadMs);
    }
  }));

it("records acquisition failure for one plugin and still loads its sibling", () =>
  isolated(async ({ first, second, options }) => {
    const prepare = preparation.preparePluginGenerationArtifact;
    vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementation(async (params) => {
      if (params.rootDir === first.dir) {
        throw new Error("source acquisition failed");
      }
      return prepare(params);
    });
    const invalid = writePlugin({
      id: "invalid-external",
      registration: "throw new Error('invalid config must not execute');",
      configSchema: { type: "object", required: ["missing"] },
    });
    options.config.plugins.allow.push(invalid.id);
    options.config.plugins.load.paths.splice(1, 0, invalid.file);
    const registry = await loadOpenClawPluginsAsync(options);
    expect(
      registry.diagnostics.filter(({ level }) => level === "error").map(({ pluginId }) => pluginId),
    ).toEqual([first.id, invalid.id]);
    expect(registry.plugins.map(({ id }) => id)).toEqual([first.id, invalid.id, second.id]);
    expect(registry.plugins.find((plugin) => plugin.id === first.id)?.status).toBe("error");
    expect(registry.plugins.find((plugin) => plugin.id === second.id)?.status).toBe("loaded");
    expect(registry.providers.map(({ provider }) => provider.label)).toEqual(["Second"]);
  }));

it.each(["synchronous CLI", "cached async"])("loads %s without worker acquisition", (mode) =>
  isolated(async ({ options }) => {
    const first = mode === "cached async" ? await loadOpenClawPluginsAsync(options) : undefined;
    vi.spyOn(preparation, "preparePluginGenerationArtifact").mockRejectedValue(
      new Error("worker unavailable"),
    );
    const registry =
      mode === "cached async"
        ? await loadOpenClawPluginsAsync(options)
        : loadOpenClawPlugins(options);
    if (first) {
      expect(registry).toBe(first);
    }
    expect(registry.providers.map(({ provider }) => provider.label)).toEqual(["First", "Second"]);
  }),
);

it.each([
  { first: "lenient", second: "strict", toolDiscovery: false },
  { first: "strict", second: "lenient", toolDiscovery: false },
  { first: "lenient", second: "strict", toolDiscovery: true },
] as const)(
  "applies the $second policy when joining a $first load (toolDiscovery=$toolDiscovery)",
  async ({ first, second, toolDiscovery }) => {
    useNoBundledPlugins();
    const counterKey = "__openclawJoinedLoadRegistrations";
    const plugin = writePlugin({
      id: "joined-load-failure",
      body: `module.exports = { id: "joined-load-failure", register() {
  globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;
  throw new Error("joined registration failed");
} };`,
    });
    const config = pluginFixtureConfig(plugin);
    const load = (policy: "lenient" | "strict") =>
      loadOpenClawPluginsAsync({
        config,
        activate: false,
        toolDiscovery,
        ...(policy === "strict" ? { throwOnLoadError: true } : {}),
      });
    try {
      const firstLoad = load(first);
      const secondLoad = load(second);
      const [strictResult, lenientResult] = await Promise.allSettled(
        first === "strict" ? [firstLoad, secondLoad] : [secondLoad, firstLoad],
      );
      expect(strictResult).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({ name: "PluginLoadFailureError" }),
      });
      expect(lenientResult).toMatchObject({
        status: "fulfilled",
        value: {
          plugins: expect.arrayContaining([
            expect.objectContaining({ id: plugin.id, status: "error" }),
          ]),
        },
      });
      expect(Reflect.get(globalThis, counterKey)).toBe(first === "lenient" ? 1 : 2);
    } finally {
      Reflect.deleteProperty(globalThis, counterKey);
    }
  },
);
