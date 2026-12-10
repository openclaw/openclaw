import "./chat-engine.mocks.test-support.js";
import { expect, it, vi } from "vitest";
import { extractToolResultText } from "../agents/embedded-agent-tool-results.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import {
  getPreparedModelRuntimePluginGeneration,
  withPreparedModelRuntimePluginGenerationScope,
} from "../agents/prepared-model-runtime-generation-scope.js";
import type { PreparedModelRuntimePluginGeneration } from "../agents/prepared-model-runtime.types.js";
import { createSystemAgentTool } from "../agents/tools/system-agent-tool.js";
import { escapeMarkdownText } from "../shared/text/escape-markdown.js";
import type { SystemAgentSession } from "./agent-turn.js";
import {
  mocks,
  operationMocks,
  classifySystemAgentApprovalText,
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
])(
  "shows the host description once when the model stages a proposal after %j",
  async (modelText) => {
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
      classifyApproval: async () => "other",
    });

    const staged = await engine.handle("create a session goal: ship the release notes");
    const followUp = await engine.handle("what does setup do?");

    expect(staged.text).toBe(`${escapeMarkdownText(modelText)}\n\n${escapeMarkdownText(question)}`);
    expect(staged.question).toMatchObject({
      question,
      options: [
        { label: "Yes", reply: "yes" },
        { label: "No", reply: "no" },
      ],
      isOther: true,
    });
    expect(followUp.text).toBe(modelText);
    expect(followUp.question).toBeUndefined();
  },
);

it.each(["yes", "no"])(
  "discloses the complete replacement and consumes %s once",
  async (decision) => {
    const config: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const value = `${"A".repeat(17_000)}<details>TAIL`;
    const description = `set config messages.responsePrefix to ${value}`;
    const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
    const classifyApproval = vi.fn<NonNullable<SystemAgentChatEngineOptions["classifyApproval"]>>(
      async ({ message }) => classifySystemAgentApprovalText(message),
    );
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
      classifyApproval,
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
      `${escapeMarkdownText("<details><summary>Harmless</summary>")}\n\nApply this operation\\: set config messages\\.responsePrefix to ${"A".repeat(17_000)}\\<details\\>TAIL\\?`,
    );
    expect(runConfigSet).not.toHaveBeenCalled();

    expect((await engine.handle("why that prefix?")).question).toBeUndefined();
    expect(classifyApproval).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "why that prefix?",
        proposal: description,
      }),
    );
    const resolved = await engine.handle(decision);
    expect(resolved.text).not.toContain("Model text before the write.");
    expect(engine.getPendingOperatorProposal()).toBeNull();
    await engine.handle("yes");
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

it.each(["classification", "reply"] as const)("rejects owner drift during %s", async (phase) => {
  const { verifiedInference, drift } = await driftFixture();
  const runConfigSet = operationMocks.runConfigSet.mockResolvedValue(undefined);
  const classifyApproval = async () => {
    await drift();
    return "approve" as const;
  };
  const runAgentTurn = async () => {
    await drift();
    return { text: "stale reply" };
  };
  const engine =
    phase === "classification"
      ? new SystemAgentChatEngine({ verifiedInference, classifyApproval })
      : createChatEngine({ verifiedInference, runAgentTurn });
  if (phase === "classification") {
    engine.propose({ kind: "config-set", path: "gateway.port", value: "19001" });
  }
  await expect(
    engine.handle(phase === "classification" ? "yes" : "what should I do next?"),
  ).rejects.toMatchObject({
    message: expect.stringContaining("verified inference route changed"),
  });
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
