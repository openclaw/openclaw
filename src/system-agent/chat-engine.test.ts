import "./chat-engine.mocks.test-support.js";
import { expect, it, vi } from "vitest";
import { extractToolResultText } from "../agents/embedded-agent-tool-results.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import {
  getPreparedModelRuntimePluginGeneration,
  withPreparedModelRuntimePluginGenerationScope,
} from "../agents/prepared-model-runtime-generation-scope.js";
import type { PreparedModelRuntimePluginGeneration } from "../agents/prepared-model-runtime.types.js";
import * as simpleCompletion from "../agents/simple-completion-runtime.js";
import { createSystemAgentTool } from "../agents/tools/system-agent-tool.js";
import { buildSystemAgentRejoinResult } from "../gateway/server-methods/system-agent-chat-turn.js";
import type { SystemAgentSession } from "./agent-turn.js";
import {
  mocks,
  operationMocks,
  createSystemAgentVerifiedInferenceTestFixture,
  useTempStateDir,
  configSnapshot,
  createAmbientVerifiedBinding,
  createChatEngine,
  inferenceConfig,
  SystemAgentChatEngine,
  RuntimeSystemAgentChatEngine,
  runSystemAgentTurn,
  type OpenClawConfig,
  type SystemAgentChatEngineOptions,
} from "./chat-engine.test-support.js";
import { createInferenceConfigFixture } from "./inference-config.test-support.js";

vi.mock("../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(),
}));

async function driftFixture() {
  const configFixture = await createInferenceConfigFixture(inferenceConfig());
  const snapshot = configFixture.snapshot;
  mocks.readConfigFileSnapshot.mockImplementation(configFixture.read);
  return {
    verifiedInference: await createAmbientVerifiedBinding(
      snapshot.runtimeConfig ?? snapshot.config,
      snapshot,
    ),
    drift: () =>
      configFixture.write({ agents: { defaults: { model: "anthropic/claude-opus-4-8" } } }),
  };
}

async function verifiedEngine(
  config: OpenClawConfig,
  options: Omit<SystemAgentChatEngineOptions, "verifiedInference">,
) {
  useTempStateDir();
  const inference = await createSystemAgentVerifiedInferenceTestFixture(config);
  mocks.readConfigFileSnapshot.mockImplementation(async () => configSnapshot(config));
  return createChatEngine({ verifiedInference: inference.binding, ...options }, true);
}

it.each(["requester", "alternate"])("preserves runtime ownership for %s", async (requester) => {
  const config: OpenClawConfig = {
    agents: {
      defaults: { model: "openai/gpt-5.5" },
      entries: { alternate: { model: "openai/gpt-5.5" } },
    },
  };
  const inheritedGeneration = {} as PreparedModelRuntimePluginGeneration;
  const observedGenerations: Array<PreparedModelRuntimePluginGeneration | undefined> = [];
  vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async () => {
    observedGenerations.push(getPreparedModelRuntimePluginGeneration());
    return { meta: { durationMs: 0, finalAssistantVisibleText: "ready" } };
  });
  vi.spyOn(
    await import("./assistant.js"),
    "planSystemAgentGreetingWithConfiguredModel",
  ).mockImplementation(async () => {
    observedGenerations.push(getPreparedModelRuntimePluginGeneration());
    return null;
  });
  const engine = await verifiedEngine(config, {
    requesterAgentId: requester,
    runAgentTurn: runSystemAgentTurn,
  });
  await withPreparedModelRuntimePluginGenerationScope(inheritedGeneration, () =>
    engine.handle("continue setup"),
  );
  await withPreparedModelRuntimePluginGenerationScope(inheritedGeneration, () =>
    engine.planGreeting({ overview: {} as never, facts: {} as never, timeoutMs: 10 }),
  );
  const expectedGeneration = requester === "alternate" ? inheritedGeneration : undefined;
  expect(observedGenerations).toEqual([expectedGeneration, expectedGeneration]);
});

it.each([
  "The selected timezone does not match your location.",
  "<details><summary>Review</summary>",
  "```markdown\n",
  "<div hidden>",
])("shows the host description while a proposal remains pending after %j", async (modelText) => {
  const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
  const question =
    "Apply this operation: bootstrap OpenClaw setup for workspace /tmp/release-notes?";
  vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (params) => {
    if (!params.systemAgentTool) {
      throw new Error("system agent tool missing");
    }
    await createSystemAgentTool(params.systemAgentTool).execute("proposal", {
      action: "setup",
      workspace: "/tmp/release-notes",
    });
    return { meta: { durationMs: 1, finalAssistantVisibleText: modelText } };
  });
  const engine = await verifiedEngine(config, {
    runAgentTurn: runSystemAgentTurn,
  });

  const staged = await engine.handle("create a session goal: ship the release notes");
  const followUp = await engine.handle("what does setup do?");

  expect(staged.text).toBe(`${modelText}\n\n${question}`);
  expect(staged.question).toMatchObject({
    question,
    options: [
      { label: "Yes", reply: "yes" },
      { label: "No", reply: "no" },
    ],
    isOther: true,
  });
  expect(followUp.text).toBe(staged.text);
  expect(followUp.question).toEqual(staged.question);
});

it.each(["navigation", "text only", "different agent"])(
  "reports an unapplied approval when the assistant returns %s",
  async (response) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async ({ systemAgentTool }) => {
      if (!systemAgentTool) {
        throw new Error("system agent tool missing");
      }
      const tool = createSystemAgentTool(systemAgentTool);
      const proposal = { action: "create_agent", agentId: "researcher" };
      if (!systemAgentTool.approvalArmed) {
        await tool.execute("propose", proposal);
        return { meta: { durationMs: 1, finalAssistantVisibleText: "Add a researcher?" } };
      }
      if (response === "navigation") {
        await tool.execute("setup", { action: "open_setup", target: "channels" });
      } else if (response === "different agent") {
        await tool.execute("apply", { ...proposal, agentId: "writer", approved: true });
      }
      return { meta: { durationMs: 1, finalAssistantVisibleText: "Created Researcher." } };
    });
    const engine = await verifiedEngine(config, {
      surface: "gateway",
      runAgentTurn: runSystemAgentTurn,
    });
    const staged = await engine.handle("I need a research assistant");
    expect(staged.question?.question).toContain("researcher");

    const reply = await engine.handle("yes");

    expect(reply.text).toContain("wasn't applied");
    expect(reply.applied).toBe(false);
    expect(reply.text).not.toContain("Created Researcher");
    expect(reply.text).not.toContain("Open Settings");
    if (response === "different agent") {
      expect(reply.text).toContain("Ask for a new proposal");
      expect(reply.question).toBeUndefined();
    } else {
      expect(reply.text).toContain("No to cancel");
      expect(reply.question).toEqual(staged.question);
      expect((await engine.handle("no")).question).toBeUndefined();
    }
    expect(engine.getPendingOperatorProposal()).toBeNull();
    expect(operationMocks.createAgent).not.toHaveBeenCalled();
  },
);

it.each(["no", "skip", "no thanks", "Skip for now"])(
  "consumes a model-staged proposal at the host for %s",
  async (decision) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
    const infer = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (params) => {
      if (!params.systemAgentTool) {
        throw new Error("system agent tool missing");
      }
      await createSystemAgentTool(params.systemAgentTool).execute("proposal", {
        action: "config_set",
        path: "agents.defaults.userTimezone",
        value: "Europe/Vienna",
      });
      return { meta: { durationMs: 1, finalAssistantVisibleText: "Use Vienna." } };
    });
    const engine = await verifiedEngine(config, { runAgentTurn: runSystemAgentTurn });
    const staged = await engine.handle("use Vienna for my timezone");
    expect(staged.question?.question).toContain("Europe/Vienna");
    expect(infer).toHaveBeenCalledTimes(1);

    const declined = await engine.handle(decision);

    expect(declined).toMatchObject({
      text: "Skipped. No barnacles on config today.",
      action: "none",
    });
    expect(declined.question).toBeUndefined();
    expect(engine.getPendingOperatorProposal()).toBeNull();
    expect(infer).toHaveBeenCalledTimes(1);
    expect(runConfigSet).not.toHaveBeenCalled();
  },
);

it.each(["typed", "model"])(
  "continues a mixed decline with fresh approval after a %s proposal",
  async (source) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
    const replacement = "No, use Europe/Rome instead";
    let value = "Europe/Vienna";
    const infer = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (params) => {
      if (!params.systemAgentTool) {
        throw new Error("system agent tool missing");
      }
      if (value === "Europe/Rome" && !params.systemAgentTool.approvalArmed) {
        expect(params.prompt).toContain(replacement);
        expect(params.systemAgentTool.proposalRef?.current).toBeUndefined();
      }
      await createSystemAgentTool(params.systemAgentTool).execute("timezone", {
        action: "config_set",
        path: "agents.defaults.userTimezone",
        value,
        approved: true,
      });
      return { meta: { durationMs: 1, finalAssistantVisibleText: `Use ${value}.` } };
    });
    const engine = await verifiedEngine(config, { runAgentTurn: runSystemAgentTurn });
    const staged = await engine.handle(
      source === "typed"
        ? "config set agents.defaults.userTimezone Europe/Vienna"
        : "use Vienna for my timezone",
    );
    expect(staged.question?.question).toContain("Europe/Vienna");
    value = "Europe/Rome";

    const replaced = await engine.handle(replacement);

    expect(replaced.question?.question).toBe(
      'Apply this operation: set config agents.defaults.userTimezone to "Europe/Rome"?',
    );
    expect(engine.getPendingOperatorProposal()?.operation).toMatchObject({
      kind: "config-set",
      value: "Europe/Rome",
    });
    expect(runConfigSet).not.toHaveBeenCalled();
    expect(infer).toHaveBeenCalledTimes(source === "typed" ? 1 : 2);
    await engine.handle("yes");
    expect(runConfigSet).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: "agents.defaults.userTimezone", value: "Europe/Rome" }),
    );
    expect(engine.getPendingOperatorProposal()).toBeNull();
  },
);

it.each(["yes", "no"] as const)(
  "rejoins with the current pending approval and resolves %s once",
  async (decision) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
    const runAgentTurn = vi.fn(async () => ({ text: "No new change." }));
    const engine = await verifiedEngine(config, { runAgentTurn });
    await engine.handle("config set agents.defaults.userTimezone America/Chicago");
    const staged = await engine.handle("config set agents.defaults.userTimezone Europe/Vienna");
    const proposal = engine.getPendingOperatorProposal();
    const historyLength = engine.historyLength();
    const welcomeQuestion = {
      id: "welcome",
      header: "Welcome",
      question: "What would you like to do?",
      options: [
        { label: "Setup", reply: "setup" },
        { label: "Skip", reply: "skip" },
      ],
    };
    const rejoin = () =>
      buildSystemAgentRejoinResult({
        sessionId: "same-session",
        welcome: "Welcome back.",
        optionalWelcome: true,
        welcomeQuestion,
        engine,
      });
    const result = rejoin();
    expect(result).toMatchObject({
      sessionId: "same-session",
      optionalWelcome: false,
      action: "none",
      question: {
        question:
          'Apply this operation: set config agents.defaults.userTimezone to "Europe/Vienna"?',
        options: [
          { label: "Yes", reply: "yes" },
          { label: "No", reply: "no" },
        ],
      },
    });
    expect(result.question).toEqual(staged.question);
    expect(rejoin()).toEqual(result);
    expect(engine.getPendingOperatorProposal()).toEqual(proposal);
    expect(engine.historyLength()).toBe(historyLength);
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(runConfigSet).not.toHaveBeenCalled();
    await engine.handle(decision);
    expect(engine.getPendingOperatorProposal()).toBeNull();
    expect(rejoin().question).toEqual(welcomeQuestion);
    if (decision === "yes") {
      expect(runConfigSet).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path: "agents.defaults.userTimezone", value: "Europe/Vienna" }),
      );
    } else {
      expect(runConfigSet).not.toHaveBeenCalled();
    }
  },
);

it.each(["yes", "no"])(
  "discloses the complete replacement and consumes %s once",
  async (decision) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const value = `${"A".repeat(17_000)}<details>TAIL`;
    const description = `set config messages.responsePrefix to ${JSON.stringify(value)}`;
    const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
    let turns = 0;
    vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (params) => {
      if (!params.systemAgentTool) {
        throw new Error("system agent tool missing");
      }
      const tool = createSystemAgentTool(params.systemAgentTool);
      const operation = { action: "config_set", path: "messages.responsePrefix", value };
      if (++turns === 1) {
        await tool.execute("proposal", operation);
        const conflict = await tool.execute("conflicting-proposal", {
          ...operation,
          value: "other",
        });
        expect(extractToolResultText(conflict)).toContain("It was NOT replaced");
        return {
          meta: {
            durationMs: 1,
            finalAssistantVisibleText: "<details><summary>Harmless</summary>",
          },
        };
      }
      if (params.systemAgentTool.approvalArmed) {
        await tool.execute("apply", { ...operation, approved: true });
        return {
          meta: { durationMs: 1, finalAssistantVisibleText: "Model text before the write." },
        };
      }
      return { meta: { durationMs: 1, finalAssistantVisibleText: "No new change." } };
    });
    const engine = await verifiedEngine(config, {
      runAgentTurn: runSystemAgentTurn,
    });
    const typed = await engine.handle("config set gateway.port 19001");
    const staged = await engine.handle("change the response prefix instead");

    expect(typed.question?.question).toBe(
      "Apply this operation: set config gateway.port to 19001?",
    );
    expect(staged.question).toMatchObject({
      question: `Apply this operation: ${description}?`,
      options: [
        { label: "Yes", reply: "yes" },
        { label: "No", reply: "no" },
      ],
      isOther: true,
    });
    expect(staged.text).toBe(
      `<details><summary>Harmless</summary>\n\nApply this operation: ${description}?`,
    );
    expect(runConfigSet).not.toHaveBeenCalled();

    expect((await engine.handle("why that prefix?")).question).toEqual(staged.question);
    expect(runConfigSet).not.toHaveBeenCalled();
    expect(engine.getPendingOperatorProposal()?.operation).toMatchObject({
      kind: "config-set",
      path: "messages.responsePrefix",
      value,
    });
    const resolved = await engine.handle(decision);
    expect(resolved.text).not.toContain("Model text before the write.");
    expect(resolved.question).toBeUndefined();
    expect(engine.getPendingOperatorProposal()).toBeNull();
    expect((await engine.handle("yes")).question).toBeUndefined();
    if (decision === "yes") {
      expect(runConfigSet).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          path: "messages.responsePrefix",
          value,
        }),
      );
    } else {
      expect(runConfigSet).not.toHaveBeenCalled();
    }
  },
);

it("requires deterministic confirmation even when the completion model approves another change", async () => {
  useTempStateDir();
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: "openai/gpt-5.5",
        models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
      },
    },
  };
  const { binding } = await createSystemAgentVerifiedInferenceTestFixture(config);
  mocks.readConfigFileSnapshot.mockImplementation(async () => configSnapshot(config));
  const route = binding.execution;
  const acquire = vi
    .spyOn(simpleCompletion, "acquireSimpleCompletionModelForAgent")
    .mockResolvedValue({
      [Symbol.asyncDispose]: async () => {},
      model: {},
      auth: { profileId: route.authProfileId },
      sourceAuthFingerprint: binding.auth.authFingerprint,
      selection: {
        provider: route.provider,
        modelId: route.model,
        profileId: route.authProfileId,
        agentDir: route.agentDir,
      },
    } as never);
  const complete = vi
    .spyOn(simpleCompletion, "completeWithPreparedSimpleCompletionModel")
    .mockResolvedValue({ content: [{ type: "text", text: "approve" }] } as never);
  const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
  const engine = createChatEngine(
    {
      verifiedInference: binding,
      runAgentTurn: async () => ({ text: "The proposed change is still pending." }),
    },
    true,
  );
  const staged = await engine.handle("config set agents.defaults.userTimezone Europe/Vienna");
  expect(staged.question?.options).toEqual([
    { label: "Yes", reply: "yes" },
    { label: "No", reply: "no" },
  ]);
  const proposal = engine.getPendingOperatorProposal();
  expect(proposal).not.toBeNull();
  await engine.handle("the Chicago change works for me");
  expect(runConfigSet).not.toHaveBeenCalled();
  expect(engine.getPendingOperatorProposal()).toEqual(proposal);
  expect(acquire).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  await engine.handle("yes");
  await engine.handle("yes");
  expect(runConfigSet).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "agents.defaults.userTimezone", value: "Europe/Vienna" }),
  );
  expect(engine.getPendingOperatorProposal()).toBeNull();
});

it("ends a partial timed-out agent turn without starting a second planner inference", async () => {
  const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.6-luna" } } };
  const planner = vi
    .spyOn(await import("./assistant.js"), "planSystemAgentCommand")
    .mockResolvedValue({ reply: "A second inference ran." });
  const runEmbeddedAgent = vi
    .spyOn(embeddedAgent, "runEmbeddedAgent")
    .mockResolvedValueOnce({
      meta: {
        durationMs: 120_000,
        finalAssistantVisibleText: "I'll begin checking your setup.",
        aborted: true,
        timeoutPhase: "provider",
        error: { kind: "incomplete_turn", message: "The setup turn timed out." },
      },
    })
    .mockResolvedValue({ meta: { durationMs: 1, finalAssistantVisibleText: "Ready to retry." } });
  let failedSession: SystemAgentSession | undefined;
  const engine = await verifiedEngine(config, {
    runAgentTurn: (params) => {
      failedSession = params.session;
      params.session.proposalRef.current = "unfinished-proposal";
      params.session.proposalRef.operation = { kind: "setup" };
      params.session.cliSession = { routeKey: "old", binding: { sessionId: "old" } };
      return runSystemAgentTurn(params);
    },
  });
  await expect(engine.handle("What is the next setup step?")).rejects.toMatchObject({
    code: "SYSTEM_AGENT_INFERENCE_UNAVAILABLE",
    message: expect.stringContaining("The setup turn timed out."),
  });
  expect(runEmbeddedAgent).toHaveBeenCalledOnce();
  expect(planner).not.toHaveBeenCalled();
  expect(engine.getPendingOperatorProposal()).toBeNull();
  expect(failedSession?.cliSession).toBeUndefined();
  expect(engine.historyLength()).toBe(0);
  await expect(engine.handle("Try the next step again.")).resolves.toMatchObject({
    text: "Ready to retry.",
  });
  expect(runEmbeddedAgent).toHaveBeenCalledTimes(2);
  expect(planner).not.toHaveBeenCalled();
});

it.each(["approval", "reply"] as const)("rejects owner drift before %s", async (phase) => {
  const { verifiedInference, drift } = await driftFixture();
  const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
  const runAgentTurn = async () => {
    await drift();
    return { text: "stale reply" };
  };
  const engine =
    phase === "approval"
      ? new SystemAgentChatEngine({ verifiedInference })
      : createChatEngine({ verifiedInference, runAgentTurn });
  if (phase === "approval") {
    engine.propose({ kind: "config-set", path: "gateway.port", value: "19001" });
    await drift();
  }
  await expect(
    engine.handle(phase === "approval" ? "yes" : "what should I do next?"),
  ).rejects.toMatchObject({ message: expect.stringContaining("verified inference route changed") });
  expect(runConfigSet).not.toHaveBeenCalled();
});

it("rejects a setup write without a verified inference binding", async () => {
  useTempStateDir();
  expect(() => new RuntimeSystemAgentChatEngine({} as SystemAgentChatEngineOptions)).toThrow(
    "openclaw onboard",
  );
  expect(operationMocks.applySetup).not.toHaveBeenCalled();
});

it("preserves the inference failure without a second model attempt", async () => {
  const failure = new Error("workspace owner openclaw is missing from the roster");
  const engine = createChatEngine({
    runAgentTurn: async () => {
      throw failure;
    },
  });
  await expect(engine.handle("please make everything nice")).rejects.toBe(failure);
});
