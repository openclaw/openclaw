import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as providerRoutes from "../plugins/provider-model-routes.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { testing as cliBackendsTesting } from "./cli-backends.test-support.js";
import { getRegisteredAgentHarness, registerAgentHarness } from "./harness/registry.js";
import {
  resolveManualCompactionCliTarget,
  resolvePersistedSessionRuntimeId,
  resolveSessionRuntimeOverrideForProvider,
} from "./session-runtime-compat.js";

const lockedCodex = {
  agentHarnessId: "codex",
  agentRuntimeOverride: "openclaw",
  modelSelectionLocked: true,
};
const cliBackend = (id = "claude-cli", command = "claude") => ({
  id,
  modelProvider: "anthropic",
  config: { command },
  bundleMcp: false,
});
const nativeBinding = { "claude-cli": { sessionId: "native-claude-session" } };
const nativeTarget = {
  agentHarnessId: "claude-cli",
  cliSessionBinding: nativeBinding["claude-cli"],
  cliSessionId: "native-claude-session",
};

it.each([
  ["locked harness outranks override", lockedCodex, "codex"],
  ["plugin owns override", { ...lockedCodex, pluginOwnerId: "model-owner" }, "openclaw"],
  [
    "default falls back to harness",
    { agentHarnessId: "codex-app-server", agentRuntimeOverride: "default" },
    "codex",
  ],
] as const)("persisted runtime: %s", (_name, entry, expected) => {
  expect(resolvePersistedSessionRuntimeId(entry)).toBe(expected);
});

it.each([
  [undefined, { agentRuntimeOverride: "openclaw" }, "openclaw"],
  ["anthropic", { ...lockedCodex, agentRuntimeOverride: "claude-cli" }, "codex"],
  ...[undefined, "codex", "claude-cli"].map(
    (agentHarnessId) =>
      [
        "openai",
        { ...lockedCodex, agentHarnessId, pluginOwnerId: "model-owner" },
        "openclaw",
      ] as const,
  ),
] as const)("preserves runtime ownership for %s / %j", (provider, entry, expected) => {
  expect(resolveSessionRuntimeOverrideForProvider({ provider, entry })).toBe(expected);
});

it.each([
  [undefined, undefined],
  ["   ", undefined],
  ["anthropic", undefined],
  ["acp-antigravity", "acp-antigravity"],
] as const)("routes an ACP picker override for %s", (provider, expected) => {
  expect(
    resolveSessionRuntimeOverrideForProvider({
      provider,
      entry: { agentRuntimeOverride: "acp-antigravity" },
      cfg: { plugins: { entries: { acpx: { enabled: true } } } },
    }),
  ).toBe(expected);
});

it.each([
  [["acp-opencode"], "acp-opencode"],
  [["openclaw"], undefined],
  [undefined, undefined],
] as const)(
  "honors cross-provider compatible IDs %j for an unloaded ACP runtime",
  (compatibleIds, expected) => {
    const runtime = "acp-opencode";
    expect(getRegisteredAgentHarness(runtime)).toBeUndefined();
    const routes = vi.spyOn(providerRoutes, "resolveProviderModelRoutes");
    onTestFinished(() => routes.mockRestore());
    routes.mockReturnValue({
      kind: "routes",
      routes: [
        {
          api: "openai-responses",
          baseUrl: "https://other.example.test/v1",
          authRequirement: "api-key",
          requestTransportOverrides: "none",
          // @ts-expect-error A provider can return a runtime policy without its compatibility list.
          runtimePolicy: compatibleIds ? { compatibleIds } : {},
        },
      ],
    });
    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider: "other",
        entry: { agentRuntimeOverride: runtime },
        cfg: { plugins: { entries: { acpx: { enabled: true } } } },
      }),
    ).toBe(expected);
  },
);

it.each([
  [["openclaw", "fixture-native"], "fixture-native"],
  [["openclaw"], undefined],
] as const)(
  "keeps a provider-approved override %j while its harness refuses or is unloaded",
  (compatibleIds, expected) => {
    const snapshot = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(snapshot));
    setActivePluginRegistry(createEmptyPluginRegistry());
    const routes = vi.spyOn(providerRoutes, "resolveProviderModelRoutes");
    onTestFinished(() => routes.mockRestore());
    routes.mockReturnValue({
      kind: "routes",
      routes: [
        {
          api: "openai-completions",
          baseUrl: "https://shared.example.test/v1",
          authRequirement: "api-key",
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds },
        },
      ],
    });
    registerAgentHarness({
      id: "fixture-native",
      label: "Fixture native",
      supports: () => ({ supported: false, reason: "disabled in Models settings" }),
      runAttempt: async () => {
        throw new Error("not dispatched");
      },
    });
    const resolve = () =>
      resolveSessionRuntimeOverrideForProvider({
        provider: "shared",
        entry: { agentRuntimeOverride: "fixture-native" },
      });
    expect(resolve()).toBe(expected);
    setActivePluginRegistry(createEmptyPluginRegistry());
    expect(getRegisteredAgentHarness("fixture-native")).toBeUndefined();
    expect(resolve()).toBe(expected);
  },
);

describe("resolveManualCompactionCliTarget", () => {
  const compact = (
    entry: Parameters<typeof resolveManualCompactionCliTarget>[0]["entry"],
    provider = "anthropic",
    cfg?: Parameters<typeof resolveManualCompactionCliTarget>[0]["cfg"],
  ) => resolveManualCompactionCliTarget({ provider, entry, cfg });
  beforeEach(() => {
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [cliBackend()] as never,
    });
  });

  afterEach(cliBackendsTesting.resetDepsForTest);

  it.each([false, true])("uses setup metadata (explicit runtime: %s)", (explicit) => {
    const cfg = explicit ? { plugins: { entries: { anthropic: { enabled: true } } } } : {};
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [],
      resolvePluginSetupCliBackend: ({ backend, config }) =>
        backend === "claude-cli" && config === cfg
          ? ({ pluginId: "anthropic", backend: cliBackend() } as never)
          : undefined,
    });
    const entry = {
      cliSessionBindings: nativeBinding,
      ...(explicit ? { agentRuntimeOverride: "claude-cli" } : {}),
    };
    expect(compact(entry, explicit ? "anthropic" : "claude-cli", cfg)).toEqual(nativeTarget);
  });

  it("uses registered provider support for manual compaction regardless of plugin owner", () => {
    const snapshot = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(snapshot));
    setActivePluginRegistry(createEmptyPluginRegistry());
    const runtime = "fixture-harness";
    registerAgentHarness(
      {
        id: runtime,
        label: runtime,
        supports: ({ provider }) =>
          provider === "fixture-provider"
            ? { supported: true }
            : { supported: false, reason: "other provider" },
        runAttempt: async () => {
          throw new Error("not dispatched");
        },
      },
      { ownerPluginId: "fixture-plugin" },
    );
    const entry = { agentHarnessId: runtime };
    expect(compact(entry, "anthropic").agentHarnessId).toBeUndefined();
    expect(compact(entry, "fixture-provider").agentHarnessId).toBe(runtime);
  });

  it("does not choose between multiple compatible native bindings", () => {
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () =>
        [cliBackend(), cliBackend("other-claude-cli", "other-claude")] as never,
    });
    expect(
      compact({
        cliSessionBindings: {
          "claude-cli": { sessionId: "claude-session" },
          "other-claude-cli": { sessionId: "other-session" },
        },
      }),
    ).toEqual({});
  });

  it.each([
    [{}, "anthropic"],
    [
      {
        agentHarnessId: "claude-cli",
        modelSelectionLocked: false,
        cliSessionBindings: nativeBinding,
      },
      "openai",
    ],
  ] as const)("does not infer an incompatible or unbound CLI runtime: %j", (entry, provider) => {
    expect(compact(entry, provider)).toEqual({});
  });
});
