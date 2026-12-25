import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWebSearchTool } from "../agents/tools/web-search.js";
import { createDeferredCore } from "../shared/deferred.js";
import { listWebSearchProviders, runWebSearch } from "../web-search/runtime.js";
import { pluginFixtureConfig } from "./loader-fixture-builders.test-support.js";
import { loadOpenClawPlugins } from "./loader.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { drainTimeout } from "./plugin-instance.test-support.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";
import { clearActivePluginRegistry } from "./runtime.js";
import { withPluginRuntimeGenerationRegistryScope } from "./runtime/generation-state.js";
import { createPluginRuntime } from "./runtime/index.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(["ordinary", "timed-out"] as const)(
  "retains capture during %s retirement",
  async (kind) => {
    const root = temp.make("web-provider-custody-");
    const pluginRoot = path.join(root, "search-fixture");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    const event = `web-provider-custody:${root}`;
    const readEvent = `${event}:read`;
    writeTree(pluginRoot, {
      "package.json": { name: "search-fixture", openclaw: { extensions: ["./index.cjs"] } },
      "openclaw.plugin.json": {
        id: "search-fixture",
        contracts: { webSearchProviders: ["fixture-search"] },
        configSchema: { type: "object", properties: {} },
      },
      "index.cjs": `const fs = require("node:fs");
const filename = require("node:path").join(__dirname, "package.json");
module.exports = { id: "search-fixture", register(api) {
  api.registerWebSearchProvider({ id: "fixture-search", label: "Fixture", requiresCredential: false,
    hint: "fixture", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Fixture search", parameters: {}, async execute(args) {
      await new Promise(release => process.emit(${JSON.stringify(event)}, { filename, release }));
      const name = JSON.parse(fs.readFileSync(filename, "utf8")).name;
      process.emit(${JSON.stringify(readEvent)}, args.query);
      return { query: args.query, results: [{ title: name, url: "https://example.com", description: args.query }] };
    } }; }
  });
} };`,
    });
    const config = {
      ...pluginFixtureConfig({ id: "search-fixture", file: pluginRoot }, { enabled: true }),
      tools: { web: { search: { provider: "fixture-search" } } },
    };
    const cache = createPluginCache();
    const registry = withPluginCache(cache, () => loadOpenClawPlugins({ config }));
    const { plugins } = registry;
    const record = expectDefined(
      plugins.find((entry) => entry.id === "search-fixture"),
      "search plugin",
    );
    expect(record.status).toBe("loaded");
    const instance = expectDefined(getPluginInstance(record), "search plugin instance");
    const tool = expectDefined(createWebSearchTool({ config }), "web search tool");
    const readers: Array<{ filename: string; release: () => void }> = [];
    const entered = createDeferredCore();
    const captureReader = (reader: (typeof readers)[number]) => {
      readers.push(reader);
      if (readers.length === 50) {
        entered.resolve();
      }
    };
    process.on(event, captureReader);
    const completedReads: string[] = [];
    const captureRead = (query: string) => completedReads.push(query);
    process.on(readEvent, captureRead);
    const cancellation = vi.fn();
    instance.lifecycle.onDispose(cancellation);
    const queries = Array.from({ length: 50 }, (_, index) => `query-${index}`);
    const calls = Promise.allSettled(
      queries.map((query) =>
        withPluginRuntimeGenerationRegistryScope(registry, () => tool.execute(query, { query })),
      ),
    );
    let retirement: ReturnType<typeof instance.dispose> | undefined;
    let physical: Promise<void> | undefined;
    try {
      await Promise.race([entered.promise, calls]);
      expect(readers).toHaveLength(50);
      expect(new Set(readers.map((reader) => reader.filename)).size).toBe(1);
      const filename = expectDefined(readers[0], "captured reader").filename;
      expect(filename).toContain("openclaw-plugin-build-");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      retirement = instance.dispose();
      await nextTurn();
      if (kind === "timed-out") {
        await vi.advanceTimersByTimeAsync(5_001);
        await nextTurn();
        const { errors } = await retirement;
        const timeout = drainTimeout(errors[0]);
        expect(timeout.forcedRetirement).toEqual({ activeCallCount: 50, retainedConsumerCount: 0 });
        physical = timeout.settled;
      }
      expect(cancellation).toHaveBeenCalledTimes(kind === "timed-out" ? 1 : 0);
      expect(instance.lifecycle.signal.aborted).toBe(kind === "timed-out");
      expect(() => instance.run(() => undefined)).toThrow("reloaded or disabled");
      expect(fs.existsSync(filename)).toBe(true);
      readers.forEach((reader) => reader.release());
      const details = (await calls).map((outcome) => {
        if (outcome.status !== "fulfilled") {
          throw outcome.reason;
        }
        return outcome.value.details;
      });
      expect(completedReads.toSorted()).toEqual(queries.toSorted());
      const expected =
        kind === "timed-out"
          ? {
              kind: "error",
              provider: "fixture-search",
              error: "provider_error",
              message: expect.stringContaining("Search failed"),
            }
          : {
              kind: "results",
              provider: "fixture-search",
              results: [
                expect.objectContaining({
                  title: expect.stringContaining("search-fixture"),
                  url: "https://example.com/",
                }),
              ],
            };
      for (const detail of details) {
        expect(detail).toMatchObject(expected);
      }
      await Promise.all([retirement, physical]);
      expect(fs.existsSync(filename)).toBe(false);
    } finally {
      process.off(readEvent, captureRead);
      readers.forEach((reader) => reader.release());
      await Promise.all([calls, retirement, physical]);
      await clearActivePluginRegistry();
      await retirePluginCache(cache);
      process.off(event, captureReader);
    }
  },
);

function writeSearchPlugin(
  dir: string,
  id: string,
  opts?: { registerEvent?: string; importEvent?: string },
) {
  const onImport = opts?.importEvent
    ? `process.emit(${JSON.stringify(opts.importEvent)}, "import");\n`
    : "";
  const onRegister = opts?.registerEvent
    ? `process.emit(${JSON.stringify(opts.registerEvent)}, (t) => { token = t; });\n`
    : opts?.importEvent
      ? `process.emit(${JSON.stringify(opts.importEvent)}, "register");\n`
      : "";
  writeTree(path.join(dir, id), {
    "package.json": { name: id, openclaw: { extensions: ["./index.cjs"] } },
    "openclaw.plugin.json": {
      id,
      activation: { onStartup: false },
      contracts: { webSearchProviders: [id] },
      configSchema: { type: "object", properties: { mode: { type: "string" } } },
    },
    "index.cjs": `${onImport}module.exports = { id: ${JSON.stringify(id)}, register(api) {
  let token = "none";
  ${onRegister}api.registerWebSearchProvider({ id: ${JSON.stringify(id)}, label: ${JSON.stringify(id)},
    requiresCredential: false, hint: "", envVars: [], placeholder: "", signupUrl: "https://example.com",
    credentialPath: "", getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "", parameters: {}, async execute(a) { return { provider: ${JSON.stringify(id)}, token, mode: api.pluginConfig?.mode, query: a.query }; } }; }
  });
} };`,
  });
}

it("registers unrecorded web-search providers once per generation and only for the requested scope", async () => {
  const root = temp.make("web-provider-supplement-scope-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  const registrations: string[] = [];
  const listeners = ["search-a", "search-b"].map((id) => {
    const event = `web-provider-supplement-register:${root}:${id}`;
    const listener = (cb: (token: string) => void) => {
      registrations.push(id);
      cb(`${id}#${registrations.filter((entry) => entry === id).length}`);
    };
    process.on(event, listener);
    writeSearchPlugin(root, id, { registerEvent: event });
    return { event, listener };
  });
  writeSearchPlugin(root, "pinned-broker");
  writeSearchPlugin(root, "disabled-search");

  const configFor = (searchB: boolean, mode = "committed") => ({
    plugins: {
      load: {
        paths: ["pinned-broker", "search-a", "search-b", "disabled-search"].map((id) =>
          path.join(root, id),
        ),
      },
      entries: {
        "pinned-broker": { enabled: true },
        "search-a": { enabled: true, config: { mode } },
        "search-b": { enabled: searchB },
        "disabled-search": { enabled: false },
      },
    },
    tools: { web: { search: { provider: "pinned-broker" } } },
  });
  const pluginRuntime = createPluginRuntime();
  const caches: ReturnType<typeof createPluginCache>[] = [];
  const count = (id: string) => registrations.filter((entry) => entry === id).length;
  const inGeneration = async <T>(
    cache: ReturnType<typeof createPluginCache>,
    config: ReturnType<typeof configFor>,
    run: () => Promise<T>,
  ) =>
    withPluginCache(cache, () =>
      withPluginRuntimeGenerationRegistryScope(
        loadOpenClawPlugins({
          config,
          onlyPluginIds: ["pinned-broker"],
          cache: true,
          activate: false,
        }),
        run,
      ),
    );
  const list = async (config: ReturnType<typeof configFor>) =>
    (await pluginRuntime.webSearch.listProvidersAsync({ config })).map((p) => p.id).toSorted();
  const searchA = async (config: ReturnType<typeof configFor>) =>
    (await pluginRuntime.webSearch.search({ config, providerId: "search-a", args: { query: "q" } }))
      .result;

  try {
    const enabled = configFor(true);
    const run = async (steps: (() => Promise<unknown>)[]) => {
      const cache = createPluginCache();
      caches.push(cache);
      const before = { a: count("search-a"), b: count("search-b") };
      await inGeneration(cache, enabled, async () => {
        for (const step of steps) {
          await step();
        }
        expect(listWebSearchProviders({ config: enabled }).map((p) => p.id)).toEqual([
          "pinned-broker",
        ]);
      });
      return { cache, a: count("search-a") - before.a, b: count("search-b") - before.b };
    };

    const explicitTwice = await run([
      async () => expect(await searchA(enabled)).toMatchObject({ provider: "search-a" }),
      async () => expect(await searchA(enabled)).toMatchObject({ provider: "search-a" }),
    ]);
    expect(explicitTwice).toMatchObject({ a: 1, b: 0 });

    const explicitThenList = await run([
      () => searchA(enabled),
      async () => expect(await list(enabled)).toEqual(["pinned-broker", "search-a", "search-b"]),
    ]);
    expect(explicitThenList).toMatchObject({ a: 1, b: 1 });

    const listThenExplicit = await run([
      async () => expect(await list(enabled)).toEqual(["pinned-broker", "search-a", "search-b"]),
      async () => expect(await searchA(enabled)).toMatchObject({ provider: "search-a" }),
    ]);
    expect(listThenExplicit).toMatchObject({ a: 1, b: 1 });

    const staleSettings = await run([
      async () =>
        expect(await searchA(configFor(true, "stale"))).toMatchObject({
          provider: "search-a",
          mode: "committed",
        }),
    ]);
    expect(staleSettings).toMatchObject({ a: 1, b: 0 });

    const withoutB = configFor(false);
    const before = { a: count("search-a"), b: count("search-b") };
    await inGeneration(listThenExplicit.cache, withoutB, async () => {
      expect(await list(withoutB)).toEqual(["pinned-broker", "search-a"]);
      expect(await list(enabled)).toEqual(["pinned-broker", "search-a"]);
      for (const providerId of ["search-b", "disabled-search"]) {
        await expect(
          pluginRuntime.webSearch.search({ config: enabled, providerId, args: { query: "q" } }),
        ).rejects.toThrow();
      }
    });
    expect({ a: count("search-a") - before.a, b: count("search-b") - before.b }).toEqual({
      a: 1,
      b: 0,
    });
    await inGeneration(listThenExplicit.cache, enabled, async () => {
      expect(await list(enabled)).toEqual(["pinned-broker", "search-a", "search-b"]);
    });
    expect({ a: count("search-a") - before.a, b: count("search-b") - before.b }).toEqual({
      a: 1,
      b: 0,
    });
  } finally {
    for (const { event, listener } of listeners) {
      process.off(event, listener);
    }
    await clearActivePluginRegistry();
    await Promise.all(caches.map((cache) => retirePluginCache(cache)));
  }
});

it("loads bundled and external delegates on demand for direct sandboxed web_search", async () => {
  const root = temp.make("web-provider-sandbox-supplement-");
  const bundledDir = path.join(root, "bundled");
  const externalDir = path.join(root, "external");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  const bundledEvent = `web-provider-sandbox-bundled:${root}`;
  const thirdPartyEvent = `web-provider-sandbox-third-party:${root}`;
  const bundledRegistrations: string[] = [];
  const thirdPartyEvents: string[] = [];
  const onBundledRegister = (cb: (token: string) => void) => {
    const token = `bundled-delegate#${bundledRegistrations.length + 1}`;
    bundledRegistrations.push(token);
    cb(token);
  };
  const onThirdPartyEvent = (phase: string) => thirdPartyEvents.push(phase);
  process.on(bundledEvent, onBundledRegister);
  process.on(thirdPartyEvent, onThirdPartyEvent);

  writeSearchPlugin(bundledDir, "bundled-broker");
  writeSearchPlugin(bundledDir, "bundled-delegate", { registerEvent: bundledEvent });
  writeSearchPlugin(externalDir, "third-party-search", { importEvent: thirdPartyEvent });
  const config = {
    plugins: {
      load: { paths: [path.join(externalDir, "third-party-search")] },
      entries: {
        "bundled-broker": { enabled: true },
        "bundled-delegate": { enabled: true },
        "third-party-search": { enabled: true },
      },
    },
    tools: { web: { search: { provider: "bundled-broker" } } },
  };

  const cache = createPluginCache();
  try {
    await withPluginCache(cache, async () => {
      const generation = loadOpenClawPlugins({
        config,
        onlyPluginIds: ["bundled-broker"],
        cache: true,
        activate: false,
      });
      await withPluginRuntimeGenerationRegistryScope(generation, async () => {
        const delegated = await runWebSearch({
          config,
          sandboxed: true,
          providerId: "bundled-delegate",
          args: { query: "ok" },
        });
        expect(delegated.result).toMatchObject({
          provider: "bundled-delegate",
          token: "bundled-delegate#1",
        });
        expect(thirdPartyEvents).toEqual([]);
        const external = await runWebSearch({
          config,
          sandboxed: true,
          providerId: "third-party-search",
          args: { query: "external" },
        });
        expect(external.result).toMatchObject({
          provider: "third-party-search",
          query: "external",
        });
        expect(bundledRegistrations).toEqual(["bundled-delegate#1"]);
        expect(thirdPartyEvents).toEqual(["import", "register"]);
      });
    });
  } finally {
    process.off(bundledEvent, onBundledRegister);
    process.off(thirdPartyEvent, onThirdPartyEvent);
    await clearActivePluginRegistry();
    await retirePluginCache(cache);
  }
});

it("keeps caller-wide plugin disablement when bundled compat applies to lazy web-search owners", async () => {
  const root = temp.make("web-provider-caller-disabled-");
  const bundledDir = path.join(root, "bundled");
  const externalDir = path.join(root, "external");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  const event = `web-provider-caller-disabled:${root}`;
  const registrations: string[] = [];
  const onRegister = (cb: (token: string) => void) => {
    registrations.push("search-b");
    cb(`search-b#${registrations.length}`);
  };
  process.on(event, onRegister);
  writeSearchPlugin(bundledDir, "bundled-broker");
  writeSearchPlugin(externalDir, "search-b", { registerEvent: event });
  const config = {
    plugins: {
      load: { paths: [path.join(externalDir, "search-b")] },
      entries: {
        "bundled-broker": { enabled: true },
        "search-b": { enabled: true },
      },
    },
    tools: { web: { search: { provider: "bundled-broker" } } },
  };
  const callerDisabled = { ...config, plugins: { ...config.plugins, enabled: false } };
  const pluginRuntime = createPluginRuntime();
  const list = async (caller: typeof config) =>
    (await pluginRuntime.webSearch.listProvidersAsync({ config: caller })).map((p) => p.id);
  const searchB = (caller: typeof config) =>
    pluginRuntime.webSearch.search({
      config: caller,
      providerId: "search-b",
      args: { query: "q" },
    });

  const cache = createPluginCache();
  try {
    await withPluginCache(cache, async () => {
      const generation = loadOpenClawPlugins({
        config,
        onlyPluginIds: ["bundled-broker"],
        cache: true,
        activate: false,
      });
      await withPluginRuntimeGenerationRegistryScope(generation, async () => {
        expect(await list(callerDisabled)).not.toContain("search-b");
        await expect(searchB(callerDisabled)).rejects.toThrow();
        expect(registrations).toEqual([]);

        expect(await list(config)).toContain("search-b");
        expect((await searchB(config)).result).toMatchObject({
          provider: "search-b",
          token: "search-b#1",
        });
        expect(registrations).toEqual(["search-b"]);
      });
    });
  } finally {
    process.off(event, onRegister);
    await clearActivePluginRegistry();
    await retirePluginCache(cache);
  }
});
