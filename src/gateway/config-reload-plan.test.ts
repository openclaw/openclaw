import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginDefinition } from "../plugins/plugin-definition.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { diffConfigPaths, diffGatewayReloadPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  isNoopGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
  resolveConfigReloadMetadata,
  resolvePluginInstallReloadMetadata,
} from "./config-reload-plan.js";

describe("Gateway core reload policy", () => {
  beforeEach(() => setActivePluginRegistry(createEmptyPluginRegistry()));
  afterEach(() => resetPluginRuntimeStateForTest());

  it("hot-applies DeepSeek search credentials without replacing plugin resources", async () => {
    const { default: deepseek } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>({ pluginId: "deepseek", artifactBasename: "index.ts" });
    const registry = createEmptyPluginRegistry();
    deepseek.register?.(
      createTestPluginApi({
        id: "deepseek",
        registerReload(registration) {
          registry.reloads.push({ pluginId: "deepseek", source: "test", registration });
        },
      }),
    );
    setActivePluginRegistry(registry);
    const keyPath = "plugins.entries.deepseek.config.webSearch.apiKey";
    const config = (apiKey: unknown): OpenClawConfig => ({
      plugins: { entries: { deepseek: { enabled: true, config: { webSearch: { apiKey } } } } },
    });
    const previous = config({ source: "env", provider: "default", id: "DEEPSEEK_API_KEY" });
    const candidate = config({ source: "store", provider: "default", id: "DEEPSEEK_API_KEY" });
    for (const [before, after] of [
      [previous, candidate],
      [config(undefined), candidate],
      [candidate, config(undefined)],
    ] as const) {
      const paths = diffGatewayReloadPaths(before, after, listConfigReloadRefinementPrefixes());
      const plan = buildGatewayReloadPlan(paths, {
        previousConfig: before,
        candidateConfig: after,
      });
      expect(
        plan.hotReasons.some((path) => path === keyPath || path.startsWith(keyPath + ".")),
      ).toBe(true);
      expect(plan.reloadPlugins).toBe(false);
      expect(plan.disposeMcpRuntimes).toBe(false);
      expect(plan.restartGateway).toBe(false);
    }
    // Activation, code replacement, and undeclared settings still own normal settlement.
    expect(
      buildGatewayReloadPlan([keyPath + ".source", "plugins.entries.deepseek.enabled"])
        .reloadPlugins,
    ).toBe(true);
    expect(buildGatewayReloadPlan(["plugins.entries.deepseek.config.other"]).reloadPlugins).toBe(
      true,
    );
    expect(
      buildGatewayReloadPlan([keyPath + ".source"], {
        pluginLifecycle: {
          pluginIds: ["deepseek"],
          reason: "reload",
          operationId: "explicit-reload",
        },
      }).reloadPlugins,
    ).toBe(true);
  });

  it("hot-applies visitor limits while preserving replacement for resource changes", async () => {
    const { default: visitor } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>({ pluginId: "visitor-access", artifactBasename: "index.ts" });
    const registry = createEmptyPluginRegistry();
    if (visitor.reload) {
      registry.reloads.push({
        pluginId: "visitor-access",
        source: "test",
        registration: visitor.reload,
      });
    }
    setActivePluginRegistry(registry);
    const limits = ["maxVisitors", "defaultTtlDays"].map(
      (key) => `plugins.entries.visitor-access.config.${key}`,
    );
    expect(buildGatewayReloadPlan(limits)).toMatchObject({
      reloadPlugins: false,
      restartGateway: false,
    });
    for (const key of ["accountId", "appId", "apiToken", "policyName"]) {
      expect(
        buildGatewayReloadPlan([...limits, `plugins.entries.visitor-access.config.${key}`])
          .reloadPlugins,
      ).toBe(true);
    }
    expect(
      buildGatewayReloadPlan(limits, {
        pluginLifecycle: {
          pluginIds: ["visitor-access"],
          reason: "reload",
          operationId: "code-replacement",
        },
      }).reloadPlugins,
    ).toBe(true);
  });

  it.each(["memory-core", "none"])(
    "reloads the selected memory index service for provider changes (memory slot: %s)",
    async (memorySlot) => {
      const { default: memory } = await loadBundledPluginFacade<{
        default: OpenClawPluginDefinition;
      }>({ pluginId: "memory-core", artifactBasename: "index.ts" });
      if (!memory.register) {
        throw new Error("Memory plugin must expose its registration entry point");
      }
      const registry = createEmptyPluginRegistry();
      memory.register(
        createTestPluginApi({
          id: "memory-core",
          config: { plugins: { slots: { memory: memorySlot } } },
          registerService(service) {
            registry.services.push({
              pluginId: "memory-core",
              source: "test",
              origin: "bundled",
              id: service.id,
              service,
            });
          },
        }),
      );
      setActivePluginRegistry(registry);
      for (const path of [
        "models.providers.ollama.baseUrl",
        "models.providers.ollama.apiKey",
        "models.providers.ollama.headers",
        "models.providers.ollama",
        "models.providers",
      ]) {
        const plan = buildGatewayReloadPlan([path]);
        expect(plan.restartGateway, path).toBe(false);
        expect(plan.reloadPlugins, path).toBe(false);
        expect(plan.restartServices, path).toEqual(
          new Set(memorySlot === "memory-core" ? ["memory-core-index"] : []),
        );
      }
      expect(buildGatewayReloadPlan(["models.mode"]).restartServices).toEqual(new Set());
    },
  );

  it.each([
    { change: "allow", mode: "noop" },
    { change: "remove-policy", mode: "noop" },
    { change: "default", mode: "hot" },
    { change: "github-assignment", mode: "hot" },
    { change: "remove-role", mode: "hot" },
    { change: "mixed-role", mode: "hot" },
    { change: "mixed-gateway", mode: "restart" },
    { change: "effective-scopes", mode: "hot" },
    { change: "authored-scopes", mode: "hot" },
    { change: "missing-effective", mode: "hot" },
    { change: "missing-authored", mode: "hot" },
  ])("preserves reload ownership for role change: $change", ({ change, mode }) => {
    const roleName = "reader.modelPolicy.allow";
    const previous: OpenClawConfig = {
      gateway: {
        roles: {
          default: roleName,
          definitions: {
            [roleName]: {
              agents: "*",
              scopes: ["operator.write"],
              sessions: { others: "view" },
              modelPolicy: { allow: ["fixture/a", "fixture/b"] },
            },
            staff: { agents: "*", scopes: ["operator.admin"], sessions: { others: "write" } },
          },
        },
      },
    };
    const candidate = structuredClone(previous);
    const roles = candidate.gateway!.roles!;
    const role = roles.definitions[roleName]!;
    switch (change) {
      case "allow":
        role.modelPolicy = { allow: ["fixture/b"] };
        break;
      case "remove-policy":
        delete role.modelPolicy;
        break;
      case "default":
        roles.default = "staff";
        break;
      case "github-assignment":
        roles.assignments = { byGithubLogin: { "release-operator": "staff" } };
        break;
      case "remove-role":
        delete roles.definitions.staff;
        break;
      case "mixed-role":
        role.modelPolicy!.deny = ["fixture/a"];
        roles.definitions.staff!.agents = [];
        break;
      case "mixed-gateway":
        role.modelPolicy!.deny = ["fixture/a"];
        candidate.gateway!.port = 18790;
        break;
      case "effective-scopes":
      case "authored-scopes":
        role.modelPolicy!.deny = ["fixture/a"];
        role.scopes = ["operator.read"];
        break;
      case "missing-effective":
      case "missing-authored":
        role.modelPolicy!.deny = ["fixture/a"];
        break;
    }
    const previousCompareConfig = structuredClone(previous);
    const candidateCompareConfig = structuredClone(candidate);
    if (change === "effective-scopes") {
      candidateCompareConfig.gateway!.roles!.definitions[roleName]!.scopes = ["operator.write"];
    } else if (change === "authored-scopes") {
      role.scopes = ["operator.write"];
    }
    const changedPaths = diffGatewayReloadPaths(
      previousCompareConfig,
      candidateCompareConfig,
      listConfigReloadRefinementPrefixes(),
    );
    const plan = buildGatewayReloadPlan(changedPaths, {
      previousConfig: change === "missing-effective" ? undefined : previous,
      candidateConfig: candidate,
      previousCompareConfig: change === "missing-authored" ? undefined : previousCompareConfig,
      candidateCompareConfig,
    });
    expect(plan.restartGateway).toBe(mode === "restart");
    expect(isNoopGatewayReloadPlan(plan)).toBe(mode === "noop");
    if (mode === "noop") {
      expect(plan.noopPaths).toEqual(changedPaths);
    } else if (mode === "hot") {
      expect(plan.hotReasons).toEqual(changedPaths);
    }
  });

  it.each([
    ...[
      "mcp.apps.enabled",
      "gateway.auth.token",
      "gateway.bind",
      "gateway.controlUi.root",
      "browser.enabled",
      "gateway.auth.mode",
      "discovery.wideArea.domain",
      "security.unknownPolicy",
      "secrets.egressProxy.enabled",
    ].map((path) => ({ path, restart: true })),
    ...[
      "tools.codeMode.enabled",
      "gateway.controlUi.experimental.customPlugins",
      "gateway.controlUi.experimental.templates",
      "gateway.controlUi.experimental.chatBubbles",
    ].map((path) => ({
      path,
      restart: false,
    })),
    { path: "agents.defaults.model", restart: false },
  ])("classifies reload path: $path", ({ path, restart }) => {
    const plan = buildGatewayReloadPlan([path]);
    expect(plan.restartGateway).toBe(restart);
    expect(plan.restartReasons).toEqual(restart ? [path] : []);
    expect(plan.hotReasons).toEqual(restart ? [] : [path]);
    expect(resolveConfigReloadMetadata(path).kind).toBe(restart ? "restart" : "hot");
  });

  it("reloads plugins when OpenClaw ID is switched on or off without restarting", () => {
    const off: OpenClawConfig = {};
    const disabled: OpenClawConfig = { gateway: { openclawId: { enabled: false } } };
    const enabled: OpenClawConfig = {
      gateway: { openclawId: { enabled: true, relayUrl: "https://relay.test/" } },
    };
    for (const [before, after] of [
      [off, enabled],
      [disabled, enabled],
      [enabled, disabled],
    ] as const) {
      const paths = diffGatewayReloadPaths(before, after, listConfigReloadRefinementPrefixes());
      expect(
        buildGatewayReloadPlan(paths, { previousConfig: before, candidateConfig: after }),
      ).toMatchObject({ restartGateway: false, reloadPlugins: true });
    }
    expect(buildGatewayReloadPlan(["gateway.openclawId.relayUrl"])).toMatchObject({
      restartGateway: false,
      reloadPlugins: false,
    });
  });
});

describe("installed plugin selector restamps", () => {
  const planInstallChange = (next: Record<string, unknown>, previous: Record<string, unknown>) => {
    const prevConfig = { plugins: { installs: previous } };
    const nextConfig = { plugins: { installs: next } };
    return buildGatewayReloadPlan(
      diffConfigPaths(prevConfig, nextConfig),
      resolvePluginInstallReloadMetadata(prevConfig, nextConfig),
    );
  };

  it.each([
    { source: "npm", field: "resolvedSpec", value: "telemetry@1.0.0" },
    { source: "clawhub", field: "clawhubPackage", value: "telemetry" },
  ])(
    "keeps an unchanged resolved $source package when its selector changes",
    ({ source, field, value }) => {
      const prefix = source === "clawhub" ? "clawhub:" : "";
      const previous: Record<string, unknown> = {
        source,
        spec: `${prefix}telemetry@1.0.0`,
        [field]: value,
        installPath: "/plugins/telemetry",
        version: "1.0.0",
        integrity: "original-integrity",
      };
      const current = { ...previous, spec: `${prefix}telemetry` };
      const plan = planInstallChange({ telemetry: current }, { telemetry: previous });
      expect(isNoopGatewayReloadPlan(plan)).toBe(true);
      if (source === "clawhub") {
        expect(
          planInstallChange(
            { telemetry: { ...current, spec: "telemetry" } },
            { telemetry: previous },
          ).reloadPlugins,
        ).toBe(true);
        const unresolvedPackage = {
          ...previous,
          spec: undefined,
          clawhubPackage: "telemetry@1.0.0",
        };
        expect(
          planInstallChange(
            { telemetry: { ...unresolvedPackage, spec: previous.spec } },
            { telemetry: unresolvedPackage },
          ).reloadPlugins,
        ).toBe(true);
      }
      expect(
        planInstallChange(
          { telemetry: { ...current, spec: `${prefix}other-telemetry@1.0.0` } },
          { telemetry: previous },
        ).reloadPlugins,
      ).toBe(true);
      expect(
        planInstallChange(
          { telemetry: { ...current, integrity: "replacement-integrity" } },
          { telemetry: previous },
        ).reloadPlugins,
      ).toBe(true);
      const unresolved = { ...previous };
      delete unresolved[field];
      expect(
        planInstallChange(
          { telemetry: { ...unresolved, spec: current.spec } },
          { telemetry: unresolved },
        ).reloadPlugins,
      ).toBe(true);
    },
  );
});
