import { expect, it, vi } from "vitest";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
  createRunResult,
  createFollowupRun,
  runFallbackCandidate,
  expectMockCallArgFields,
  useProductionEmbeddedRunExecutionParamsForTest,
} from "./agent-runner-execution.test-support.js";
import type { FallbackRunnerParams } from "./agent-runner-execution.test-support.js";

const loadProviderScopedThinkingCatalog = vi.hoisted(() => vi.fn());

// mock-isolation: Supply the thinking catalog fixture without live model discovery.
vi.mock("../../agents/model-catalog.runtime.js", () => ({ loadProviderScopedThinkingCatalog }));

const { state, runTurn } = await setupExecutionSuite();
const cliBackend = () => ({
  id: "claude-cli",
  modelProvider: "anthropic",
  config: { command: "claude" },
});

function selectFallback(provider: string, model: string) {
  state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
    runFallbackCandidate(params, provider, model),
  );
}

it("uses the fallback's discovered thinking effort on its first attempt", async () => {
  const provider = "clawrouter";
  const model = "openai/reasoner";
  await useProductionEmbeddedRunExecutionParamsForTest();
  const helpers = await import("./agent-runner-utils.js");
  const actual = await vi.importActual<typeof helpers>("./agent-runner-utils.js");
  using fastMode = vi.spyOn(helpers, "resolveRunFastModeForFallbackCandidate");
  fastMode.mockImplementation(actual.resolveRunFastModeForFallbackCandidate);
  const supportedReasoningEfforts = ["high", "xhigh"];
  loadProviderScopedThinkingCatalog.mockResolvedValue([
    {
      provider,
      id: model,
      api: "openai-responses",
      baseUrl: "https://router.example/v1",
      input: ["text"],
      reasoning: true,
      compat: { supportedReasoningEfforts },
    },
  ]);
  selectFallback(provider, model);
  state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult());
  await runTurn({
    followupRun: createFollowupRun({
      provider,
      model: "anthropic/primary",
      thinkingCatalog: [],
      config: {
        agents: {
          defaults: {
            models: { [`${provider}/${model}`]: { params: { thinking: "xhigh", fastMode: true } } },
          },
        },
      },
    }),
  });
  expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "first fallback attempt", {
    model,
    fastMode: true,
    thinkLevel: "xhigh",
    modelThinkingCapability: expect.objectContaining({ compat: { supportedReasoningEfforts } }),
  });
});

it("forwards turn context and tool policy for the concrete Codex runtime", async () => {
  const provider = "openai",
    model = "gpt-5.6-luna",
    agentRuntime = "codex";
  await useProductionEmbeddedRunExecutionParamsForTest();
  loadProviderScopedThinkingCatalog.mockResolvedValue([]);
  selectFallback(provider, model);
  state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult("final"));
  const turnContext = { start: 0, text: "Current conversation." };
  const followupRun = createFollowupRun({
    extraSystemPrompt: "Current conversation.\n\nPersistent policy.",
    extraSystemPromptTurnContext: turnContext,
    provider,
    model,
    skipProviderRuntimeHints: true,
    thinkingCatalog: [{ provider, id: model, input: ["text"] }],
  });

  const result = await runTurn({
    followupRun,
    opts: { toolsAllow: ["message"] },
    getActiveSessionEntry: () => ({
      sessionId: "session",
      updatedAt: 1,
      agentRuntimeOverride: agentRuntime,
    }),
  });

  expect(result.kind).toBe("success");
  expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "embedded thinking params", {
    toolsAllow: ["message"],
    extraSystemPrompt: "Current conversation.\n\nPersistent policy.",
    extraSystemPromptTurnContext: turnContext,
  });
});

it.each([
  { queued: "group", current: undefined, expected: "group" },
  { queued: "direct", current: "Channel", expected: "channel" },
] as const)(
  "forwards authoritative $expected type over queued $queued metadata",
  async ({ queued, current, expected }) => {
    const sessionKey = "agent:main:opaque:binding";
    state.isCliProviderMock.mockReturnValue(true);
    selectFallback("codex-cli", "gpt-5.4");
    state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
    await runTurn({
      sessionKey,
      followupRun: createFollowupRun({
        agentId: "main",
        provider: "codex-cli",
        model: "gpt-5.4",
        sessionKey,
        chatType: queued,
      }),
      sessionCtx: { Provider: "discord", MessageSid: "msg", ChatType: current },
    });
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      sessionKey,
      chatType: expected,
    });
  },
);

it("forwards Scribe tool bindings to the Claude CLI run", async () => {
  state.isCliProviderMock.mockReturnValue(true);
  selectFallback("claude-cli", "opus");
  state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
  const toolBindings = { knowledge_scribe: "memory" };
  const result = await runTurn({
    followupRun: createFollowupRun({ provider: "claude-cli", model: "opus", toolBindings }),
  });
  expect(result.kind).toBe("success");
  expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", { toolBindings });
});

it.each([
  ["codex-cli", "test-model", "standard"],
  ["codex-cli", "test-model", "daybreak_blue"],
  ["codex-cli", "test-model", "daybreak_red"],
  ["claude-cli", "opus", "daybreak_blue"],
  ["claude-cli", "opus", "daybreak_red"],
] as const)(
  "completes a %s/%s chat CLI turn with %s Access",
  async (provider, model, cyberAccessProgram) => {
    state.isCliProviderMock.mockReturnValue(true);
    selectFallback(provider, model);
    state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
    const result = await runTurn({
      followupRun: createFollowupRun({ provider, model, cyberAccessProgram }),
    });
    expect(result.kind).toBe("success");
    expect(state.runCliAgentMock).toHaveBeenCalledOnce();
    expect(state.runCliAgentMock.mock.calls[0]?.[0].cyberAccessProgram).toBe(cyberAccessProgram);
  },
);

it.each([false, true])("routes a CLI runtime with observed ownership %s", async (observed) => {
  const model = observed ? "claude-sonnet-4-6" : "gpt-5.4";
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => (observed ? [{ ...cliBackend(), pluginId: "anthropic" }] : []),
    ...(!observed &&
      ({
        resolvePluginSetupCliBackend: ({ backend, config }) =>
          backend === "claude-cli" && config
            ? { pluginId: "anthropic", backend: { ...cliBackend(), bundleMcp: false } }
            : undefined,
      } satisfies Parameters<typeof cliBackendsTesting.setDepsForTest>[0])),
  });
  state.isCliProviderMock.mockImplementation((provider: unknown) => provider === "claude-cli");
  selectFallback(observed ? "anthropic" : "openai", model);
  const selected = observed ? state.runCliAgentMock : state.runEmbeddedAgentMock;
  const unused = observed ? state.runEmbeddedAgentMock : state.runCliAgentMock;
  selected.mockResolvedValueOnce(createRunResult("final"));
  const followupRun = createFollowupRun({
    provider: "anthropic",
    model: observed ? model : "claude-opus-4-7",
    ...(observed
      ? {
          modelSelectionLocked: true,
          thinkingCatalog: [{ provider: "anthropic", id: model, input: ["text", "image"] }],
        }
      : {
          config: {
            agents: {
              defaults: {
                models: { "anthropic/claude-opus-4-7": { agentRuntime: { id: "claude-cli" } } },
              },
            },
          },
        }),
  });

  const result = await runTurn({
    followupRun,
    getActiveSessionEntry: () => ({
      sessionId: "session",
      updatedAt: 1,
      agentRuntimeOverride: "claude-cli",
      ...(observed && {
        modelSelectionLocked: true,
        pluginOwnerId: "cli-owner",
        agentHarnessId: "claude-cli",
      }),
    }),
  });

  expect(result.kind).toBe("success");
  expect(unused).not.toHaveBeenCalled();
  expect(selected).toHaveBeenCalledOnce();
  if (observed) {
    expectMockCallArgFields(selected, 0, "CLI run params", {
      provider: "claude-cli",
      model,
      modelHasVision: true,
    });
  } else {
    expect(selected.mock.calls[0]?.[0]).not.toHaveProperty("agentHarnessId", "claude-cli");
  }
});

it.each([
  { permissionCeiling: undefined, toolsAllow: undefined, expected: undefined },
  { permissionCeiling: "read-only", toolsAllow: undefined, expected: ["read"] },
  { permissionCeiling: "read-only", toolsAllow: ["read", "write"], expected: ["read"] },
] as const)(
  "passes the turn settings to a CLI: $permissionCeiling, $toolsAllow",
  async ({ permissionCeiling, toolsAllow, expected }) => {
    state.isCliProviderMock.mockReturnValue(true);
    selectFallback("codex-cli", "gpt-5.4");
    state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
    const followupRun = createFollowupRun({ provider: "codex-cli", model: "gpt-5.4" });
    Object.assign(followupRun.run, { permissionMode: "full", permissionCeiling });
    await runTurn({ followupRun, opts: toolsAllow && { toolsAllow: [...toolsAllow] } });
    const received = state.runCliAgentMock.mock.calls[0]?.[0].toolsAllow;
    if (expected) {
      expect(received).toEqual(expect.arrayContaining([...expected]));
      expect(received).not.toContain("write");
      expect(received).not.toContain("exec");
    } else {
      expect(received).toBeUndefined();
    }
  },
);
