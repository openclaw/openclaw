import { expect, it, vi } from "vitest";
import { resolveCodexNativeExecutionPolicy } from "./native-execution-policy.js";
import type {
  startOrResumeAttemptThreadWithoutSkills,
  CodexAttemptThreadInput as LifecycleInput,
} from "./thread-lifecycle.test-fixtures.js";

type ManagedFeaturePinFixtures = {
  createPaths: () => { sessionFile: string; workspaceDir: string };
  createParams: (sessionFile: string, workspaceDir: string) => LifecycleInput["params"];
  startOrResumeThread: (
    input: Pick<LifecycleInput, "client"> & Partial<LifecycleInput>,
  ) => ReturnType<typeof startOrResumeAttemptThreadWithoutSkills>;
  preflightMethods: readonly string[];
};

const LEGACY_FILE = {
  type: "legacyManagedConfigTomlFromFile",
  file: "/etc/codex/managed_config.toml",
};
const USER_FILE = { type: "user", file: "/home/test/.codex/config.toml", profile: null };

// config/read shapes captured from Codex 0.164.0 with /etc/codex/managed_config.toml.
const legacy = (features: Record<string, unknown>, originKeys: string[], name = LEGACY_FILE) => ({
  config: { features },
  origins: Object.fromEntries(originKeys.map((key) => [key, { name, version: "sha256:x" }])),
  layers: [],
});
// An active managed layer as config/read lists it with includeLayers.
const managedLayer = (config: Record<string, unknown>) => ({
  name: LEGACY_FILE,
  version: "sha256:x",
  config,
  disabledReason: null,
});
const LEGACY_PINS = {
  // [features] multi_agent_v2 = true reports its origin on the enabled field.
  boolean: legacy({ multi_agent_v2: true }, ["features.multi_agent_v2.enabled"]),
  // [features.multi_agent_v2] enabled = true
  table: legacy({ multi_agent_v2: { enabled: true, tool_namespace: "x" } }, [
    "features.multi_agent_v2.enabled",
    "features.multi_agent_v2.tool_namespace",
  ]),
  // [features] collab = true
  alias: legacy({ collab: true }, ["features.collab"]),
};

/** Feature restrictions must fail closed when managed config pins the feature on. */
export function registerManagedFeaturePinTests(fixtures: ManagedFeaturePinFixtures): void {
  const run = (
    restriction: string,
    configRead: unknown,
    requirements: unknown,
  ) => {
    const { sessionFile, workspaceDir } = fixtures.createPaths();
    const params = fixtures.createParams(sessionFile, workspaceDir);
    if (restriction === "leaf") {
      params.sessionKey = "agent:main:subagent:leaf";
      params.config = { agents: { defaults: { subagents: { maxSpawnDepth: 1 } } } };
    } else {
      params.pluginHarnessToolPolicySafeDeniedTools = [restriction];
    }
    const nativeExecutionPolicy = resolveCodexNativeExecutionPolicy({
      config: params.config,
      sessionKey: params.sessionKey,
      sessionEntry: { sessionId: params.sessionId, updatedAt: 1, spawnDepth: 1 },
      sandboxAvailable: false,
    });
    const request = vi.fn(async (method: string) => {
      if (method === "config/read") {
        return configRead;
      }
      if (method === "configRequirements/read") {
        return { requirements };
      }
      if (method === "thread/start") {
        throw new Error("admitted");
      }
      throw new Error(`unexpected method: ${method}`);
    });
    return {
      request,
      result: fixtures.startOrResumeThread({
        client: { request } as never,
        params,
        userMcpServersEnabled: false,
        nativeExecutionPolicy,
      }),
    };
  };

  it.each([
    { restriction: "image_generate", feature: "image_generation" },
    { restriction: "leaf", feature: "multi_agent" },
    { restriction: "leaf", feature: "multi_agent_v2" },
    { restriction: "leaf", feature: "collab" },
    // Goal and plugin-management denies fail closed when managed policy pins Codex counterparts on.
    { restriction: "get_goal", feature: "goals" },
    { restriction: "create_goal", feature: "goals" },
    { restriction: "update_goal", feature: "goals" },
    { restriction: "plugins", feature: "tool_suggest" },
    { restriction: "plugins", feature: "recommended_plugins" },
  ])(
    "fails closed when requirements pin $feature on for a $restriction restriction",
    async ({ restriction, feature }) => {
      const { request, result } = run(
        restriction,
        { config: {}, layers: [] },
        {
          featureRequirements: { [feature]: true },
        },
      );
      await expect(result).rejects.toThrow(`cannot override required feature ${feature}`);
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

  it.each(Object.entries(LEGACY_PINS))(
    "fails closed when a legacy managed layer pins delegation on (%s) for a leaf",
    async (_shape, configRead) => {
      const { request, result } = run("leaf", configRead, {});
      await expect(result).rejects.toThrow(/cannot override managed feature multi_agent/);
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

  it("admits a leaf when only a session-overridable layer enables V2", async () => {
    const { request, result } = run(
      "leaf",
      legacy({ multi_agent_v2: { enabled: true } }, ["features.multi_agent_v2.enabled"], USER_FILE),
      {},
    );
    await expect(result).rejects.toThrow("admitted");
    expect(request.mock.calls.map(([method]) => method)).toContain("thread/start");
  });

  it.each([
    { denied: "create_goal", feature: "goals" },
    { denied: "plugins", feature: "tool_suggest" },
    { denied: "plugins", feature: "recommended_plugins" },
  ])(
    "fails closed when a legacy managed layer pins $feature on for a $denied deny",
    async ({ denied, feature }) => {
      const { request, result } = run(
        denied,
        legacy({ [feature]: true }, [`features.${feature}`]),
        {},
      );
      await expect(result).rejects.toThrow(`cannot override managed feature ${feature}`);
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

  it("fails closed when a managed layer enables tool_suggest that Codex reports without an origin", async () => {
    const { request, result } = run(
      "plugins",
      {
        config: { features: { tool_suggest: true } },
        origins: {},
        layers: [managedLayer({ features: { tool_suggest: true } })],
      },
      {},
    );
    await expect(result).rejects.toThrow("cannot override managed feature tool_suggest");
    expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
  });

  it("admits a session-tool deny when managed requirements and config enable delegation", async () => {
    const { request, result } = run("sessions_send", LEGACY_PINS.alias, {
      featureRequirements: { multi_agent: true, multi_agent_v2: true },
    });
    await expect(result).rejects.toThrow("admitted");
    expect(request.mock.calls.map(([method]) => method)).toContain("thread/start");
  });

  it.each([
    {
      // Codex 0.172.0 emits built-in feature defaults (such as tool_suggest: true) with no origin.
      name: "built-in default tool_suggest without an origin",
      denied: "plugins",
      configRead: { config: { features: { tool_suggest: true } }, origins: {}, layers: [] },
    },
    {
      name: "built-in default tool_suggest beside an unrelated managed layer",
      denied: "plugins",
      configRead: {
        config: { features: { tool_suggest: true }, file_opener: "none" },
        origins: { file_opener: { name: LEGACY_FILE, version: "sha256:x" } },
        layers: [managedLayer({ file_opener: "none" })],
      },
    },
  ])(
    "admits a $denied deny when only a $name enables the feature",
    async ({ denied, configRead }) => {
      const { request, result } = run(denied, configRead, {});
      await expect(result).rejects.toThrow("admitted");
      expect(request.mock.calls.map(([method]) => method)).toContain("thread/start");
    },
  );
}
