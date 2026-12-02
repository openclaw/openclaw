import { expect, it } from "vitest";
import { flattenSpecsWithNamespace } from "./dynamic-tools.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import type { CodexThreadStartParams } from "./protocol.js";
import {
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it.each([
  { name: "a listed model", listed: true },
  { name: "a model the catalog does not list (#203038)", listed: false },
])("chooses code mode and tool loading for $name", async ({ listed }) => {
  const params = createTestParams();
  params.modelId = "glm-5.3";
  params.disableTools = false;
  setCodexTestModelSupportsTools(params, true);
  params.runtimePlan = createCodexRuntimePlanFixture();
  setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("cron")]);
  const harness = createStartedThreadHarness(async (method) => {
    if (method === "account/read") {
      return { account: null, requiresOpenaiAuth: false };
    }
    if (method === "model/list") {
      return {
        data: [createModelFixture("gpt-5.5"), ...(listed ? [createModelFixture("glm-5.3")] : [])],
        nextCursor: null,
      };
    }
    return undefined;
  });

  const run = runCodexAppServerAttempt(params);
  await Promise.race([run, harness.waitForMethod("turn/start")]);
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;

  const startParams = harness.requests.find((request) => request.method === "thread/start")
    ?.params as CodexThreadStartParams | undefined;
  const codeMode = startParams?.config?.["features.code_mode"];
  const tools = flattenSpecsWithNamespace(startParams?.dynamicTools ?? []);
  expect(
    typeof codeMode === "object" && codeMode !== null && !Array.isArray(codeMode)
      ? codeMode.enabled
      : codeMode,
  ).toBe(listed);
  expect(startParams?.config?.["features.shell_tool"]).toBe(true);
  const cron = tools.find((tool) => tool.name === "cron");
  expect(cron).toBeDefined();
  expect(cron?.deferLoading === true).toBe(listed);
});
