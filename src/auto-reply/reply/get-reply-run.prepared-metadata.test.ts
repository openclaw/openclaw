import { expect, it, vi } from "vitest";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "../../agents/model-profile.types.js";
import { getPreparedModelRuntimePluginGeneration } from "../../agents/prepared-model-runtime-generation-scope.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../../plugins/installed-plugin-index-policy.js";
import { getPluginExecutionFrame } from "../../plugins/plugin-instance-invocation.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { getPluginRuntimeGenerationRegistry } from "../../plugins/runtime/generation-state.js";
import { runPreparedReply } from "./get-reply-run.js";
import { baseParams } from "./get-reply-run.test-support.js";
import { bindPreparedReplyDispatchRuntime } from "./prepared-reply-dispatch-context.js";

const mocks = vi.hoisted(() => ({
  acquireRuntime: vi.fn(),
  execute: vi.fn(),
  prepareAdmission: vi.fn(),
  prepareContext: vi.fn(),
  resolveProfilePolicy: vi.fn(),
}));

vi.mock("../../plugins/provider-model-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-model-profiles.js")>()),
  resolveProviderModelProfilePolicy: mocks.resolveProfilePolicy,
}));

vi.mock("../../agents/prepared-model-runtime.js", () => ({
  acquireAgentRunPreparedModelRuntime: mocks.acquireRuntime,
}));
vi.mock("./get-reply-run-context.js", () => ({
  prepareReplyRunContext: mocks.prepareContext,
}));
vi.mock("./get-reply-run-admission.js", () => ({
  prepareReplyRunAdmission: mocks.prepareAdmission,
}));
vi.mock("./get-reply-run-execute.js", () => ({
  executePreparedReplyRun: mocks.execute,
}));

it.each([false, true])("keeps the admitted generation with native ownership=%s", async (native) => {
  setCurrentPluginMetadataSnapshot(undefined);
  vi.clearAllMocks();
  const config = native ? { agents: { defaults: { modelProfile: "openclaw/openai-gpt-5" } } } : {};
  const workspaceDir = "/tmp/openclaw-reply-workspace";
  const gatewayWorkspaceDir = "/tmp/openclaw-configured-workspace";
  const agent = { agentId: "main", agentDir: "/tmp/openclaw-reply-agent" };
  const metadataSnapshot = {
    index: { plugins: [] },
    policyHash: resolveInstalledPluginIndexPolicyHash(config),
    workspaceDir: gatewayWorkspaceDir,
  } as never;
  const pluginGeneration = {
    remoteCatalog: null,
    pluginMetadataSnapshot: metadataSnapshot,
  };
  const release = vi.fn(async () => {});
  const selectedGeneration = { ...pluginGeneration, pluginRegistry: createEmptyPluginRegistry() };
  const previousProfile = prepareCandidateModelProfile({
    provider: "anthropic",
    modelId: "claude-opus-4-1",
    runtime: "openclaw",
    policy: { resolveModelProfileClasses: () => [] },
  });
  const resolveModelProfileClasses = vi.fn<
    NonNullable<ProviderModelProfilePolicy["resolveModelProfileClasses"]>
  >(({ classes }) => {
    expect(getPluginRuntimeGenerationRegistry()).toBe(selectedGeneration.pluginRegistry);
    return classes;
  });
  mocks.resolveProfilePolicy.mockReturnValue({ resolveModelProfileClasses });
  mocks.prepareContext.mockImplementation(async (params) => ({
    kind: "ready",
    params,
    thinkingRuntime: native ? "codex" : "openclaw",
    workspaceDir,
  }));
  mocks.acquireRuntime.mockImplementation(async (_input, options) => ({
    snapshot: {
      config,
      metadataSnapshot: options.selectedPluginGeneration.pluginMetadataSnapshot,
      pluginRegistry: selectedGeneration.pluginRegistry,
      workspaceDir,
    },
    run: <T>(run: () => T): T => run(),
    [Symbol.asyncDispose]: release,
    pluginGeneration: selectedGeneration,
  }));
  const inSelectedScope = async <T>(result: T) => {
    expect(getPluginExecutionFrame()?.retentionOwner).toMatchObject({
      agentId: "main",
      sessionKey: "fixture-session",
    });
    expect(getCurrentPluginMetadataSnapshot({ config, workspaceDir })).toBe(metadataSnapshot);
    expect(getPluginRuntimeGenerationRegistry()).toBe(selectedGeneration.pluginRegistry);
    expect(getPreparedModelRuntimePluginGeneration()).toBe(selectedGeneration);
    return result;
  };
  mocks.prepareAdmission.mockImplementation((context) => {
    const selected = context.params.preparedModelProfile;
    if (native) {
      expect(selected).toBeUndefined();
    } else {
      expect(selected).not.toBe(previousProfile);
      expect(selected.modelProfile.resolved.context.modelSizeClass).toBe("large");
      expect(selected.policy.resolveModelProfileClasses).toBe(resolveModelProfileClasses);
    }
    return inSelectedScope({ kind: "ready" });
  });
  mocks.execute.mockImplementation(() => inSelectedScope({ text: "ok" }));
  const run = bindPreparedReplyDispatchRuntime(
    {
      ...agent,
      workspaceDir: gatewayWorkspaceDir,
      config,
      pluginGeneration,
    } as never,
    () =>
      runPreparedReply(
        baseParams({
          cfg: config,
          provider: "anthropic",
          model: "claude-opus-4-1",
          ...(native
            ? {
                sessionEntry: {
                  sessionId: "native-session",
                  updatedAt: 1,
                  agentHarnessId: "codex",
                  modelSelectionLocked: true,
                },
              }
            : {}),
          sessionCtx: {},
          ctx: {},
          agentId: agent.agentId,
          sessionKey: "fixture-session",
          workspaceDir,
          preparedModelProfile: previousProfile,
          preparedThinkingCatalog: [
            {
              provider: "anthropic",
              id: "claude-opus-4-1",
              name: "Selected",
              parameterCount: 50_000_000_001,
            },
          ],
        }),
      ),
  );

  await expect(run()).resolves.toEqual({ text: "ok" });
  expect(mocks.acquireRuntime.mock.calls[0]?.[0].allowGatewaySubagentBinding).toBe(true);
  expect(mocks.prepareAdmission).toHaveBeenCalled();
  expect(resolveModelProfileClasses).toHaveBeenCalledTimes(native ? 0 : 1);
  expect(release).toHaveBeenCalledOnce();
  expect(getCurrentPluginMetadataSnapshot({ config, workspaceDir })).toBeUndefined();
  expect(getPluginRuntimeGenerationRegistry()).toBeUndefined();
  expect(getPreparedModelRuntimePluginGeneration()).toBeUndefined();
  expect(getPluginExecutionFrame()?.retentionOwner).toBeUndefined();
});
