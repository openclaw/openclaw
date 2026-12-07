import { expect, it } from "vitest";
import { resolveCodexNativeExecutionPolicy } from "./native-execution-policy.js";
import type { CodexThreadConfigurationOptions } from "./thread-configuration-options.js";
import {
  createThreadRequestAppServerOptions as createAppServerOptions,
  createThreadRequestAttemptParams as createAttemptParams,
} from "./thread-lifecycle.test-fixtures.js";
import { buildDeveloperInstructions } from "./thread-prompt.js";
import { buildThreadStartParams } from "./thread-requests.js";

const DELEGATION_KEYS = ["agents.enabled", "features.multi_agent", "features.multi_agent_v2"];

async function startConfig(
  overrides: object = {},
  config?: Record<string, boolean>,
  nativeExecutionPolicy?: CodexThreadConfigurationOptions["nativeExecutionPolicy"],
) {
  const start = await buildThreadStartParams(
    Object.assign(createAttemptParams({ provider: "openai" }), overrides),
    {
      appServer: createAppServerOptions() as never,
      cwd: "/repo",
      config,
      nativeExecutionPolicy,
      dynamicTools: [],
    },
  );
  return start.config ?? {};
}

it("leaves Codex native delegation to Codex and user config on default threads", async () => {
  const config = await startConfig();
  for (const key of DELEGATION_KEYS) {
    expect(config).not.toHaveProperty([key]);
  }
  expect(await startConfig({}, { "features.multi_agent": false })).toMatchObject({
    "features.multi_agent": false,
  });
});

it.each(["sessions_spawn", "subagents", "sessions_send", "conversations_turn"])(
  "keeps native delegation when only the OpenClaw %s tool is denied",
  async (tool) => {
    const config = await startConfig({ pluginHarnessToolPolicySafeDeniedTools: [tool] });
    for (const key of DELEGATION_KEYS) {
      expect(config).not.toHaveProperty([key]);
    }
  },
);

it.each([
  { depth: 1, maxSpawnDepth: 1, disabled: true },
  { depth: 2, maxSpawnDepth: 1, disabled: true },
  { depth: 1, maxSpawnDepth: 2, disabled: false },
  { depth: 1, maxSpawnDepth: undefined, disabled: false },
  { depth: 5, maxSpawnDepth: undefined, disabled: true },
  { depth: 1, maxSpawnDepth: 1, visible: true, disabled: false },
])(
  "applies current depth policy to native delegation (%j)",
  async ({ depth, maxSpawnDepth, visible, disabled }) => {
    const nativeExecutionPolicy = resolveCodexNativeExecutionPolicy({
      sessionKey: `agent:main:${visible ? "dashboard" : "subagent"}:child`,
      sessionEntry: {
        sessionId: "child",
        updatedAt: 1,
        createdVia: "spawn",
        spawnedBy: "agent:main:main",
        spawnDepth: depth,
        // Persisted role/scope must not override the current configured depth cap.
        subagentRole: "leaf",
        subagentControlScope: "none",
      },
      config: { agents: { defaults: { subagents: { maxSpawnDepth } } } },
      sandboxAvailable: false,
    });
    const config = await startConfig(
      { pluginHarnessToolPolicySafeDeniedTools: ["sessions_send", "conversations_turn"] },
      { "features.multi_agent": true },
      nativeExecutionPolicy,
    );
    for (const key of DELEGATION_KEYS) {
      if (disabled) {
        expect(config[key]).toBe(false);
      } else {
        expect(config[key]).not.toBe(false);
      }
    }
  },
);

it.each([
  { delegationCapability: "report_only" as const },
  { delegationCapability: "host_only" as const },
  { requireWorkspaceOnly: true },
  { pluginHarnessToolPolicyRestricted: true },
])("turns native delegation off for a restricted run (%j)", async (overrides) => {
  const config = await startConfig(overrides);
  for (const key of DELEGATION_KEYS) {
    expect(config[key]).toBe(false);
  }
});

it("never advertises unavailable delegation tools", () => {
  for (const params of [
    Object.assign(createAttemptParams({ provider: "openai" }), {
      delegationCapability: "report_only" as const,
    }),
    Object.assign(createAttemptParams({ provider: "openai" }), { toolsAllow: ["openclaw"] }),
    Object.assign(createAttemptParams({ provider: "openai" }), { disableTools: true }),
  ]) {
    expect(buildDeveloperInstructions(params)).not.toContain("`sessions_spawn`");
  }
});
