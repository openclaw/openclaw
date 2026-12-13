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
  const run = (restriction: string, configRead: unknown, requirements: unknown) => {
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
    // Question and web-search denies fail closed when managed policy pins Codex counterparts on.
    { restriction: "ask_user", feature: "default_mode_request_user_input" },
    { restriction: "web_search", feature: "standalone_web_search" },
    { restriction: "web_search", feature: "web_search_cached" },
    { restriction: "web_search", feature: "web_search_request" },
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
      // A leaf has no tools.deny entry to remove; its denial comes from the depth cap.
      const recovery =
        restriction === "leaf"
          ? "raise agents.defaults.subagents.maxSpawnDepth so this subagent is below the nesting limit"
          : "remove the conflicting tool from this agent's tools.deny";
      await expect(result).rejects.toThrow(
        `Codex tool policy cannot override required feature ${feature}: managed requirements pin features.${feature} on. Ask your administrator to allow disabling features.${feature}, or ${recovery}; no turn was started.`,
      );
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

  it("fails closed when requirements exclude disabled web_search mode for a web_search deny", async () => {
    const { request, result } = run(
      "web_search",
      { config: {}, layers: [] },
      { allowedWebSearchModes: ["cached", "live"] },
    );
    await expect(result).rejects.toThrow(
      'Codex tool policy cannot override required web_search modes: managed requirements set allowedWebSearchModes without "disabled". Ask your administrator to allow "disabled", or remove web_search from this agent\'s tools.deny; no turn was started.',
    );
    expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
  });

  it.each(Object.entries(LEGACY_PINS))(
    "fails closed when a legacy managed layer pins delegation on (%s) for a leaf",
    async (_shape, configRead) => {
      const { request, result } = run("leaf", configRead, {});
      await expect(result).rejects.toThrow(
        /cannot override managed feature multi_agent.*Ask your administrator to allow disabling features\.[^,]*, or raise agents\.defaults\.subagents\.maxSpawnDepth so this subagent is below the nesting limit; no turn was started\./,
      );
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
    { denied: "ask_user", feature: "default_mode_request_user_input" },
    { denied: "web_search", feature: "standalone_web_search" },
  ])(
    "fails closed when a legacy managed layer pins $feature on for a $denied deny",
    async ({ denied, feature }) => {
      const { request, result } = run(
        denied,
        legacy({ [feature]: true }, [`features.${feature}`]),
        {},
      );
      await expect(result).rejects.toThrow(
        `Codex tool policy cannot override managed feature ${feature}: managed configuration pins features.${feature} on. Ask your administrator to allow disabling features.${feature}, or remove the conflicting tool from this agent's tools.deny; no turn was started.`,
      );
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
    await expect(result).rejects.toThrow(
      "Codex tool policy cannot override managed feature tool_suggest: managed configuration pins features.tool_suggest on. Ask your administrator to allow disabling features.tool_suggest, or remove the conflicting tool from this agent's tools.deny; no turn was started.",
    );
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
      name: "tools.experimental_request_user_input.enabled in raw legacy layer",
      denied: "ask_user",
      // Matches Codex 0.172.0 config/read where config.tools omits experimental_request_user_input.
      configRead: {
        config: { tools: { web_search: null } },
        origins: {
          "tools.experimental_request_user_input.enabled": {
            name: LEGACY_FILE,
            version: "sha256:x",
          },
        },
        layers: [
          {
            name: LEGACY_FILE,
            version: "sha256:x",
            config: { tools: { experimental_request_user_input: { enabled: true } } },
          },
        ],
      },
      message:
        "Codex tool policy cannot override managed setting tools.experimental_request_user_input.enabled: managed configuration pins tools.experimental_request_user_input.enabled on. Ask your administrator to allow disabling tools.experimental_request_user_input.enabled, or remove ask_user from this agent's tools.deny; no turn was started.",
    },
    {
      name: "web_search mode in legacy layer",
      denied: "web_search",
      configRead: {
        config: { web_search: "indexed" },
        origins: { web_search: { name: LEGACY_FILE, version: "sha256:x" } },
        layers: [],
      },
      message:
        'Codex tool policy cannot override managed setting web_search: managed configuration pins web_search to a non-disabled mode. Ask your administrator to allow "disabled", or remove web_search from this agent\'s tools.deny; no turn was started.',
    },
    {
      name: "web_search mode without an origin",
      denied: "web_search",
      configRead: {
        config: { web_search: "live" },
        origins: {},
        layers: [managedLayer({ web_search: "live" })],
      },
      message:
        'Codex tool policy cannot override managed setting web_search: managed configuration pins web_search to a non-disabled mode. Ask your administrator to allow "disabled", or remove web_search from this agent\'s tools.deny; no turn was started.',
    },
  ])(
    "fails closed when a legacy managed layer pins $name for a $denied deny",
    async ({ denied, configRead, message }) => {
      const { request, result } = run(denied, configRead, {});
      await expect(result).rejects.toThrow(message);
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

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
    {
      name: "legacy layer already setting web_search=disabled",
      denied: "web_search",
      configRead: {
        config: { web_search: "disabled" },
        origins: { web_search: { name: LEGACY_FILE, version: "sha256:x" } },
        layers: [],
      },
    },
    {
      name: "default web_search beside an unrelated managed layer",
      denied: "web_search",
      configRead: {
        config: { web_search: "cached", file_opener: "none" },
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
