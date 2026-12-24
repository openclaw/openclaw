import { expect, it, onTestFinished } from "vitest";
import {
  CODEX_NATIVE_TOOL_REQUIREMENTS,
  CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
  loadCodexDynamicToolBuildTestFixture,
  prepareCodexNativeExecutionPolicy,
  resolveCodexAppServerRuntimeOptions,
  resolveOpenClawExecPolicyForCodexAppServer,
  shouldEnableCodexAppServerNativeToolSurface,
} from "../extensions/codex/test-api.js";
import { creationAccess } from "../src/agents/agent-creation-access.js";
import { preparePluginHarnessToolPolicies } from "../src/agents/harness/execution-environment.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

it("admits a Restricted Codex turn without a permission mode and keeps native tools off", async () => {
  const { createParams } = await loadCodexDynamicToolBuildTestFixture();
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "scout";
    const config = { agents: { entries: { scout: creationAccess({}, "restricted")! } } };
    const params = createParams(state.statePath("session.jsonl"), state.workspaceDir, {
      agentId,
      config,
      sessionKey: "agent:scout:main",
    });
    const execPolicy = resolveOpenClawExecPolicyForCodexAppServer({ config, agentId });
    expect(() =>
      resolveCodexAppServerRuntimeOptions({ execPolicy, env: {}, requirementsToml: null }),
    ).not.toThrow();
    params.pluginHarnessToolPolicyRestricted = (
      await preparePluginHarnessToolPolicies(
        params,
        CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
        CODEX_NATIVE_TOOL_REQUIREMENTS,
      )
    ).toolPolicyRestricted;
    expect(params.pluginHarnessToolPolicyRestricted).toBe(true);
    const nativeExecutionPolicy = await prepareCodexNativeExecutionPolicy({
      config,
      agentId,
      sessionEntry: null,
    });
    onTestFinished(nativeExecutionPolicy.release);
    expect(
      shouldEnableCodexAppServerNativeToolSurface(params, undefined, {
        nativeExecutionPolicy,
      }),
    ).toBe(false);
  });
});
