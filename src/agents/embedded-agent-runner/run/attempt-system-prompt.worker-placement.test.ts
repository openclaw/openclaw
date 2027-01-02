import { expect, it, onTestFinished, vi } from "vitest";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { createSessionsSpawnTool } from "../../tools/sessions-spawn-tool.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-prompt-phase.test-support.js"),
);

const parentKey = "agent:main:worker-placement";

async function preparePrompt(workerPlacement?: boolean) {
  const config = { agents: { defaults: { experimental: { localModelLean: false } } } };
  const fixture = createFixture({ pendingImageCount: 0 });
  const runtime = createAgentHarnessToolSurfaceRuntimeCore({
    config,
    modelToolsEnabled: true,
    executeTool: async () => ({ content: [], details: {} }),
  });
  const admission = prepareSystemAgentRunAdmission(
    config,
    fixture.input.attempt.runId,
    "main",
    "worker-placement-prompt-test",
  );
  onTestFinished(() => {
    admission.close();
    runtime.cleanup();
  });
  const sourceTools = [
    createSessionsSpawnTool({ agentSessionKey: parentKey, config, workerPlacement }),
    createStubTool("sessions_create"),
  ];
  const attempt = {
    ...fixture.input.attempt,
    admittedRunContext: await admission.admit("embedded"),
    config,
    prompt: "Start a child session.",
    sessionKey: parentKey,
    promptMode: "full",
    workspaceDir: "/workspace",
    model: makeProviderModelFixture({
      provider: "openai",
      id: "test-model",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
  } as EmbeddedRunAttemptParams;
  const prepared = await prepareEmbeddedAttemptSystemPrompt({
    activeContextEngine: undefined,
    attempt,
    bootstrap: createEmptyPromptBootstrap(),
    setup: createAttemptSetupFixture({
      effectiveCwd: "/workspace",
      effectiveWorkspace: "/workspace",
      getProviderRuntimeHandle: () => ({
        provider: attempt.provider,
        modelId: attempt.modelId,
        prepared: true,
      }),
    }),
    remoteWorkspace: true,
    workerPlacement,
    capabilityToolNames: new Set(sourceTools.map((tool) => tool.name)),
    effectiveTools: runtime.compactTools(sourceTools).tools,
    isRawModelRun: false,
    modelToolsEnabled: true,
    skillsPrompt: "",
    codeModeActive: false,
    toolSearchDirectoryEnabled: false,
    toolSearchRuntimeConfig: runtime.config,
  });
  return prepared.systemPromptText;
}

it("uses the inherited spawn contract only for the placed parent", async () => {
  const render = (parentSessionKey: string) =>
    withPluginRuntimeGatewayRequestScope(
      {
        isWebchatConnect: () => false,
        inheritedChildPlacement: { parentSessionKey, place: vi.fn() },
      },
      () => preparePrompt(),
    );
  const placed = await render(parentKey);
  expect(placed).toContain("visible `sessions_spawn` children");
  expect(placed).not.toContain("Sidebar if allowed:");
  expect(placed).not.toContain("hidden `sessions_spawn` children");
  expect(await render("agent:main:other")).toContain(
    "Sidebar if allowed: `sessions_spawn` visible, no group.",
  );
});

it("keeps the explicit worker spawn contract outside a placed turn", async () => {
  expect(await preparePrompt(true)).toContain("visible `sessions_spawn` children");
});
