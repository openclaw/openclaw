import path from "node:path";
import { registerMemoryCapability } from "openclaw/plugin-sdk/memory-host-core";
import { expect, it, vi } from "vitest";
import {
  createCodexTestHostCapabilities,
  setCodexTestToolFactory,
} from "./host-capability.test-support.js";
import {
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  tempDir,
} from "./run-attempt-test-harness.js";
import { setAgentWorkspaceForTest } from "./run-attempt-workspace.test-support.js";

export function registerCodexMemoryInstructionTests() {
  it.each([false, true])(
    "delivers memory guidance with admitted native file access (read-only: %s)",
    async (readOnly) => {
      const sessionFile = path.join(tempDir, "session.jsonl");
      const workspaceDir = path.join(tempDir, "workspace");
      const providerPrompt = "## Provider Memory\nUse knowledge_lookup to recall durable facts.";
      const promptBuilder = vi.fn(({ availableTools }: { availableTools: Set<string> }) =>
        availableTools.has("knowledge_lookup") ? [providerPrompt] : [],
      );
      registerMemoryCapability("knowledge", {
        promptBuilder,
        workspacePromptBuilder: ({ availableTools }) =>
          availableTools.has("apply_patch") ? ["File save guidance"] : [],
      });
      const harness = createStartedThreadHarness();
      const params = createParams(sessionFile, workspaceDir);
      params.hostCapabilities = createCodexTestHostCapabilities({ readOnly });
      setAgentWorkspaceForTest(params, workspaceDir);
      setCodexTestToolFactory(params, () => [
        createRuntimeDynamicTool("knowledge_lookup"),
        createRuntimeDynamicTool("knowledge_save_page"),
        createRuntimeDynamicTool("lcm_grep"),
      ]);
      params.disableTools = false;
      setCodexTestModelSupportsTools(params, true);
      params.runtimePlan = createCodexRuntimePlanFixture();
      const run = runCodexAppServerAttempt(params);
      await harness.waitForMethod("turn/start");
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
      const threadStart = harness.requests.find((request) => request.method === "thread/start");
      const request = threadStart?.params as { developerInstructions?: string };
      expect(request.developerInstructions).toContain(providerPrompt);
      expect(request.developerInstructions?.includes("File save guidance")).toBe(!readOnly);
      const availableTools = promptBuilder.mock.calls.at(-1)?.[0].availableTools;
      expect(availableTools?.has("knowledge_lookup")).toBe(true);
      expect(availableTools?.has("knowledge_save_page")).toBe(true);
      expect(availableTools?.has("lcm_grep")).toBe(true);
      expect(availableTools?.has("knowledge_withdraw")).toBe(false);
    },
  );
}
