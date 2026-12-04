import { expect, it } from "vitest";
import {
  createThreadRequestAppServerOptions as createAppServerOptions,
  createThreadRequestAttemptParams as createAttemptParams,
} from "./thread-lifecycle.test-fixtures.js";
import { buildDeveloperInstructions } from "./thread-prompt.js";
import { buildThreadStartParams } from "./thread-requests.js";

const DELEGATION_KEYS = ["agents.enabled", "features.multi_agent", "features.multi_agent_v2"];

async function startConfig(overrides: object = {}, config?: Record<string, boolean>) {
  const start = await buildThreadStartParams(
    Object.assign(createAttemptParams({ provider: "openai" }), overrides),
    { appServer: createAppServerOptions() as never, cwd: "/repo", config, dynamicTools: [] },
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

it.each([
  { delegationCapability: "report_only" as const },
  { delegationCapability: "host_only" as const },
  { requireWorkspaceOnly: true },
  { pluginHarnessToolPolicyRestricted: true },
  { pluginHarnessToolPolicySafeDeniedTools: ["sessions_spawn"] },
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
