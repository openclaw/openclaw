import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindPluginMetadataSnapshotCache, createPluginCache } from "../plugins/plugin-cache.js";
import { pluginInvocationContext } from "../plugins/plugin-instance-scope.js";
import { createTestInstance } from "../plugins/plugin-instance.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { PreparedModelCatalogAuth } from "./prepared-model-runtime-auth.js";
import {
  createNativeLoginRecheck,
  createPreparedAccountCatalogAccess,
} from "./prepared-model-runtime.catalog-auth.js";
import { ownPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";

const native = vi.hoisted(() => ({
  id: "fixture-cli",
  probe: vi.fn<NonNullable<ProviderPlugin["prepareSyntheticAuth"]>>(),
  unrelatedProbe: vi.fn<NonNullable<ProviderPlugin["prepareSyntheticAuth"]>>(),
}));

// mock-isolation: Supply discovery descriptors without loading installed plugins or CLI processes.
vi.mock("../plugins/provider-discovery.runtime.js", () => ({
  resolvePluginDiscoveryProvidersRuntime: () =>
    [native.id, "unrelated-cli"].map((id) => ({
      id,
      label: id,
      auth: [],
      prepareSyntheticAuth: id === native.id ? native.probe : native.unrelatedProbe,
    })),
}));

const nativeLogin = {
  apiKey: "synthetic-native-presence",
  source: "Fixture CLI login",
  mode: "oauth",
  nativeAuth: {
    runtime: "fixture-cli",
    mode: "oauth",
    display: { kind: "subscription", plan: "Max" },
  },
} as const;
const sharedCredential = { type: "api_key", key: "synthetic-shared-key" } as const;
const savedCredential = { type: "api_key", key: "synthetic-saved-key" } as const;
const sharedProfiles = { "shared:account": { ...sharedCredential, provider: "shared" } };
const refreshAuth = vi.fn(async () => {
  throw new Error("Native login checks must not load durable auth in the catalog worker");
});

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
  native.probe.mockReset().mockResolvedValue(undefined);
  native.unrelatedProbe.mockReset();
  refreshAuth.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(refreshAuth).not.toHaveBeenCalled();
  expect(native.unrelatedProbe).not.toHaveBeenCalled();
});

function fixture(
  resources: AsyncDisposableStack,
  savedNativeProfile = false,
  pluginRegistry?: PluginRegistry,
) {
  const cache = resources.use(createPluginCache());
  const retirement = new AbortController();
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [native.id, "unrelated-cli", "shared"].map((id) => ({
      id,
      providers: [id],
      cliBackends: id === native.id ? [id] : [],
    })),
  });
  metadata.index.plugins[0]!.syntheticAuthRefs = [native.id];
  metadata.index.plugins[1]!.syntheticAuthRefs = ["unrelated-cli"];
  bindPluginMetadataSnapshotCache(metadata, cache);
  const pluginGeneration: PreparedModelRuntimePluginGeneration = {
    remoteCatalog: null,
    pluginMetadataSnapshot: metadata,
    inlineProviderModels: [],
    configuredCatalogEntries: [],
    ...(pluginRegistry ? { pluginRegistry } : {}),
  };
  resources.defer(ownPreparedPluginGeneration(pluginGeneration).retain());
  resources.defer(() => retirement.abort());
  const credentials: Record<string, { type: "api_key"; key: string }> = {
    shared: sharedCredential,
  };
  const profiles: PreparedModelCatalogAuth["authStore"]["profiles"] = { ...sharedProfiles };
  if (savedNativeProfile) {
    credentials[native.id] = savedCredential;
    profiles[`${native.id}:saved`] = { ...savedCredential, provider: native.id };
  }
  let auth: PreparedModelCatalogAuth = {
    authStore: { version: 1, profiles },
    credentials,
    authModes: Object.fromEntries(Object.keys(credentials).map((id) => [id, "api_key" as const])),
    providerAuthLabels: new Map(),
  };
  const publish = vi.fn((next: PreparedModelCatalogAuth) => (auth = next));
  const readAuth = () => auth;
  const recheck = createNativeLoginRecheck(
    {
      pluginGeneration,
      agentFacts: {
        input: { config: {}, agentDir: "/tmp/native-login-agent", agentId: "main" },
        env: {},
      },
      retirementSignal: retirement.signal,
      accountCatalog: createPreparedAccountCatalogAccess(() => !retirement.signal.aborted),
      normalizeProvider: (provider) => provider,
      assertCurrent: () => retirement.signal.throwIfAborted(),
      readAuth,
      refreshAuth,
    },
    [native.id, "unrelated-cli", "shared"],
    publish,
  );
  return { recheck, readAuth, publish, retirement };
}

async function tick(recheck: () => void | Promise<void | false>) {
  await vi.advanceTimersByTimeAsync(60_000);
  void recheck();
  await vi.advanceTimersByTimeAsync(0);
}

it("publishes native login recovery on forced admission recheck without waiting for the TTL", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth, publish } = fixture(resources);
  void recheck();
  expect(native.probe).not.toHaveBeenCalled();
  await tick(recheck);
  expect(publish).not.toHaveBeenCalled();

  native.probe.mockResolvedValue(nativeLogin);
  await recheck({ force: true });
  expect(readAuth().authModes).toEqual({
    shared: "api_key",
    "fixture-cli": {
      source: "native",
      mode: "oauth",
      display: { kind: "subscription", plan: "Max" },
    },
  });
  expect(readAuth().credentials?.[native.id]).toEqual({
    type: "api_key",
    key: nativeLogin.apiKey,
    nativeAuth: nativeLogin.nativeAuth,
  });
  await tick(recheck);
  expect(publish).toHaveBeenCalledOnce();

  native.probe.mockResolvedValue(undefined);
  await tick(recheck);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(readAuth().authModes).toEqual({ shared: "api_key" });
  expect(readAuth().credentials).toEqual({ shared: sharedCredential });
  expect(readAuth().authStore.profiles).toEqual(sharedProfiles);
});

it("shares a signed-out provider capture across sequential subagent recovery attempts", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth } = fixture(resources);
  const captures = new WeakSet<object>();
  const status = vi.fn();
  native.probe.mockImplementation(async ({ config }) => {
    if (config && !captures.has(config)) {
      captures.add(config);
      status();
    }
    return undefined;
  });
  await recheck({ force: true });
  await recheck({ force: true });
  expect(status).toHaveBeenCalledOnce();
  expect(readAuth().authModes[native.id]).toBeUndefined();
});

it("refreshes a config-scoped native probe for an explicit switch inside the TTL", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth } = fixture(resources);
  const cached = new WeakMap<object, typeof nativeLogin | undefined>();
  let signedIn = true;
  native.probe.mockImplementation(async ({ config }) => {
    if (!config) {
      throw new Error("Missing provider configuration");
    }
    if (!cached.has(config)) {
      cached.set(config, signedIn ? nativeLogin : undefined);
    }
    return cached.get(config);
  });
  await tick(recheck);
  expect(readAuth().authModes[native.id]).toMatchObject({ source: "native" });
  signedIn = false;
  await recheck();
  expect(native.probe).toHaveBeenCalledOnce();
  await recheck({ reason: "account-switch" });
  expect(readAuth().authModes[native.id]).toBeUndefined();
  await recheck({ force: true });
  expect(readAuth().authModes[native.id]).toBeUndefined();
  expect(readAuth().credentials?.[native.id]).toBeUndefined();
  signedIn = true;
  await recheck({ reason: "account-switch" });
  expect(readAuth().authModes[native.id]).toMatchObject({ source: "native" });
});

it("clears an earlier login when the native provider throws on forced refresh", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth } = fixture(resources);
  native.probe.mockResolvedValueOnce(nativeLogin);
  await tick(recheck);
  native.probe.mockRejectedValueOnce(new Error("native provider unavailable"));
  await recheck({ reason: "account-switch" });
  expect(readAuth().authModes[native.id]).toBeUndefined();
});

it("reports a failed forced check even when the last successful login remains cached", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth, publish } = fixture(resources);
  native.probe.mockResolvedValueOnce(nativeLogin);
  await tick(recheck);
  publish.mockImplementationOnce(() => {
    throw new Error("failed to publish refreshed credentials");
  });
  expect(await recheck({ reason: "account-switch" })).toBe(false);
  expect(readAuth().authModes[native.id]).toMatchObject({ source: "native" });
});

it("coalesces explicit switches behind an older discovery probe", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth } = fixture(resources);
  const discovery = createDeferredCore<typeof nativeLogin>();
  native.probe.mockImplementationOnce(() => discovery.promise);
  await tick(recheck);
  const switches = [recheck({ reason: "account-switch" }), recheck({ reason: "account-switch" })];
  discovery.resolve(nativeLogin);
  await Promise.all(switches);
  expect(native.probe).toHaveBeenCalledTimes(2);
  expect(readAuth().authModes[native.id]).toBeUndefined();
});

it("publishes a login whose check outlives the triggering read's plugin scope", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth, publish } = fixture(resources);
  let readOpen = true;
  const readScope = {
    lookup: () => {
      if (!readOpen) {
        throw new Error("Plugin fixture was reloaded or disabled");
      }
      return undefined;
    },
  };
  const probed = createDeferredCore();
  native.probe.mockImplementation(async () => {
    await probed.promise;
    pluginInvocationContext.getStore()?.lookup({} as never);
    return nativeLogin;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  const pending = pluginInvocationContext.run(readScope, () => recheck());
  readOpen = false;
  probed.resolve();
  await pending;
  expect(publish).toHaveBeenCalledOnce();
  expect(readAuth().authModes[native.id]).toEqual({
    source: "native",
    mode: "oauth",
    display: { kind: "subscription", plan: "Max" },
  });
});

it("keeps saved profile credentials authoritative across native login and logout", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth, publish } = fixture(resources, true);
  native.probe.mockResolvedValue(nativeLogin);
  await tick(recheck);
  native.probe.mockResolvedValue(undefined);
  await tick(recheck);
  expect(readAuth().credentials?.[native.id]).toEqual(savedCredential);
  expect(readAuth().authModes[native.id]).toBe("api_key");
  expect(publish).not.toHaveBeenCalled();
});

it("coalesces pending login checks and fences their result when the owner retires", async () => {
  await using resources = new AsyncDisposableStack();
  const { recheck, readAuth, publish, retirement } = fixture(resources);
  const completed = createDeferredCore<typeof nativeLogin>();
  native.probe.mockImplementation(() => completed.promise);
  resources.defer(async () => {
    completed.resolve(nativeLogin);
    await vi.advanceTimersByTimeAsync(0);
  });
  await tick(recheck);
  expect(native.probe).toHaveBeenCalledOnce();
  const signal = native.probe.mock.calls[0]![0].signal;
  await tick(recheck);
  expect(native.probe).toHaveBeenCalledOnce();
  retirement.abort();
  expect(signal?.aborted).toBe(true);
  completed.resolve(nativeLogin);
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).not.toHaveBeenCalled();
  expect(readAuth().authModes).toEqual({ shared: "api_key" });
});

it("lets an unrelated plugin reload while a native login probe is hung (#199521)", async () => {
  await using resources = new AsyncDisposableStack();
  const registry = createEmptyPluginRegistry();
  const [cliPlugin, unrelated] = [native.id, "unrelated-plugin"].map((id) => {
    const record = createPluginRecord({ id, status: "loaded" });
    registry.plugins.push(record);
    return createTestInstance(id, { record, registry });
  });
  const hung = createDeferredCore<undefined>();
  const probe = cliPlugin!.wrap(() => hung.promise);
  native.probe.mockImplementation(() => probe());
  const { recheck, publish } = fixture(resources, false, registry);
  resources.defer(() => hung.resolve(undefined));
  const pending = recheck({ force: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(native.probe).toHaveBeenCalledOnce();
  expect(cliPlugin!.retainedWorkCount).toBe(0);
  expect(cliPlugin!.ordinaryCallCount).toBe(1);
  expect(cliPlugin!.retentionSnapshot().references).toContainEqual(
    expect.objectContaining({
      kind: "call",
      owner: { agentId: "main", serviceId: "model-catalog-discovery" },
    }),
  );
  expect(unrelated!.retainedWorkCount).toBe(0);
  const releaseReservation = unrelated!.reserveReplacement();
  await unrelated!.waitForIdle(new AbortController().signal);
  releaseReservation();
  hung.resolve(undefined);
  await pending;
  expect(cliPlugin!.retainedWorkCount).toBe(0);
  expect(cliPlugin!.ordinaryCallCount).toBe(0);
  expect(publish).not.toHaveBeenCalled();
});
