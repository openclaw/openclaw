import { expect, it, vi } from "vitest";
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

/** Safe denies enforced by disabling a native feature must fail closed when managed config pins it on. */
export function registerManagedFeaturePinTests(fixtures: ManagedFeaturePinFixtures): void {
  const run = (denied: string, configRead: unknown, requirements: unknown) => {
    const { sessionFile, workspaceDir } = fixtures.createPaths();
    const params = fixtures.createParams(sessionFile, workspaceDir);
    params.pluginHarnessToolPolicySafeDeniedTools = [denied];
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
      }),
    };
  };

  it.each([
    { denied: "image_generate", feature: "image_generation" },
    // Session-tool denies are enforced by disabling native delegation.
    { denied: "sessions_send", feature: "multi_agent" },
    { denied: "sessions_send", feature: "multi_agent_v2" },
    { denied: "sessions_send", feature: "collab" },
    { denied: "agents_wait", feature: "multi_agent" },
    { denied: "sessions", feature: "multi_agent_v2" },
    { denied: "sessions_yield", feature: "collab" },
    // Goal and plugin-management denies fail closed when managed policy pins Codex counterparts on.
    { denied: "get_goal", feature: "goals" },
    { denied: "create_goal", feature: "goals" },
    { denied: "update_goal", feature: "goals" },
    { denied: "plugins", feature: "tool_suggest" },
    { denied: "plugins", feature: "recommended_plugins" },
  ])(
    "fails closed when requirements pin $feature on for a $denied deny",
    async ({ denied, feature }) => {
      const { request, result } = run(
        denied,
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
    "fails closed when a legacy managed layer pins delegation on (%s) for a session-tool deny",
    async (_shape, configRead) => {
      const { request, result } = run("sessions_send", configRead, {});
      await expect(result).rejects.toThrow(/cannot override managed feature multi_agent/);
      expect(request.mock.calls.map(([method]) => method)).toEqual([...fixtures.preflightMethods]);
    },
  );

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

  it.each([
    {
      name: "session-overridable V2 delegation layer",
      denied: "sessions_send",
      configRead: legacy(
        { multi_agent_v2: { enabled: true } },
        ["features.multi_agent_v2.enabled"],
        USER_FILE,
      ),
    },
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
