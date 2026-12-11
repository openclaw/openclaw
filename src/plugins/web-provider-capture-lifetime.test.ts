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
    // Gateway turns execute inside the generation that registered the provider.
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

it("reuses supplemental web-search registrations across list and delegated search with the real loader", async () => {
  const root = temp.make("web-provider-supplement-reuse-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  const registerEvent = `web-provider-supplement-register:${root}`;
  const registrations: string[] = [];
  let nextToken = 0;
  const onRegister = (cb: (token: string) => void) => {
    const token = `delegate-search#${++nextToken}`;
    registrations.push(token);
    cb(token);
  };
  process.on(registerEvent, onRegister);

  const writeSearchPlugin = (id: string, body: string) =>
    writeTree(path.join(root, id), {
      "package.json": { name: id, openclaw: { extensions: ["./index.cjs"] } },
      "openclaw.plugin.json": {
        id,
        activation: { onStartup: false },
        contracts: { webSearchProviders: [id] },
        configSchema: { type: "object", properties: {} },
      },
      "index.cjs": body,
    });

  writeSearchPlugin(
    "pinned-broker",
    `module.exports = { id: "pinned-broker", register(api) {
  api.registerWebSearchProvider({ id: "pinned-broker", label: "Pinned", requiresCredential: false,
    hint: "pinned", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Pinned", parameters: {}, async execute(args) { return { provider: "pinned-broker", query: args.query }; } }; }
  });
} };`,
  );
  writeSearchPlugin(
    "delegate-search",
    `module.exports = { id: "delegate-search", register(api) {
  let token = "unassigned";
  process.emit(${JSON.stringify(registerEvent)}, (assigned) => { token = assigned; });
  api.registerWebSearchProvider({ id: "delegate-search", label: "Delegate", requiresCredential: false,
    hint: "delegate", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Delegate", parameters: {}, async execute(args) { return { provider: "delegate-search", token, query: args.query }; } }; }
  });
} };`,
  );
  writeSearchPlugin(
    "disabled-search",
    `module.exports = { id: "disabled-search", register(api) {
  api.registerWebSearchProvider({ id: "disabled-search", label: "Disabled", requiresCredential: false,
    hint: "disabled", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Disabled", parameters: {}, async execute() { return { provider: "disabled-search" }; } }; }
  });
} };`,
  );

  const config = {
    plugins: {
      load: {
        paths: [
          path.join(root, "pinned-broker"),
          path.join(root, "delegate-search"),
          path.join(root, "disabled-search"),
        ],
      },
      entries: {
        "pinned-broker": { enabled: true },
        "delegate-search": { enabled: true },
        "disabled-search": { enabled: false },
      },
    },
    tools: { web: { search: { provider: "pinned-broker" } } },
  };

  const pluginRuntime = createPluginRuntime();
  const cache1 = createPluginCache();
  const cache2 = createPluginCache();
  try {
    await withPluginCache(cache1, async () => {
      const generation1 = loadOpenClawPlugins({
        config,
        onlyPluginIds: ["pinned-broker"],
        cache: true,
        activate: false,
      });
      await withPluginRuntimeGenerationRegistryScope(generation1, async () => {
        const listed = await pluginRuntime.webSearch.listProvidersAsync({ config });
        expect(listed.map((p) => p.id)).toEqual(["delegate-search", "pinned-broker"]);
        expect(registrations).toEqual(["delegate-search#1"]);
        const listedDelegate = expectDefined(
          listed.find((p) => p.id === "delegate-search"),
          "listed delegate",
        );
        const listedResult = await expectDefined(
          listedDelegate.createTool({ config }),
          "listed delegate tool",
        ).execute({ query: "from-list" });
        expect(listedResult).toMatchObject({
          provider: "delegate-search",
          token: "delegate-search#1",
        });

        const delegated = await pluginRuntime.webSearch.search({
          config,
          providerId: "delegate-search",
          args: { query: "from-search" },
        });
        expect(delegated.result).toMatchObject({
          provider: "delegate-search",
          token: "delegate-search#1",
        });
        expect(registrations).toEqual(["delegate-search#1"]);

        expect(listWebSearchProviders({ config }).map((p) => p.id)).toEqual(["pinned-broker"]);
      });
    });

    await withPluginCache(cache2, async () => {
      const generation2 = loadOpenClawPlugins({
        config,
        onlyPluginIds: ["pinned-broker"],
        cache: true,
        activate: false,
      });
      await withPluginRuntimeGenerationRegistryScope(generation2, async () => {
        const delegated = await pluginRuntime.webSearch.search({
          config,
          providerId: "delegate-search",
          args: { query: "search-first" },
        });
        expect(delegated.result).toMatchObject({
          provider: "delegate-search",
          token: "delegate-search#2",
        });
        const listed = await pluginRuntime.webSearch.listProvidersAsync({ config });
        expect(listed.map((p) => p.id)).toEqual(["delegate-search", "pinned-broker"]);
        const listedDelegate = expectDefined(
          listed.find((p) => p.id === "delegate-search"),
          "listed delegate 2",
        );
        const listedResult = await expectDefined(
          listedDelegate.createTool({ config }),
          "listed delegate tool 2",
        ).execute({ query: "list-second" });
        expect(listedResult).toMatchObject({
          provider: "delegate-search",
          token: "delegate-search#2",
        });
        expect(registrations).toEqual(["delegate-search#1", "delegate-search#2"]);
      });
    });
  } finally {
    process.off(registerEvent, onRegister);
    await clearActivePluginRegistry();
    await retirePluginCache(cache1);
    await retirePluginCache(cache2);
  }
});

it("keeps direct sandboxed web_search on bundled delegates without importing third-party plugins", async () => {
  const root = temp.make("web-provider-sandbox-supplement-");
  const bundledDir = path.join(root, "bundled");
  const externalDir = path.join(root, "external");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  const bundledEvent = `web-provider-sandbox-bundled:${root}`;
  const thirdPartyEvent = `web-provider-sandbox-third-party:${root}`;
  const bundledRegistrations: string[] = [];
  const thirdPartyEvents: string[] = [];
  let nextToken = 0;
  const onBundledRegister = (cb: (token: string) => void) => {
    const token = `bundled-delegate#${++nextToken}`;
    bundledRegistrations.push(token);
    cb(token);
  };
  const onThirdPartyEvent = (phase: string) => {
    thirdPartyEvents.push(phase);
  };
  process.on(bundledEvent, onBundledRegister);
  process.on(thirdPartyEvent, onThirdPartyEvent);

  const writeSearchPlugin = (dir: string, id: string, body: string) =>
    writeTree(path.join(dir, id), {
      "package.json": { name: id, openclaw: { extensions: ["./index.cjs"] } },
      "openclaw.plugin.json": {
        id,
        activation: { onStartup: false },
        contracts: { webSearchProviders: [id] },
        configSchema: { type: "object", properties: {} },
      },
      "index.cjs": body,
    });

  writeSearchPlugin(
    bundledDir,
    "bundled-broker",
    `module.exports = { id: "bundled-broker", register(api) {
  api.registerWebSearchProvider({ id: "bundled-broker", label: "Broker", requiresCredential: false,
    hint: "broker", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Broker", parameters: {}, async execute(args) { return { provider: "bundled-broker", query: args.query }; } }; }
  });
} };`,
  );
  writeSearchPlugin(
    bundledDir,
    "bundled-delegate",
    `module.exports = { id: "bundled-delegate", register(api) {
  let token = "unassigned";
  process.emit(${JSON.stringify(bundledEvent)}, (assigned) => { token = assigned; });
  api.registerWebSearchProvider({ id: "bundled-delegate", label: "Bundled", requiresCredential: false,
    hint: "bundled", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "Bundled", parameters: {}, async execute(args) { return { provider: "bundled-delegate", token, query: args.query }; } }; }
  });
} };`,
  );
  writeSearchPlugin(
    externalDir,
    "third-party-search",
    `process.emit(${JSON.stringify(thirdPartyEvent)}, "import");
module.exports = { id: "third-party-search", register(api) {
  process.emit(${JSON.stringify(thirdPartyEvent)}, "register");
  api.registerWebSearchProvider({ id: "third-party-search", label: "ThirdParty", requiresCredential: false,
    hint: "third-party", envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
    getCredentialValue() {}, setCredentialValue() {},
    createTool() { return { description: "ThirdParty", parameters: {}, async execute(args) { return { provider: "third-party-search", query: args.query }; } }; }
  });
} };`,
  );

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
          args: { query: "sandboxed-delegate" },
        });
        expect(delegated).toEqual({
          provider: "bundled-delegate",
          result: {
            provider: "bundled-delegate",
            token: "bundled-delegate#1",
            query: "sandboxed-delegate",
          },
        });
        await expect(
          runWebSearch({
            config,
            sandboxed: true,
            providerId: "third-party-search",
            args: { query: "blocked-third-party" },
          }),
        ).rejects.toThrow("bundled or verified official");
        expect(bundledRegistrations).toEqual(["bundled-delegate#1"]);
        expect(thirdPartyEvents).toEqual([]);
      });
    });
  } finally {
    process.off(bundledEvent, onBundledRegister);
    process.off(thirdPartyEvent, onThirdPartyEvent);
    await clearActivePluginRegistry();
    await retirePluginCache(cache);
  }
});
