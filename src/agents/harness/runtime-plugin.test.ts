import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../../config/plugin-auto-enable.test-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createInstalledPluginIndexFixture } from "../../plugins/gateway-startup.test-helpers.js";
import * as installedManifests from "../../plugins/manifest-registry-installed.js";
import { restorePluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { prepareOwnedPluginLoadContext } from "../prepared-model-runtime.plugin-context.js";
import {
  createAgentRuntimeMetadataPluginIdScope as createMetadataScope,
  resolveAgentRuntimePluginLoadPlan as loadPlan,
  resolveAgentRuntimePluginSelections,
} from "./runtime-plugin-load-plan.js";
import {
  ensureSelectedAgentHarnessPlugin as ensurePlugin,
  resolveAgentHarnessRuntimeAvailability as resolveAvailability,
} from "./runtime-plugin.js";

function runtimePlan(overrides: Partial<Parameters<typeof loadPlan>[0]>) {
  return loadPlan({
    workspaceDir: "/tmp/workspace",
    metadataSnapshot: overrides.metadataSnapshot ?? createMemoryPlanMetadataSnapshot(),
    selections: [],
    ...overrides,
  });
}

const codexSelection = { provider: "openai", modelId: "gpt-5.5", runtime: "codex" };

function ensureHarness(overrides: Partial<Parameters<typeof ensurePlugin>[0]>) {
  return ensurePlugin({
    provider: "custom-provider",
    modelId: "custom-model",
    workspaceDir: "/tmp/workspace",
    pluginRegistry: undefined,
    ...overrides,
  });
}

function availability(overrides: Partial<Parameters<typeof resolveAvailability>[0]> = {}) {
  return resolveAvailability({
    workspaceDir: "/tmp/workspace",
    runtime: "codex",
    provider: "openai",
    payloadFailures: [],
    payloadCheckedPluginIds: [],
    selectedPluginRootDirs: new Map(),
    ...overrides,
  });
}

function resolveScope(
  overrides: Partial<Parameters<typeof createMetadataScope>[0]>,
  plugins: ReturnType<typeof installedProviderRecord>[],
) {
  const scope = createMetadataScope({
    workspaceDir: "/tmp/workspace",
    config: { plugins: { slots: { memory: "none" } } },
    selections: [],
    ...overrides,
  });
  const index = createInstalledPluginIndexFixture(makeRegistry([]));
  index.plugins = plugins;
  return scope.resolve({ index });
}

async function unavailable(overrides: Parameters<typeof ensureHarness>[0]) {
  const error = await ensureHarness({
    agentHarnessRuntimeOverride: "custom-harness",
    ...overrides,
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) {
    throw new Error("Expected unavailable harness");
  }
  return error.message;
}

function preparedRegistry(
  config: OpenClawConfig = {},
  manifestRegistry: ReturnType<typeof makeRegistry> = makeRegistry([]),
) {
  const registry = createEmptyPluginRegistry();
  prepareOwnedPluginLoadContext(
    {
      config,
      workspaceDir: "/tmp/workspace",
      loadRuntimePlugins: true,
      runtimePluginSelections: [],
    },
    {},
    registry,
    createPluginMetadataSnapshot({ config, manifestRegistry }),
  );
  return registry;
}

function harnessManifests(
  ids: string[],
  runtime = "custom-harness",
  origin: Parameters<typeof makeRegistry>[0][number]["origin"] = "config",
) {
  return makeRegistry(
    ids.map((id) => ({
      id,
      channels: [],
      origin,
      activation: { onAgentHarnesses: [runtime] },
    })),
  );
}

const mocks = vi.hoisted(() => ({
  resolveActivatableProviderOwnerPluginIds: vi.fn(),
  resolveBundledProviderCompatPluginIds: vi.fn(),
  resolveManifestActivationPluginIds: vi.fn(),
  resolveOwningPluginIdsForProvider: vi.fn(),
}));

function installedProviderRecord(
  pluginId: string,
  options: Omit<Parameters<typeof makeRegistry>[0][number], "id" | "channels"> = {},
) {
  return createInstalledPluginIndexFixture(
    makeRegistry([{ id: pluginId, channels: [], ...options }]),
  ).plugins[0]!;
}

function createMemoryPlanMetadataSnapshot() {
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: ["memory-core", "memory-lancedb"].map((id) => ({ id, kind: "memory" })),
  });
  for (const plugin of snapshot.index.plugins) {
    plugin.startup.memory = true;
  }
  return snapshot;
}

vi.mock("../../plugins/providers.js", () => ({
  resolveActivatableProviderOwnerPluginIds: mocks.resolveActivatableProviderOwnerPluginIds,
  resolveBundledProviderCompatPluginIds: mocks.resolveBundledProviderCompatPluginIds,
  resolveOwningPluginIdsForProvider: mocks.resolveOwningPluginIdsForProvider,
  resolveOwningPluginIdsForProviderRef: mocks.resolveOwningPluginIdsForProvider,
}));

vi.mock("../../plugins/activation-planner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/activation-planner.js")>()),
  resolveManifestActivationPluginIds: mocks.resolveManifestActivationPluginIds,
}));

describe("harness runtime plugins", () => {
  beforeEach(() => {
    mocks.resolveActivatableProviderOwnerPluginIds.mockReset().mockReturnValue([]);
    mocks.resolveBundledProviderCompatPluginIds.mockReset().mockReturnValue([]);
    mocks.resolveOwningPluginIdsForProvider.mockReset().mockReturnValue(undefined);
    mocks.resolveManifestActivationPluginIds.mockReset().mockReturnValue(["codex"]);
  });

  it.each([
    { name: "session pin", selection: { agentHarnessId: "codex" } },
    {
      name: "model policy",
      selection: {
        config: {
          agents: {
            defaults: { models: { "openai/gpt-5.5": { agentRuntime: { id: "codex" } } } },
          },
        },
      },
    },
  ])("keeps a missing explicit Codex $name fatal with remediation", async ({ selection }) => {
    const error = await unavailable({
      provider: "openai",
      modelId: "gpt-5.5",
      ...selection,
      agentHarnessRuntimeOverride: undefined,
      pluginRegistry: preparedRegistry(),
    });
    expect(error).toContain("(reason=owner-plugin-not-activatable, ownerPluginId=codex)");
    expect(error).toContain('Owner plugin "codex" is absent from this prepared plugin generation.');
    expect(error).toContain('Run "openclaw doctor --fix"');
  });

  it.each<[NonNullable<OpenClawConfig["plugins"]>, string]>([
    [{ deny: ["codex"] }, "blocked by denylist"],
    [{ entries: { codex: { enabled: false } } }, "disabled in config"],
  ])("reports %j as %s without a prepared registry context", async (plugins, expectedReason) => {
    const error = await unavailable({
      provider: "openai",
      modelId: "gpt-5.5",
      config: { plugins },
      agentHarnessRuntimeOverride: "codex",
    });
    expect(error).toContain(expectedReason);
    expect(error).not.toContain("absent from this prepared plugin generation");
  });

  it("reports a missing activatable owner as degraded beyond the displayed owner limit", async () => {
    const config = {
      plugins: { allow: ["ready-owner"], entries: { "ready-owner": { enabled: true } } },
    } satisfies OpenClawConfig;
    const pluginRegistry = preparedRegistry(
      config,
      harnessManifests(
        ["blocked-owner-0", "blocked-owner-1", "blocked-owner-2", "ready-owner"],
        "custom-harness",
        "bundled",
      ),
    );
    const error = await unavailable({ config, pluginRegistry });
    expect(error).toContain("reason=owner-plugin-degraded");
    expect(error).toContain('Owner plugin "blocked-owner-0" is not activatable');
    expect(error).toContain("ownerPluginIds=");
  });

  it.each([
    { status: "error", failurePhase: "register", error: "registration exploded" },
    { status: "loaded" },
  ] as const)("reports the prepared owner's $status before activation policy", async (record) => {
    const pluginRegistry = preparedRegistry(
      { plugins: { allow: ["telegram"] } },
      harnessManifests(["custom-owner"]),
    );
    pluginRegistry.plugins.push(createPluginRecord({ id: "custom-owner", ...record }));
    const error = await unavailable({ pluginRegistry });
    expect(error).toContain("(reason=owner-plugin-degraded, ownerPluginId=custom-owner)");
    expect(error).toContain(
      record.status === "error"
        ? 'Owner plugin "custom-owner" failed during register.'
        : 'Owner plugin "custom-owner" loaded but did not register agent harness "custom-harness".',
    );
    expect(error).not.toContain("not in allowlist");
    expect(error).toContain('Run "openclaw plugins inspect custom-owner --runtime --json"');
    expect(error).not.toContain("registration exploded");
  });

  it("reports an activated config owner missing from the prepared registry as degraded", async () => {
    const manifestRegistry = harnessManifests(["custom-owner"]);
    const error = await unavailable({
      pluginRegistry: preparedRegistry({}, manifestRegistry),
    });
    expect(error).toContain("(reason=owner-plugin-degraded, ownerPluginId=custom-owner)");
    expect(error).toContain("The owner plugin did not register.");
  });

  it.each([undefined, "", " \t "])(
    "explains a registered CLI backend missing modelProvider (%j)",
    async (modelProvider) => {
      const pluginRegistry = preparedRegistry();
      pluginRegistry.cliBackends.push({
        pluginId: "cli-owner",
        source: "/plugins/cli-owner/index.ts",
        backend: { id: "Custom-CLI", modelProvider, config: { command: "echo" } },
      });
      const error = await unavailable({
        agentHarnessRuntimeOverride: " CUSTOM-CLI ",
        pluginRegistry,
      });
      expect(error).toContain("reason=cli-backend-missing-model-provider, ownerPluginId=cli-owner");
      expect(error).toContain('Agent harness runtime "custom-cli" is unavailable.');
      expect(error).toContain(
        'OpenClaw found the "cli-owner" plugin, but the plugin doesn\'t say which model provider it runs. Ask the plugin author to set modelProvider.',
      );
      expect(error).not.toContain("reinstall");
      expect(error).not.toContain("restart the Gateway");

      const absentError = await unavailable({
        agentHarnessRuntimeOverride: "unknown-harness",
        pluginRegistry,
      });
      expect(absentError).toContain("reason=owner-plugin-not-activatable");
      expect(absentError).toContain("Enable or reinstall the plugin that provides this runtime");
    },
  );

  it("gives an unknown harness without owner metadata a stable reason", async () => {
    const error = await unavailable({
      agentHarnessRuntimeOverride: "unknown-harness",
    });
    expect(error).toContain("(reason=owner-plugin-not-activatable)");
    expect(error).toContain("Enable or reinstall the plugin that provides this runtime");
  });

  it("keeps the built-in OpenClaw harness independent from plugin registration", async () => {
    await expect(
      ensureHarness({
        provider: "openai",
        modelId: "gpt-5.5",
        agentHarnessRuntimeOverride: "openclaw",
        pluginRegistry: preparedRegistry({ plugins: { enabled: false } }),
      }),
    ).resolves.toBeUndefined();
  });

  it("reads engine declarations only when a context engine slot is selected", () => {
    const readEngineIds = vi.fn(() => ["primary-engine", "selected-engine"]);
    const plugins = [
      installedProviderRecord("fixture-provider"),
      {
        ...installedProviderRecord("engine-owner"),
        get contextEngineIds() {
          return readEngineIds();
        },
      },
    ];
    const selections = [{ provider: "fixture-provider", modelId: "model", runtime: "openclaw" }];
    expect(resolveScope({ selections }, plugins)).toEqual(["fixture-provider"]);
    expect(readEngineIds).not.toHaveBeenCalled();

    const config = {
      plugins: {
        allow: ["engine-owner", "fixture-provider"],
        slots: { memory: "none", contextEngine: "selected-engine" },
      },
    };
    expect(resolveScope({ config, selections }, plugins)).toEqual([
      "engine-owner",
      "fixture-provider",
    ]);
  });

  it("includes the configured picker harness in metadata and activation preparation", () => {
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: "openai/gpt-5.6-sol",
          models: {
            "openai/gpt-5.6-sol": { agentRuntime: { id: "openclaw" }, pickerRuntimes: ["codex"] },
          },
        },
      },
      plugins: { slots: { memory: "none" } },
    };
    const selections = [{ provider: "openai", modelId: "gpt-5.6-sol", runtime: "openclaw" }];
    expect(
      resolveScope({ config, selections }, [
        installedProviderRecord("openai", { providers: ["openai"] }),
        installedProviderRecord("codex", { activation: { onAgentHarnesses: ["codex"] } }),
      ]),
    ).toEqual(["codex", "openai"]);
    const plan = runtimePlan({
      config,
      selections: resolveAgentRuntimePluginSelections(config, selections),
    });
    expect(plan.pluginIds).toContain("codex");
    expect(plan.config?.plugins?.entries?.codex).toEqual({ enabled: true });
  });

  it.each([
    {
      name: "scopes cold metadata to selected runtime candidates",
      input: {
        selections: [
          { provider: "selected-provider", modelId: "selected-model", runtime: "openclaw" },
        ],
      },
      plugins: [
        installedProviderRecord("selected-plugin", { providers: ["selected-provider"] }),
        installedProviderRecord("unrelated-plugin", { providers: ["unrelated-provider"] }),
      ],
      expected: ["selected-plugin"],
    },
    {
      name: "retains shorthand model owners while resolving the fallback provider",
      input: {
        selections: [{ provider: "fallback-provider", modelId: "magic-model" }],
        shorthandModelIds: ["magic-model"],
      },
      plugins: [
        installedProviderRecord("fallback-provider", { providers: ["fallback-provider"] }),
        installedProviderRecord("magic-model-owner", {
          modelSupport: { modelPrefixes: ["magic-"] },
        }),
      ],
      expected: ["fallback-provider", "magic-model-owner"],
    },
    {
      name: "keeps metadata unscoped for ambiguous indirect provider ownership",
      input: { selections: [{ provider: "provider-alias", modelId: "selected-model" }] },
      plugins: [
        installedProviderRecord("first-owner", { providers: ["provider-alias"] }),
        installedProviderRecord("second-owner", { providers: ["provider-alias"] }),
      ],
      expected: undefined,
    },
  ])("$name", ({ input, plugins, expected }) => {
    expect(resolveScope(input, plugins)).toEqual(expected);
  });

  it("includes the selected provider owner when policy selects an omitted harness", () => {
    mocks.resolveOwningPluginIdsForProvider.mockReturnValueOnce(["openai"]);
    mocks.resolveActivatableProviderOwnerPluginIds.mockReturnValueOnce(["openai"]);
    mocks.resolveManifestActivationPluginIds.mockReturnValueOnce([]);
    const plan = runtimePlan({
      config: { plugins: { allow: ["openai"] } },
      selections: [{ provider: "openai", modelId: "gpt-5" }],
    });
    expect(plan.pluginIds).toEqual(["openai"]);
    expect(plan.config?.plugins?.entries?.openai).toEqual({ enabled: true });
  });

  it.each([
    [[], ["catalog-provider"], []],
    [["catalog-provider"], ["catalog-provider"], ["catalog-provider"]],
    [["catalog-provider"], ["other-provider"], []],
  ])("keeps catalog scope %j within allowlist %j", (basePluginIds, allowed, expected) => {
    const config: OpenClawConfig = {
      plugins: {
        allow: [...allowed, "memory-lancedb", "custom-context-engine", "codex"],
        slots: { memory: "memory-lancedb", contextEngine: "custom-context-engine" },
      },
    };
    const plan = runtimePlan({
      metadataSnapshot: createPluginMetadataSnapshot({
        manifestRegistry: harnessManifests(["codex"], "codex", "bundled"),
      }),
      config,
      basePluginIds,
      selections: [codexSelection],
      purpose: "model-catalog",
    });
    expect(plan.pluginIds).toEqual(expected);
    expect(plan.config?.plugins?.entries).toBeUndefined();
    expect(plan.config?.plugins?.slots).toEqual(config.plugins?.slots);
  });

  it.each([
    ["vendor-plugin", "vendor-plugin", "Canonical-Engine"],
    ["MiXeD-demo", "mixed-demo", "canonical-engine"],
  ])("loads exact context-engine owner %s allowed as %s", (pluginId, allowed, engine) => {
    const plan = runtimePlan({
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: pluginId, contextEngineIds: [engine] }],
      }),
      config: { plugins: { allow: [allowed], slots: { contextEngine: engine } } },
      basePluginIds: [],
    });
    expect(plan.pluginIds).toEqual([pluginId]);
    expect(plan.config?.plugins?.entries?.[pluginId]).toEqual({ enabled: true });
  });

  it.each<[OpenClawConfig["plugins"], string[]]>([
    [undefined, []],
    [{ slots: { memory: "memory-core" } }, ["memory-core"]],
    [{ entries: { "memory-core": { enabled: true } } }, ["memory-core"]],
    [{ slots: { memory: "none" } }, []],
    [{ entries: { "memory-core": { enabled: false } } }, []],
  ])("preserves config-owned memory selection for %j", (plugins, expectedPluginIds) => {
    const config = plugins ? { plugins } : {};
    const plan = runtimePlan({ config });
    expect(plan.pluginIds ?? []).toEqual(expectedPluginIds);
    expect(plan.config).toMatchObject(config);
    for (const pluginId of expectedPluginIds) {
      expect(plan.config?.plugins?.entries?.[pluginId]).toEqual({ enabled: true });
    }
  });

  it("reuses prepared memory aliases while applying current activation policy", () => {
    const config: OpenClawConfig = { plugins: { slots: { memory: "fixture-memory" } } };
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "fixture-memory", origin: "config", providers: ["memory-alias"] }],
    });
    snapshot.index.plugins[0]!.startup.memory = true;
    const metadataSnapshot = restorePluginMetadataSnapshot(snapshot);
    const rebuildManifests = vi
      .spyOn(installedManifests, "loadPluginManifestRegistryForInstalledIndex")
      .mockReturnValue(metadataSnapshot.manifestRegistry);
    try {
      for (const enabled of [true, false, true]) {
        config.plugins!.entries = { "memory-alias": { enabled } };
        const plan = runtimePlan({
          config,
          metadataSnapshot,
          workspaceDir: "/tmp/agent-workspace",
        });
        expect(plan.pluginIds ?? []).toEqual(enabled ? ["fixture-memory"] : []);
      }
      expect(rebuildManifests).not.toHaveBeenCalled();
    } finally {
      rebuildManifests.mockRestore();
    }
  });

  it("keeps standalone activation unrestricted when no complete startup base exists", () => {
    const plan = runtimePlan({
      config: { plugins: { entries: { "custom-context-engine": { enabled: true } } } },
      selections: [codexSelection],
    });

    expect(plan.config?.plugins?.allow).toBeUndefined();
    expect(plan.config?.plugins?.entries).toMatchObject({
      "custom-context-engine": { enabled: true },
      codex: { enabled: true },
    });
  });

  it("checks restrictive allowlists against the selected harness owner plugin id", () => {
    mocks.resolveManifestActivationPluginIds.mockReturnValueOnce(["custom-harness-plugin"]);
    const plan = runtimePlan({
      config: { plugins: { allow: ["custom-harness-plugin"] } },
      selections: [
        { provider: "custom-provider", modelId: "custom-model", runtime: "custom-harness" },
      ],
    });

    expect(plan.pluginIds).toEqual(["custom-harness-plugin"]);
    expect(plan.config?.plugins?.entries?.["custom-harness-plugin"]).toEqual({ enabled: true });
  });

  it.each<[NonNullable<OpenClawConfig["plugins"]>, string[], string[]]>([
    [
      { slots: { memory: "memory-core" } },
      ["codex", "memory-core", "telegram"],
      ["telegram", "memory-core", "codex"],
    ],
    [{ allow: ["codex"] }, ["codex"], ["codex"]],
  ])("preserves startup scope under activation policy %j", (plugins, pluginIds, allow) => {
    const plan = runtimePlan({
      config: { plugins },
      basePluginIds: ["telegram"],
      selections: [codexSelection],
    });
    expect(plan).toMatchObject({ pluginIds, config: { plugins: { allow } } });
  });

  it("retains safe provider-owner dependencies for an explicitly allowed Codex harness", () => {
    mocks.resolveOwningPluginIdsForProvider.mockReturnValueOnce(["openai"]);
    mocks.resolveActivatableProviderOwnerPluginIds.mockReturnValueOnce(["openai"]);
    const plan = runtimePlan({
      config: { plugins: { allow: ["codex"] } },
      selections: [codexSelection],
    });
    expect(plan.pluginIds).toEqual(["codex", "openai"]);
    expect(plan.config?.plugins?.allow).toEqual(["codex", "openai"]);
    expect(plan.config?.plugins?.entries).toMatchObject({
      codex: { enabled: true },
      openai: { enabled: true },
    });
  });

  it("reports a harness unavailable when no enabled owner plugin can activate", () => {
    mocks.resolveManifestActivationPluginIds.mockReturnValueOnce([]);
    expect(availability()).toEqual({
      status: "unavailable",
      ownerPluginIds: [],
      reason: "owner-plugin-not-activatable",
      detail: 'No enabled plugin owns agent harness "codex".',
    });
  });

  it.each([
    ["codex", { status: "unavailable", reason: "owner-plugin-degraded" }],
    ["stale-codex", { status: "available", ownerPluginIds: ["codex"] }],
  ] as const)(
    "checks quarantine against selected root, not %s artifacts",
    (directory, expected) => {
      const result = availability({
        payloadCheckedPluginIds: ["codex"],
        selectedPluginRootDirs: new Map([["codex", "/tmp/plugins/codex"]]),
        payloadFailures: [
          {
            pluginId: "codex",
            installPath: `/tmp/plugins/${directory}`,
            reason: "missing-package-dir",
          },
        ],
      });
      if (directory === "stale-codex") {
        expect(result).toEqual(expected);
      } else {
        expect(result).toMatchObject(expected);
      }
    },
  );

  it("reports an owner whose payload was not checked", () => {
    expect(
      availability({
        selectedPluginRootDirs: new Map([["codex", "/tmp/plugins/codex"]]),
      }),
    ).toMatchObject({ status: "unavailable", reason: "owner-plugin-unverified" });
  });
});
