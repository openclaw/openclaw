import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeFixtureJson } from "../plugins/loader-fixture-builders.test-support.js";
import { activatePluginRegistry } from "../plugins/loader-shared.js";
import { acquirePluginRegistryForInspection, loadOpenClawPlugins } from "../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  writePlugin,
  writePluginMetadata,
} from "../plugins/loader.test-fixtures.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import { bindPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
import { getPluginRegistryRuntime } from "../plugins/registry-runtime-binding.js";
import {
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "../plugins/runtime/generation-state.js";
import { prepareWorkspacePluginRegistries } from "./prepared-model-runtime.inbound-registry.js";
import { retainPreparedPluginRegistry } from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const channelId = "borrowed-channel";
const freshId = "prepared-only";

afterEach(() => {
  resetPluginLoaderTestStateForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});
afterAll(cleanupPluginLoaderFixturesForTest);

it.each(["direct-loader-successor", "prepared"] as const)(
  "revokes borrowed channel methods and read grants through %s without retiring the lender",
  async (producer) => {
    const root = tempDirs.make("openclaw-channel-borrowing-");
    const bundledDir = path.join(root, "bundled");
    const workspaceDir = path.join(root, "workspace");
    const channel = writePlugin({
      id: channelId,
      dir: path.join(bundledDir, channelId),
      filename: "index.cjs",
      registration: `const owner = api.config.agents.defaults.model;
        api.registerChannel({ plugin: {
          id: "borrowed-channel",
          meta: { id: "borrowed-channel", label: "Borrowed", selectionLabel: "Borrowed",
            docsPath: "/channels/fixture", blurb: "Borrowed channel fixture" },
          capabilities: { chatTypes: ["direct"] },
          config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
          outbound: { deliveryMode: "direct",
            async sendText() { return { channel: "borrowed-channel", messageId: owner }; } },
        } });`,
    });
    writePluginMetadata({ dir: channel.dir, id: channelId, channels: [channelId] });
    writePlugin({
      id: freshId,
      dir: path.join(bundledDir, freshId),
      filename: "index.cjs",
      registration: "",
    });
    vi.stubEnv("OPENCLAW_HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
    const config: OpenClawConfig = {
      agents: { defaults: { model: "fixture/gateway" } },
      plugins: {
        allow: [channelId, freshId],
        entries: { [channelId]: { enabled: true }, [freshId]: { enabled: true } },
        slots: { memory: "none" },
      },
    };
    setRuntimeConfigSnapshot(config);
    const metadata = loadPluginMetadataSnapshot({ config, workspaceDir });
    const options = {
      config,
      workspaceDir,
      manifestRegistry: metadata.manifestRegistry,
      discovery: metadata.discovery,
      preferBuiltPluginArtifacts: true,
      runtimeOptions: { allowGatewaySubagentBinding: true },
    };
    const registry = loadOpenClawPlugins({
      ...options,
      onlyPluginIds: [channelId],
      activate: false,
      runtimeSideEffects: true,
      cache: false,
    });
    const runtime = expectDefined(getPluginRegistryRuntime(registry), "loaded Gateway runtime");
    bindGatewayContextResolver(runtime, () => undefined);
    activatePluginRegistry(registry, null, "gateway-bindable", workspaceDir);
    const gateway = createPluginRegistryOwner(registry, workspaceDir);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await gateway.close();
    });
    const liveRecord = gateway.registry.plugins.find((record) => record.id === channelId)!;
    const liveInstance = getPluginInstance(liveRecord)!;
    const liveEntry = gateway.registry.channels[0]!;
    expect(liveEntry.captureReadAuthority?.()?.()).toBe(true);
    const buildResources = cleanup.use(
      new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry),
    );
    const acquired = await withPluginRuntimeRegistryScope(gateway.registry, async () => {
      if (producer === "direct-loader-successor") {
        const previous = await acquirePluginRegistryForInspection({
          ...options,
          onlyPluginIds: [channelId],
          borrowRegistry: gateway.registry,
        });
        try {
          return await acquirePluginRegistryForInspection({
            ...options,
            previousRegistry: previous?.registry,
            borrowRegistry: gateway.registry,
          });
        } finally {
          await previous?.release();
        }
      }
      const prepared = await prepareWorkspacePluginRegistries(
        { config, workspaceDir, agentDir: workspaceDir, allowGatewaySubagentBinding: true },
        metadata,
        (loaded) => buildResources.retainRegistry(loaded),
        undefined,
        true,
        undefined,
        () => [],
        [channelId, freshId],
        buildResources.load.bind(buildResources),
      );
      return {
        registry: expectDefined(prepared.runtimePluginRegistry, "prepared registry"),
        release: () => buildResources[Symbol.asyncDispose](),
      };
    });
    cleanup.defer(() => acquired.release());
    expect(acquired.registry.plugins.find((record) => record.id === channelId)).toBe(liveRecord);
    const resources = getPluginRegistryInspectionResources(acquired.registry)!;
    const scope = resources.createInvocationScope(acquired.registry);
    cleanup.defer(() => scope.release());
    const freshRecord = acquired.registry.plugins.find((record) => record.id === freshId)!;
    const freshInstance = getPluginInstance(freshRecord)!;
    const entry = acquired.registry.channels[0]!;
    const capture = entry.captureReadAuthority!;
    const grant = capture();
    const send = entry.plugin.outbound!.sendText!;
    const scopedCapture = scope.wrap(capture);
    const scopedGrant = scopedCapture();
    const scopedSend = scope.wrap(entry.plugin).outbound!.sendText!;
    const resolveRuntime = scope.wrap(entry.resolveChannelRuntime);
    const sendParams = { cfg: config, to: "fixture-room", text: "fixture message" };
    expect(grant?.()).toBe(true);
    expect(scopedGrant?.()).toBe(true);
    await expect(scopedSend(sendParams)).resolves.toMatchObject({
      messageId: "fixture/gateway",
    });
    scope.release();
    expect(() => scopedSend(sendParams)).toThrow("consumer is closed");
    expect.soft(() => scopedCapture()).toThrow("consumer is closed");
    expect.soft(() => scopedGrant?.()).toThrow("consumer is closed");
    expect.soft(() => resolveRuntime?.()).toThrow();
    await acquired.release();
    expect.soft(() => capture()).toThrow();
    expect.soft(() => grant?.()).toThrow();
    expect.soft(() => send(sendParams)).toThrow();
    expect(freshInstance.acceptingCalls).toBe(false);
    expect(liveInstance.hasRetainedConsumers).toBe(false);
    expect(liveEntry.captureReadAuthority?.()?.()).toBe(true);
    await expect(liveEntry.plugin.outbound!.sendText!(sendParams)).resolves.toMatchObject({
      messageId: "fixture/gateway",
    });
  },
);

it("isolates Gateway-owned prepared channel.runtimeContexts across active Gateway switches and default-mode inspections", async () => {
  const root = tempDirs.make("openclaw-prepared-context-isolation-");
  const bundledDir = path.join(root, "bundled");
  const workspaceDir = path.join(root, "workspace");
  const rootPlugin = writePlugin({
    id: channelId,
    dir: path.join(bundledDir, channelId),
    filename: "index.cjs",
    registration: `api.registerTool({
      name: "root_context_probe",
      description: "Read root channel runtime contexts",
      parameters: { type: "object", properties: {} },
      async execute() {
        return {
          content: [],
          details: {
            sentinel: api.runtime.channel.runtimeContexts.get({
              channelId: "proofchan", accountId: "default", capability: "sentinel",
            }),
            shared: api.runtime.channel.runtimeContexts.get({
              channelId: "proofchan", accountId: "default", capability: "shared",
            }),
            preparedOnly: api.runtime.channel.runtimeContexts.get({
              channelId: "proofchan", accountId: "default", capability: "prepared-only",
            }),
          },
        };
      },
    });`,
  });
  writeFixtureJson(rootPlugin.dir, "openclaw.plugin.json", {
    id: channelId,
    channels: [channelId],
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    contracts: { tools: ["root_context_probe"] },
  });
  const freshPlugin = writePlugin({
    id: freshId,
    dir: path.join(bundledDir, freshId),
    filename: "index.cjs",
    registration: `api.registerTool({
      name: "prepared_context_probe",
      description: "Read prepared channel runtime contexts",
      parameters: { type: "object", properties: {} },
      async execute() {
        const sentinelKey = { channelId: "proofchan", accountId: "default", capability: "sentinel" };
        const sharedKey = { channelId: "proofchan", accountId: "default", capability: "shared" };
        const preparedOnlyKey = { channelId: "proofchan", accountId: "default", capability: "prepared-only" };
        const before = api.runtime.channel.runtimeContexts.get(sentinelKey);
        const sharedBefore = api.runtime.channel.runtimeContexts.get(sharedKey);
        const localLease = api.runtime.channel.runtimeContexts.register({
          ...sharedKey,
          context: "prepared-local",
        });
        const sharedLocal = api.runtime.channel.runtimeContexts.get(sharedKey);
        localLease.dispose();
        const sharedAfterDispose = api.runtime.channel.runtimeContexts.get(sharedKey);
        const preparedOnly = api.runtime.channel.runtimeContexts.get(preparedOnlyKey);
        return {
          content: [],
          details: { before, sharedBefore, sharedLocal, sharedAfterDispose, preparedOnly },
        };
      },
    });`,
  });
  writeFixtureJson(freshPlugin.dir, "openclaw.plugin.json", {
    id: freshId,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    contracts: { tools: ["prepared_context_probe"] },
  });
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
  const config: OpenClawConfig = {
    plugins: {
      allow: [channelId, freshId],
      entries: { [channelId]: { enabled: true }, [freshId]: { enabled: true } },
      slots: { memory: "none" },
    },
  };
  setRuntimeConfigSnapshot(config);
  const metadata = loadPluginMetadataSnapshot({ config, workspaceDir });
  const baseLoadOptions = {
    config,
    workspaceDir,
    manifestRegistry: metadata.manifestRegistry,
    discovery: metadata.discovery,
    preferBuiltPluginArtifacts: true,
    runtimeOptions: { allowGatewaySubagentBinding: true },
  };
  const readTool = async (registry: ReturnType<typeof loadOpenClawPlugins>, toolName: string) => {
    const entry = registry.tools.find((tool) => tool.names.includes(toolName));
    const tool = entry?.factory({ config });
    if (!tool || Array.isArray(tool)) {
      throw new Error(`expected tool ${toolName}`);
    }
    return await tool.execute("probe", {});
  };
  const startGateway = (sentinel: string, shared: string, customOwner = false) => {
    const registry = loadOpenClawPlugins({
      ...baseLoadOptions,
      onlyPluginIds: [channelId],
      activate: false,
      runtimeSideEffects: true,
      cache: false,
    });
    const runtime = expectDefined(getPluginRegistryRuntime(registry), `runtime for ${sentinel}`);
    bindGatewayContextResolver(runtime, () => undefined);
    runtime.channel.runtimeContexts.register({
      channelId: "proofchan",
      accountId: "default",
      capability: "sentinel",
      context: sentinel,
    });
    runtime.channel.runtimeContexts.register({
      channelId: "proofchan",
      accountId: "default",
      capability: "shared",
      context: shared,
    });
    if (customOwner) {
      bindPluginRegistryGatewayOwner(registry, { current: () => registry });
      return { registry, runtime, owner: undefined };
    }
    activatePluginRegistry(registry, null, "gateway-bindable", workspaceDir);
    return { registry, runtime, owner: createPluginRegistryOwner(registry, workspaceDir) };
  };

  await using cleanup = new AsyncDisposableStack();
  const pinnedGatewayA = startGateway("pinned-a", "pinned-root-a", true);
  cleanup.defer(async () => {
    await disposePluginRegistryInstances(pinnedGatewayA.registry);
  });
  const gatewayA = startGateway("sentinel-a", "root-a");
  cleanup.defer(async () => {
    await gatewayA.owner!.close();
  });
  const gatewayB = startGateway("sentinel-b", "root-b");
  cleanup.defer(async () => {
    await gatewayB.owner!.close();
  });
  setActivePluginRegistry(gatewayB.registry, "gateway-b", "gateway-bindable", workspaceDir);

  const pinnedResources = cleanup.use(
    new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry),
  );
  const preparedPinnedA = await withPluginRuntimeRegistryScope(pinnedGatewayA.registry, () =>
    prepareWorkspacePluginRegistries(
      { config, workspaceDir, agentDir: workspaceDir, allowGatewaySubagentBinding: true },
      metadata,
      (loaded) => pinnedResources.retainRegistry(loaded),
      undefined,
      true,
      undefined,
      () => [],
      [channelId, freshId],
      pinnedResources.load.bind(pinnedResources),
    ),
  );
  const pinnedPreparedRegistry = expectDefined(
    preparedPinnedA.runtimePluginRegistry,
    "pinned A prepared registry",
  );
  expect(await readTool(pinnedPreparedRegistry, "prepared_context_probe")).toMatchObject({
    details: {
      before: "pinned-a",
      sharedBefore: "pinned-root-a",
      sharedLocal: "prepared-local",
      sharedAfterDispose: "pinned-root-a",
    },
  });

  const supersededResources = cleanup.use(
    new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry),
  );
  const preparedSupersededA = await withPluginRuntimeRegistryScope(gatewayA.registry, () =>
    prepareWorkspacePluginRegistries(
      { config, workspaceDir, agentDir: workspaceDir, allowGatewaySubagentBinding: true },
      metadata,
      (loaded) => supersededResources.retainRegistry(loaded),
      undefined,
      true,
      undefined,
      () => [],
      [channelId, freshId],
      supersededResources.load.bind(supersededResources),
    ),
  );
  const supersededRegistry = expectDefined(
    preparedSupersededA.runtimePluginRegistry,
    "superseded A prepared registry",
  );
  expect(await readTool(supersededRegistry, "prepared_context_probe")).toMatchObject({
    details: {
      before: undefined,
      sharedBefore: undefined,
      sharedLocal: "prepared-local",
      sharedAfterDispose: undefined,
    },
  });

  const liveResources = cleanup.use(
    new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry),
  );
  const preparedLiveB = await withPluginRuntimeRegistryScope(gatewayB.registry, () =>
    prepareWorkspacePluginRegistries(
      { config, workspaceDir, agentDir: workspaceDir, allowGatewaySubagentBinding: true },
      metadata,
      (loaded) => liveResources.retainRegistry(loaded),
      undefined,
      true,
      undefined,
      () => [],
      [channelId, freshId],
      liveResources.load.bind(liveResources),
    ),
  );
  const livePreparedRegistry = expectDefined(
    preparedLiveB.runtimePluginRegistry,
    "live B prepared registry",
  );
  const livePreparedPrimary = expectDefined(
    preparedLiveB.primaryRegistry,
    "live B primary registry",
  );
  const preparedOnlyLease = getPluginRegistryRuntime(
    livePreparedPrimary,
  )!.channel.runtimeContexts.register({
    channelId: "proofchan",
    accountId: "default",
    capability: "prepared-only",
    context: "prepared-b-only",
  });
  const preparedSharedLease = getPluginRegistryRuntime(
    livePreparedPrimary,
  )!.channel.runtimeContexts.register({
    channelId: "proofchan",
    accountId: "default",
    capability: "shared",
    context: "prepared-b-shared",
  });
  try {
    const rootReadInsideGen = await withPluginRuntimeGenerationRegistryScope(
      livePreparedRegistry,
      () => readTool(livePreparedRegistry, "root_context_probe"),
    );
    expect(rootReadInsideGen).toMatchObject({
      details: {
        sentinel: "sentinel-b",
        shared: "root-b",
        preparedOnly: undefined,
      },
    });
    expect(await readTool(livePreparedRegistry, "prepared_context_probe")).toMatchObject({
      details: {
        before: "sentinel-b",
        sharedBefore: "prepared-b-shared",
        sharedLocal: "prepared-local",
        sharedAfterDispose: "root-b",
        preparedOnly: "prepared-b-only",
      },
    });
    const defaultInspection = await withPluginRuntimeRegistryScope(gatewayB.registry, () =>
      withPluginRuntimeGenerationRegistryScope(livePreparedRegistry, async () => {
        const acquired = await acquirePluginRegistryForInspection({
          config,
          workspaceDir,
          manifestRegistry: metadata.manifestRegistry,
          discovery: metadata.discovery,
          preferBuiltPluginArtifacts: true,
        });
        try {
          return await readTool(acquired.registry, "prepared_context_probe");
        } finally {
          await acquired.release();
        }
      }),
    );
    expect(defaultInspection).toMatchObject({
      details: {
        before: undefined,
        sharedBefore: undefined,
        sharedLocal: "prepared-local",
        sharedAfterDispose: undefined,
        preparedOnly: undefined,
      },
    });
  } finally {
    preparedSharedLease.dispose();
    preparedOnlyLease.dispose();
  }
});
