import { rmSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  GatewayOperatorAccessDeniedError,
  resolveGatewayOperatorAccessAuthority as resolveAccess,
} from "../gateway/operator-access-policy.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { pluginFixtureConfig, writeFixtureJson } from "./loader-fixture-builders.test-support.js";
import { createLazyPluginRuntime } from "./loader-module-runtime.js";
import {
  loadAndActivateRootPluginRegistry,
  loadPluginRegistryHandle,
  resolveCompatibleRuntimePluginRegistry,
} from "./loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
  writePluginMetadata,
} from "./loader.test-fixtures.js";
import { bindPluginRegistryRuntime, getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import { createEmptyPluginRegistry } from "./registry.js";
import {
  clearActivePluginRegistry,
  getActivePluginRegistry,
  setActivePluginRegistry,
} from "./runtime.js";
import { createChannelRuntimeContextRegistry } from "./runtime/channel-runtime-contexts.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "./runtime/gateway-request-scope.js";
import type { PluginRuntime } from "./runtime/types.js";
import * as sdkAlias from "./sdk-alias.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginStateStoreForTests();
  resetPluginLoaderTestStateForTest();
  clearRuntimeConfigSnapshot();
});

afterAll(cleanupPluginLoaderFixturesForTest);

it.each([
  { explicit: "nodes", nodes: true, activate: false },
  { explicit: "neither facet after root activation", nodes: false, activate: true },
])("refreshes borrowed Gateway bindings with explicit $explicit", async (explicit) => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "runtime-owner-probe",
    registration: `api.registerTool({
      name: "runtime_owner_probe", description: "Read bound runtime owners",
      parameters: { type: "object", properties: {} },
      async execute() {
        const { nodes } = await api.runtime.nodes.list();
        const { messages } = await api.runtime.subagent.getSessionMessages({ sessionKey: "probe" });
        const current = await api.runtime.subagent.getCurrentExecution?.({
          sessionKey: "probe", sessionId: "probe", lifecycleRevision: null, taskRunId: "probe",
        });
        return { content: [], details: { nodes: nodes.map(node => node.nodeId), messages, current } };
      },
    });`,
  });
  writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
    id: plugin.id,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    contracts: { tools: ["runtime_owner_probe"] },
  });
  const createFacets = (owner: string): Pick<PluginRuntime, "nodes" | "subagent"> => {
    const facets: Pick<PluginRuntime, "nodes" | "subagent"> = {
      nodes: {
        list: async () => ({ nodes: [{ nodeId: owner }] }),
        invoke: vi.fn<PluginRuntime["nodes"]["invoke"]>(),
        openDuplex: vi.fn<PluginRuntime["nodes"]["openDuplex"]>(),
      },
      subagent: {
        complete: vi.fn<PluginRuntime["subagent"]["complete"]>(),
        forkSession: vi.fn<PluginRuntime["subagent"]["forkSession"]>(),
        runForkedTurn: vi.fn(async () => ({
          status: "refused" as const,
          reason: "tool_policy" as const,
        })),
        run: vi.fn<PluginRuntime["subagent"]["run"]>(),
        getCurrentExecution: async () => ({ runId: owner, generation: 1 }),
        waitForRun: vi.fn<PluginRuntime["subagent"]["waitForRun"]>(),
        getSessionMessages: async () => ({ messages: [owner] }),
        deleteSession: vi.fn<PluginRuntime["subagent"]["deleteSession"]>(),
      },
    };
    bindGatewayContextResolver(facets.subagent, () => undefined);
    return facets;
  };
  const resolveRuntimeModule = vi
    .spyOn(sdkAlias, "resolvePluginRuntimeModulePathWithDiagnostics")
    .mockImplementation(() => {
      throw new Error("borrowed facets must not load the broad runtime");
    });
  const createDonor = (owner: string) => {
    const facets = createFacets(owner);
    const reads = {
      nodes: vi.fn(() => facets.nodes),
      subagent: vi.fn(() => facets.subagent),
    };
    const registry = createEmptyPluginRegistry();
    const runtime = createLazyPluginRuntime({
      runtimeOptions: {
        get nodes() {
          return reads.nodes();
        },
        get subagent() {
          return reads.subagent();
        },
      },
    });
    const resolveGatewayContext = getGatewayContextResolver(facets.subagent);
    bindGatewayContextResolver(runtime, resolveGatewayContext);
    bindPluginRegistryRuntime(registry, runtime);
    return { registry, reads, resolveGatewayContext };
  };
  const supplied = createFacets("explicit");
  const options = {
    config: pluginFixtureConfig(plugin),
    runtimeOptions: {
      allowGatewaySubagentBinding: true,
      ...(explicit.nodes ? { nodes: supplied.nodes } : {}),
    },
  };
  const read = async (registry: ReturnType<typeof loadPluginRegistryHandle>) => {
    const tool = registry.tools[0]?.factory({ config: options.config });
    if (!tool || Array.isArray(tool)) {
      throw new Error("expected one runtime owner probe tool");
    }
    return await tool.execute("probe", {});
  };
  if (explicit.activate) {
    const donor = createDonor("gateway-a");
    setActivePluginRegistry(donor.registry, "gateway-a", "gateway-bindable");
    const registry = await loadAndActivateRootPluginRegistry(options);
    const expected = {
      details: {
        nodes: ["gateway-a"],
        messages: ["gateway-a"],
        current: { runId: "gateway-a", generation: 1 },
      },
    };
    expect(await read(registry)).toMatchObject(expected);
    expect(getActivePluginRegistry()).toBe(registry);
    expect(await loadAndActivateRootPluginRegistry(options)).toBe(registry);
    expect(resolveCompatibleRuntimePluginRegistry(options)).toBe(registry);
    expect(await read(registry)).toMatchObject(expected);
    expect(resolveRuntimeModule).not.toHaveBeenCalled();
    return;
  }
  let previous: ReturnType<typeof loadPluginRegistryHandle> | undefined;
  for (const owner of ["gateway-a", "gateway-b"]) {
    const donor = createDonor(owner);
    setActivePluginRegistry(donor.registry, owner, "gateway-bindable");
    const registry = loadPluginRegistryHandle(options);
    expect(donor.reads.nodes).not.toHaveBeenCalled();
    expect(donor.reads.subagent).not.toHaveBeenCalled();
    expect(getGatewayContextResolver(getPluginRegistryRuntime(registry)!)).toBe(
      donor.resolveGatewayContext,
    );
    expect(await read(registry)).toMatchObject({
      details: {
        nodes: [explicit.nodes ? "explicit" : owner],
        messages: [owner],
        current: { runId: owner, generation: 1 },
      },
    });
    expect(donor.reads.nodes.mock.calls.length > 0).toBe(!explicit.nodes);
    expect(donor.reads.subagent.mock.calls.length > 0).toBe(true);
    expect(loadPluginRegistryHandle(options)).toBe(registry);
    if (previous) {
      expect(registry).not.toBe(previous);
    }
    previous = registry;
  }
  expect(resolveRuntimeModule).not.toHaveBeenCalled();
});

it.each(["missing manifest", "registration failure", "disabled", "loaded"] as const)(
  "enforces a role's access-policy binding after %s",
  async (state) => {
    await withOpenClawTestState({ label: "loader-access-policy" }, async (testState) => {
      useNoBundledPlugins();
      const id = "required-access-policy";
      const owner = writePlugin({
        id,
        filename: "index.cjs",
        body: `module.exports = { id: "${id}", register(api) {
              ${state === "registration failure" ? 'throw new Error("access policy registration failed");' : ""}
              api.registerGatewayAccessPolicy({ authorize({ profile, requiredByRole }) {
                if (!requiredByRole || profile.assignedRole !== null) return undefined;
                return { signal: new AbortController().signal, assertCurrent() {} };
              } });
            } };`,
      });
      // Package-directory discovery requires its manifest; directly configured
      // standalone files intentionally support manifestless compatibility.
      writePluginMetadata({
        dir: owner.dir,
        id,
        packageJson: { name: id, version: "1.0.0", openclaw: { extensions: ["./index.cjs"] } },
      });
      const manifestPath = path.join(owner.dir, "openclaw.plugin.json");
      if (state === "missing manifest") {
        rmSync(manifestPath);
      }
      const optionalCheckEvent = `loader-access-policy:${testState.root}`;
      const optionalChecks = vi.fn();
      const optional = writePlugin({
        id: "optional-access-policy",
        registration: `api.registerGatewayAccessPolicy({ authorize({ profile, requiredByRole }) {
        process.emit(${JSON.stringify(optionalCheckEvent)}, profile.profileId, requiredByRole);
        return undefined;
      } });`,
      });
      const config = {
        gateway: {
          roles: {
            default: "visitor",
            definitions: {
              visitor: {
                sessions: { others: "view" },
                agents: ["main"],
                scopes: ["operator.sessions.read", "operator.sessions.write"],
                accessPolicyPlugin: id,
              },
              staff: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
              unbound: {
                sessions: { others: "view" },
                agents: ["main"],
                scopes: ["operator.sessions.read"],
              },
            },
          },
        },
        plugins: {
          allow: [id, optional.id],
          load: { paths: [owner.dir, optional.file] },
          entries: { [id]: { enabled: state !== "disabled" } },
          slots: { memory: "none" },
        },
      } satisfies OpenClawConfig;
      const visitor = ensureProfileForEmail("loader-visitor@example.test");
      const withRole = (role: string) => {
        const profile = ensureProfileForEmail(`loader-${role}@example.test`);
        setUserProfileRole(profile.id, role);
        return profile;
      };
      const staff = withRole("staff");
      const unbound = withRole("unbound");
      let registry: Awaited<ReturnType<typeof loadAndActivateRootPluginRegistry>> | undefined;
      const catalog = await prepareUserProfileCatalog();
      process.on(optionalCheckEvent, optionalChecks);
      try {
        registry = await loadAndActivateRootPluginRegistry({ config, cache: false });
        expect(getActivePluginRegistry()).toBe(registry);
        const record = registry.plugins.find((plugin) => plugin.id === id);
        if (state === "missing manifest") {
          expect(record).toBeUndefined();
          expect(registry.diagnostics).toContainEqual(
            expect.objectContaining({
              level: "error",
              source: manifestPath,
              message: expect.stringContaining("plugin manifest not found"),
            }),
          );
        } else if (state === "registration failure") {
          expect(record).toMatchObject({
            status: "error",
            failurePhase: "register",
            error: expect.stringContaining("access policy registration failed"),
          });
        } else {
          expect(record).toMatchObject({ status: state, enabled: state === "loaded" });
        }
        expect(registry.plugins).toContainEqual(
          expect.objectContaining({ id: optional.id, enabled: true, status: "loaded" }),
        );
        expect(registry.gatewayAccessPolicies.some((policy) => policy.pluginId === id)).toBe(
          state === "loaded",
        );
        if (state === "loaded") {
          const authority = expectDefined(
            resolveAccess(visitor.id, config),
            "loaded required access policy authority",
          );
          expect(authority.assertCurrent).not.toThrow();
          expect(optionalChecks).toHaveBeenCalledWith(visitor.id, false);
          const staffDefault = {
            ...config,
            gateway: { roles: { ...config.gateway.roles, default: "staff" } },
          };
          for (const unboundConfig of [staffDefault, { ...config, gateway: {} }]) {
            expect(resolveAccess(visitor.id, unboundConfig)).toBeNull();
            expect(resolveAccess(staff.id, unboundConfig)).toBeNull();
          }
        } else {
          expect(() => resolveAccess(visitor.id, config)).toThrow(GatewayOperatorAccessDeniedError);
          expect(optionalChecks).not.toHaveBeenCalled();
        }
        for (const profile of [staff, unbound]) {
          expect(resolveAccess(profile.id, config)).toBeNull();
          expect(optionalChecks).toHaveBeenCalledWith(profile.id, false);
        }
        optionalChecks.mockClear();
        expect(resolveAccess(GATEWAY_OWNER_PROFILE_ID, config)).toBeNull();
        expect(optionalChecks).not.toHaveBeenCalled();
      } finally {
        process.off(optionalCheckEvent, optionalChecks);
        catalog.release();
        if (registry) {
          await clearActivePluginRegistry(registry);
        }
      }
    });
  },
);

it("binds prepared channel.runtimeContexts strictly to the supplying Gateway donor", async () => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "runtime-context-probe",
    registration: `api.registerTool({
      name: "runtime_context_probe",
      description: "Read channel runtime contexts",
      parameters: { type: "object", properties: {} },
      async execute() {
        const key = { channelId: "whatsapp", accountId: "default", capability: "controller" };
        const before = api.runtime.channel.runtimeContexts.get(key);
        const localLease = api.runtime.channel.runtimeContexts.register({
          ...key,
          context: { owner: "local" },
        });
        const shadowed = api.runtime.channel.runtimeContexts.get(key);
        localLease.dispose();
        const afterDispose = api.runtime.channel.runtimeContexts.get(key);
        return { content: [], details: { before, shadowed, afterDispose } };
      },
    });`,
  });
  writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
    id: plugin.id,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    contracts: { tools: ["runtime_context_probe"] },
  });
  const createGatewayDonor = (owner: string) => {
    const registry = createEmptyPluginRegistry();
    const runtimeContexts = createChannelRuntimeContextRegistry();
    runtimeContexts.register({
      channelId: "whatsapp",
      accountId: "default",
      capability: "controller",
      context: { owner },
    });
    const runtime = {
      channel: { runtimeContexts },
    } as PluginRuntime;
    bindPluginRegistryRuntime(registry, runtime);
    return { registry, runtimeContexts };
  };
  const readProbe = async (
    registry: ReturnType<typeof loadPluginRegistryHandle>,
    config: OpenClawConfig,
  ) => {
    const tool = registry.tools[0]?.factory({ config });
    if (!tool || Array.isArray(tool)) {
      throw new Error("expected one runtime context probe tool");
    }
    return await tool.execute("probe", {});
  };
  const config = pluginFixtureConfig(plugin);
  const gatewayA = createGatewayDonor("gateway-a");
  const gatewayB = createGatewayDonor("gateway-b");

  setActivePluginRegistry(gatewayA.registry, "gateway-a", "gateway-bindable");
  const defaultModeRegistry = loadPluginRegistryHandle({ config });
  expect(await readProbe(defaultModeRegistry, config)).toMatchObject({
    details: { before: undefined, shadowed: { owner: "local" }, afterDispose: undefined },
  });

  const registryA = loadPluginRegistryHandle({
    config,
    runtimeOptions: { allowGatewaySubagentBinding: true },
  });
  expect(await readProbe(registryA, config)).toMatchObject({
    details: {
      before: { owner: "gateway-a" },
      shadowed: { owner: "local" },
      afterDispose: { owner: "gateway-a" },
    },
  });

  setActivePluginRegistry(gatewayB.registry, "gateway-b", "gateway-bindable");
  expect(await readProbe(registryA, config)).toMatchObject({
    details: {
      before: { owner: "gateway-a" },
      shadowed: { owner: "local" },
      afterDispose: { owner: "gateway-a" },
    },
  });

  const registryB = loadPluginRegistryHandle({
    config,
    runtimeOptions: { allowGatewaySubagentBinding: true },
  });
  expect(registryB).not.toBe(registryA);
  expect(await readProbe(registryB, config)).toMatchObject({
    details: {
      before: { owner: "gateway-b" },
      shadowed: { owner: "local" },
      afterDispose: { owner: "gateway-b" },
    },
  });
});

it("keys cached plugin loads by explicit channelRuntimeContexts donor and overlay callbacks", async () => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "runtime-context-cache-probe",
    registration: `api.registerTool({
      name: "runtime_context_cache_probe",
      description: "Read explicit runtime contexts",
      parameters: { type: "object", properties: {} },
      async execute() {
        return {
          content: [],
          details: {
            value: api.runtime.channel.runtimeContexts.get({
              channelId: "whatsapp",
              accountId: "default",
              capability: "controller",
            }),
          },
        };
      },
    });`,
  });
  writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
    id: plugin.id,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    contracts: { tools: ["runtime_context_cache_probe"] },
  });
  const config = pluginFixtureConfig(plugin);
  const donorA = createChannelRuntimeContextRegistry();
  donorA.register({
    channelId: "whatsapp",
    accountId: "default",
    capability: "controller",
    context: { owner: "donor-a" },
  });
  const donorB = createChannelRuntimeContextRegistry();
  donorB.register({
    channelId: "whatsapp",
    accountId: "default",
    capability: "controller",
    context: { owner: "donor-b" },
  });
  const overlayA = createChannelRuntimeContextRegistry();
  overlayA.register({
    channelId: "whatsapp",
    accountId: "default",
    capability: "controller",
    context: { owner: "overlay-a" },
  });
  const overlayB = createChannelRuntimeContextRegistry();
  overlayB.register({
    channelId: "whatsapp",
    accountId: "default",
    capability: "controller",
    context: { owner: "overlay-b" },
  });

  const regDonorA = loadPluginRegistryHandle({
    config,
    runtimeOptions: { channelRuntimeContextsDonor: () => donorA },
  });
  const regDonorB = loadPluginRegistryHandle({
    config,
    runtimeOptions: { channelRuntimeContextsDonor: () => donorB },
  });
  expect(regDonorB).not.toBe(regDonorA);
  const regOverlayA = loadPluginRegistryHandle({
    config,
    runtimeOptions: { channelRuntimeContextsOverlay: () => overlayA },
  });
  const regOverlayB = loadPluginRegistryHandle({
    config,
    runtimeOptions: { channelRuntimeContextsOverlay: () => overlayB },
  });
  expect(regOverlayB).not.toBe(regOverlayA);

  const read = async (reg: ReturnType<typeof loadPluginRegistryHandle>) => {
    const tool = reg.tools[0]?.factory({ config });
    if (!tool || Array.isArray(tool)) {
      throw new Error("expected probe tool");
    }
    return await tool.execute("probe", {});
  };
  expect(await read(regDonorA)).toMatchObject({ details: { value: { owner: "donor-a" } } });
  expect(await read(regDonorB)).toMatchObject({ details: { value: { owner: "donor-b" } } });
  expect(await read(regOverlayA)).toMatchObject({ details: { value: { owner: "overlay-a" } } });
  expect(await read(regOverlayB)).toMatchObject({ details: { value: { owner: "overlay-b" } } });
});
