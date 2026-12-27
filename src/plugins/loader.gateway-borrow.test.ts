import { afterEach, expect, it } from "vitest";
import { retainPreparedPluginRegistry } from "../agents/prepared-model-runtime.plugin-lifetime.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { disposeLoaderFixtures, writeFixtureJson } from "./loader-fixture-builders.test-support.js";
import { activatePluginRegistry } from "./loader-shared.js";
import type { PluginLoadOptions } from "./loader-types.js";
import {
  acquirePluginRegistryForInspection,
  clearPluginRegistryLoadCache,
  loadOpenClawPlugins,
  loadOpenClawPluginsAsync,
} from "./loader.js";
import {
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { getPluginRegistryResourceOwner } from "./registry-lifecycle.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
} from "./runtime.js";
import { getPluginRuntimeLoadContext } from "./runtime/load-context.js";
import { bindPluginToolCallbacks } from "./tool-factory-runtime.js";

const lenderId = "borrow-lender";
const freshId = "borrow-fresh";
const evaluations = Symbol.for("openclaw.test.borrowEvaluations");

function writeProbePlugin(id: string, body = "", registerBody = "") {
  const plugin = writePlugin({
    id,
    body: `const counts = (globalThis[Symbol.for("openclaw.test.borrowEvaluations")] ??= {});
      counts[${JSON.stringify(id)}] = (counts[${JSON.stringify(id)}] ?? 0) + 1;
      const generation = counts[${JSON.stringify(id)}];
      ${body}
      module.exports = { id: ${JSON.stringify(id)}, register(api) {
        api.registerTool({ name: ${JSON.stringify(`${id.replaceAll("-", "_")}_probe`)},
          description: "Report the module generation", parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: String(generation) }] }; } });
        ${registerBody}
      } };`,
  });
  writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
    id,
    configSchema: { type: "object", properties: {} },
    contracts: { tools: [`${id.replaceAll("-", "_")}_probe`] },
  });
  return plugin;
}

const registries: PluginRegistry[] = [];
afterEach(async () => {
  await disposeLoaderFixtures(registries);
  await clearActivePluginRegistry();
  clearRuntimeConfigSnapshot();
  Reflect.deleteProperty(globalThis, evaluations);
  resetPluginLoaderTestStateForTest();
});

function setupLender(freshBody?: string, lenderRegisterBody?: string) {
  useNoBundledPlugins();
  const lender = writeProbePlugin(lenderId, "", lenderRegisterBody);
  const fresh = writeProbePlugin(freshId, freshBody);
  const options: PluginLoadOptions = {
    config: {
      plugins: {
        allow: [lenderId, freshId],
        load: { paths: [lender.file, fresh.file] },
        slots: { memory: "none" },
      },
    },
    cache: false,
  };
  const gateway = loadOpenClawPlugins({
    ...options,
    onlyPluginIds: [lenderId],
    activate: false,
    runtimeSideEffects: true,
  });
  registries.push(gateway);
  activatePluginRegistry(gateway, null, "gateway-bindable");
  const gatewayRecord = gateway.plugins.find((record) => record.id === lenderId);
  const gatewayInstance = gatewayRecord && getPluginInstance(gatewayRecord);
  if (!gatewayRecord || !gatewayInstance) {
    throw new Error("Expected the Gateway-owned lender instance");
  }
  const borrowOptions: PluginLoadOptions = {
    ...options,
    activate: false,
    preferBuiltPluginArtifacts: true,
    borrowRegistry: gateway,
  };
  return { gateway, gatewayRecord, gatewayInstance, borrowOptions };
}

function bindProbe(registry: PluginRegistry, pluginId: string) {
  const entry = registry.tools.find((tool) => tool.pluginId === pluginId);
  const tool = entry?.factory({});
  if (!entry || !tool || Array.isArray(tool)) {
    throw new Error(`Expected the ${pluginId} probe tool`);
  }
  return bindPluginToolCallbacks(entry, registry, tool);
}

const firstGeneration = { content: [{ type: "text", text: "1" }] };
const expectFirstGeneration = (registry: PluginRegistry, call: string) =>
  expect(bindProbe(registry, lenderId).execute(call, {})).resolves.toMatchObject(firstGeneration);

it.each(["prepared", "inspection"] as const)(
  "releases a %s registry without disposing borrowed Gateway instances",
  async (mode) => {
    const { gateway, gatewayRecord, gatewayInstance, borrowOptions } = setupLender();
    const { cache: _cache, ...inspectionOptions } = borrowOptions;
    const inspection =
      mode === "inspection"
        ? await acquirePluginRegistryForInspection(inspectionOptions)
        : undefined;
    const prepared = inspection?.registry ?? loadOpenClawPlugins(borrowOptions);
    if (!inspection) {
      registries.push(prepared);
    }
    const freshRecord = prepared.plugins.find((record) => record.id === freshId);
    const freshInstance = freshRecord && getPluginInstance(freshRecord);
    expect(prepared.plugins.find((record) => record.id === lenderId)).toBe(gatewayRecord);
    expect(Reflect.get(globalThis, evaluations)).toEqual({ [lenderId]: 1, [freshId]: 1 });
    await expectFirstGeneration(prepared, "borrowed");

    const release = inspection?.release ?? retainPreparedPluginRegistry(prepared);
    expect(gatewayInstance.owner?.registry).toBe(gateway);
    await release?.();
    expect(freshInstance?.acceptingCalls).toBe(false);
    await expectFirstGeneration(gateway, "lender");
  },
);

it("rolls back a failed borrowing load without retiring borrowed Gateway instances", async () => {
  const { gateway, borrowOptions } = setupLender('throw new Error("fresh plugin failed");');
  expect(() => loadOpenClawPlugins({ ...borrowOptions, throwOnLoadError: true })).toThrow(
    /fresh plugin failed|failed to load/,
  );
  await expectFirstGeneration(gateway, "lender");
});

it("stops borrowed callbacks when the lending Gateway retires the instance", async () => {
  const { gateway, borrowOptions } = setupLender();
  const prepared = loadOpenClawPlugins(borrowOptions);
  registries.push(prepared);
  const bound = bindProbe(prepared, lenderId);
  await expect(bound.execute("before", {})).resolves.toMatchObject(firstGeneration);
  await disposePluginRegistryInstances(gateway);
  await expect(bound.execute("after", {})).rejects.toThrow(/no longer active/);
});

it.each(["uncommitted", "different scope", "original scope"] as const)(
  "does not borrow a live Gateway service for %s plugin config",
  async (mode) => {
    const { gateway, gatewayRecord, borrowOptions } = setupLender();
    const owner = createPluginRegistryOwner(gateway);
    const config = {
      ...borrowOptions.config,
      plugins: {
        ...borrowOptions.config?.plugins,
        entries: mode === "original scope" ? undefined : { [lenderId]: { config: { limit: 2 } } },
      },
    };
    if (mode !== "uncommitted") {
      setRuntimeConfigSnapshot({
        ...config,
        plugins: { ...config.plugins, entries: { [lenderId]: { config: { limit: 1 } } } },
      });
    }
    try {
      const prepared = loadOpenClawPlugins({ ...borrowOptions, config });
      registries.push(prepared);
      expect(prepared.plugins.find(({ id }) => id === lenderId)).not.toBe(gatewayRecord);
      await expect(bindProbe(prepared, lenderId).execute("scoped", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "2" }],
      });
    } finally {
      await owner.close();
    }
  },
);

it.each([true, false])("never adopts a predecessor's loan (lender supplied: %s)", async (lend) => {
  const { gateway, gatewayRecord, gatewayInstance, borrowOptions } = setupLender();
  const first = loadOpenClawPlugins({ ...borrowOptions, onlyPluginIds: [lenderId] });
  registries.push(first);
  const releaseFirst = retainPreparedPluginRegistry(first);
  const next = loadOpenClawPlugins({
    ...borrowOptions,
    onlyPluginIds: [lenderId],
    previousRegistry: first,
    borrowRegistry: lend ? gateway : undefined,
  });
  registries.push(next);
  const releaseNext = retainPreparedPluginRegistry(next);
  try {
    expect.soft(next.plugins[0] === gatewayRecord).toBe(lend);
    expect.soft(gatewayInstance.owner?.registry).toBe(gateway);
    await releaseFirst?.();
    await expect(bindProbe(next, lenderId).execute("successor", {})).resolves.toMatchObject({
      content: [{ type: "text", text: lend ? "1" : "2" }],
    });
    await releaseNext?.();
    expect.soft(gatewayInstance.acceptingCalls).toBe(true);
    await expectFirstGeneration(gateway, "gateway");
  } finally {
    await releaseFirst?.();
    await releaseNext?.();
  }
});

it("copies a retained lender's hook refusals once when its predecessor borrowed the same record", () => {
  // Two genuine registrations of a hook the policy refuses (conversation access unset).
  const { gateway, gatewayRecord, borrowOptions } = setupLender(
    undefined,
    'api.on("before_prompt_build", () => undefined); api.on("before_prompt_build", () => undefined);',
  );
  const lenderRefusals = gateway.blockedHooks.filter((entry) => entry.pluginId === lenderId);
  expect(lenderRefusals).toHaveLength(2);
  const first = loadOpenClawPlugins({ ...borrowOptions, onlyPluginIds: [lenderId] });
  registries.push(first);
  expect(first.plugins[0]).toBe(gatewayRecord);
  expect(first.blockedHooks).toStrictEqual(lenderRefusals);
  let predecessor = first;
  // Each successor sees both the predecessor (which lists the lender's record) and the lender.
  for (let generation = 0; generation < 3; generation += 1) {
    const next = loadOpenClawPlugins({
      ...borrowOptions,
      onlyPluginIds: [lenderId],
      previousRegistry: predecessor,
      borrowRegistry: gateway,
    });
    registries.push(next);
    expect(next.plugins[0]).toBe(gatewayRecord);
    expect(next.blockedHooks).toStrictEqual(lenderRefusals);
    predecessor = next;
  }
});

it("reuses cached borrowed registries across worktrees and interleaved configs without reloading, and invalidates on reload", async () => {
  const { gateway, gatewayRecord, borrowOptions } = setupLender();
  const { cache: _cache, ...cachedBorrowBase } = borrowOptions;
  const counts = (globalThis as Record<symbol, Record<string, number>>)[evaluations]!;
  expect(counts[lenderId]).toBe(1);
  expect(counts[freshId] ?? 0).toBe(0);

  const cfgA: PluginLoadOptions["config"] = {
    ...cachedBorrowBase.config,
    plugins: {
      ...cachedBorrowBase.config?.plugins,
      entries: { [freshId]: { enabled: true, config: { slot: "a" } } },
    },
  };
  const cfgB: PluginLoadOptions["config"] = {
    ...cachedBorrowBase.config,
    plugins: {
      ...cachedBorrowBase.config?.plugins,
      entries: { [freshId]: { enabled: true, config: { slot: "b" } } },
    },
  };
  const loadFor = (
    config: PluginLoadOptions["config"],
    workspaceDir: string,
    borrowRegistry = gateway,
  ) => {
    const manifestRegistry = loadPluginManifestRegistryCore({ config });
    return loadOpenClawPluginsAsync({
      ...cachedBorrowBase,
      borrowRegistry,
      config,
      workspaceDir,
      manifestRegistry,
    });
  };

  const [warmA, joinedA] = await Promise.all([
    loadFor(cfgA, "/tmp/worktree-a-0"),
    loadFor(cfgA, "/tmp/worktree-a-joined"),
  ]);
  const warmB = await loadFor(cfgB, "/tmp/worktree-b-0");
  registries.push(warmA, warmB);
  expect(warmA).not.toBe(warmB);
  expect(getPluginRegistryResourceOwner(joinedA)).toBe(getPluginRegistryResourceOwner(warmA));
  expect(getPluginRuntimeLoadContext(warmA)?.workspaceDir).toBe("/tmp/worktree-a-0");
  expect(getPluginRuntimeLoadContext(joinedA)?.workspaceDir).toBe("/tmp/worktree-a-joined");
  expect(warmA.plugins.find((record) => record.id === lenderId)).toBe(gatewayRecord);
  expect(warmB.plugins.find((record) => record.id === lenderId)).toBe(gatewayRecord);
  expect(counts[lenderId]).toBe(1);
  expect(counts[freshId]).toBe(2);

  for (let i = 1; i <= 5; i += 1) {
    const nextA = await loadFor(cfgA, `/tmp/worktree-a-${i}`);
    const nextB = await loadFor(cfgB, `/tmp/worktree-b-${i}`);
    expect(getPluginRegistryResourceOwner(nextA)).toBe(getPluginRegistryResourceOwner(warmA));
    expect(getPluginRegistryResourceOwner(nextB)).toBe(getPluginRegistryResourceOwner(warmB));
    expect(getPluginRuntimeLoadContext(nextA)?.workspaceDir).toBe(`/tmp/worktree-a-${i}`);
    expect(getPluginRuntimeLoadContext(nextB)?.workspaceDir).toBe(`/tmp/worktree-b-${i}`);
  }
  expect(getPluginRuntimeLoadContext(warmA)?.workspaceDir).toBe("/tmp/worktree-a-0");
  expect(getPluginRuntimeLoadContext(warmB)?.workspaceDir).toBe("/tmp/worktree-b-0");
  expect(counts[lenderId]).toBe(1);
  expect(counts[freshId]).toBe(2);

  clearPluginRegistryLoadCache();
  const reloadedA = await loadFor(cfgA, "/tmp/worktree-a-reload");
  registries.push(reloadedA);
  expect(reloadedA).not.toBe(warmA);
  expect(reloadedA.plugins.find((record) => record.id === lenderId)).toBe(gatewayRecord);
  expect(counts[lenderId]).toBe(1);
  expect(counts[freshId]).toBe(3);

  await disposePluginRegistryInstances(gateway);
  const replacementGateway = loadOpenClawPlugins({
    ...cachedBorrowBase,
    borrowRegistry: undefined,
    onlyPluginIds: [lenderId],
    activate: false,
    runtimeSideEffects: true,
    cache: false,
  });
  registries.push(replacementGateway);
  activatePluginRegistry(replacementGateway, null, "gateway-bindable");
  const replacementRecord = replacementGateway.plugins.find((record) => record.id === lenderId);
  const afterReplacement = await loadFor(cfgA, "/tmp/worktree-a-next-gen", replacementGateway);
  registries.push(afterReplacement);
  expect(afterReplacement).not.toBe(reloadedA);
  expect(afterReplacement.plugins.find((record) => record.id === lenderId)).toBe(replacementRecord);
  expect(counts[lenderId]).toBe(2);
  expect(counts[freshId]).toBe(4);
});
