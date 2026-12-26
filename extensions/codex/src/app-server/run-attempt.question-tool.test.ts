import path from "node:path";
import { gateAgentToolExecution } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { expect, it } from "vitest";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { flattenCodexDynamicToolFunctions, type CodexDynamicToolSpec } from "./protocol.js";
import {
  createCodexRuntimePlanFixture,
  createParams,
  createResumeHarness,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it.each([true, false])(
  "uses callable Ask User availability rather than its retained declaration (%s)",
  async (available) => {
    const harness = createStartedThreadHarness();
    const params = createParams(path.join(tempDir, "questions.jsonl"), tempDir);
    setCodexTestModelSupportsTools(params, true);
    const askUser = createRuntimeDynamicTool("ask_user");
    setCodexTestToolFactory(params, () => [askUser]);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.runtimePlan.tools.normalize = (tools) => (available ? tools : []);
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    try {
      const start = harness.requests.find((request) => request.method === "thread/start")
        ?.params as {
        dynamicTools: CodexDynamicToolSpec[];
        config: Record<string, unknown>;
      };
      expect(
        flattenCodexDynamicToolFunctions(start.dynamicTools).map((tool) => tool.name),
      ).toContain("ask_user");
      expect(start.config["tools.experimental_request_user_input.enabled"]).toBe(
        available ? false : undefined,
      );
      const response = await harness.handleServerRequest({
        id: "question-call",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "ask-1",
          tool: "ask_user",
          arguments: {},
        },
      });
      expect(response).toMatchObject({ success: available });
      expect(askUser.execute).toHaveBeenCalledTimes(available ? 1 : 0);
      if (!available) {
        expect(response).toMatchObject({
          contentItems: [
            { type: "inputText", text: "OpenClaw tool is not available for this turn: ask_user" },
          ],
        });
      }
    } finally {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
    }
  },
);

type AdditionalContext = Record<string, { value?: string } | undefined>;

it.each([false, true])(
  "reads question and reply affordances from callable tools (refused=%s)",
  async (refused) => {
    const harness = createStartedThreadHarness();
    const params = createParams(path.join(tempDir, "callable-tools.jsonl"), tempDir);
    setCodexTestModelSupportsTools(params, true);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.sourceReplyDeliveryMode = "message_tool_only";
    params.messageChannel = "telegram";
    params.currentChannelId = "123";
    const tools = ["ask_user", "message", "session_status"].map((name) =>
      refused
        ? gateAgentToolExecution(
            createRuntimeDynamicTool(name),
            `${name} is outside the tools this run allows. Do not retry ${name}.`,
          )
        : createRuntimeDynamicTool(name),
    );
    setCodexTestToolFactory(params, () => tools);
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    try {
      const start = harness.requests.find((request) => request.method === "thread/start")
        ?.params as { dynamicTools: CodexDynamicToolSpec[]; config: Record<string, unknown> };
      expect(flattenCodexDynamicToolFunctions(start.dynamicTools).map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["ask_user", "message", "session_status"]),
      );
      expect(start.config["tools.experimental_request_user_input.enabled"]).toBe(
        refused ? undefined : false,
      );
      const turn = harness.requests.find((request) => request.method === "turn/start")?.params as {
        additionalContext?: AdditionalContext;
      };
      expect(
        turn.additionalContext?.openclaw_temporal_context?.value?.includes("use `session_status`"),
      ).toBe(!refused);
      expect(
        turn.additionalContext?.openclaw_source_delivery?.value?.includes(
          "Use `message(action=send)`",
        ),
      ).toBe(!refused);
    } finally {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
    }
  },
);

it("refreshes task card guidance when an automation reuses an interactive thread", async () => {
  const params = createParams(path.join(tempDir, "cards.jsonl"), path.join(tempDir, "workspace"));
  setCodexTestModelSupportsTools(params, true);
  params.runtimePlan = createCodexRuntimePlanFixture();
  const names = ["suggest_task", "dismiss_task"];
  for (const [index, allowed] of [names, [], ["suggest_task"]].entries()) {
    const harness = index
      ? createResumeHarness("thread-1")
      : createStartedThreadHarness(undefined, { persistedThreads: [] });
    params.trigger = index === 1 ? "cron" : "user";
    setCodexTestToolFactory(params, () =>
      names.map((name) => {
        const tool = createRuntimeDynamicTool(name);
        return allowed.includes(name) ? tool : gateAgentToolExecution(tool, "No grant this turn");
      }),
    );
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    try {
      const lifecycle = harness.requests.find(
        ({ method }) => method === "thread/start" || method === "thread/resume",
      );
      expect(lifecycle?.method).toBe(index ? "thread/resume" : "thread/start");
      const turn = harness.requests.find(({ method }) => method === "turn/start")?.params as {
        threadId: string;
        additionalContext?: AdditionalContext;
      };
      expect(turn.threadId).toBe("thread-1");
      const delivery = turn.additionalContext?.openclaw_source_delivery?.value;
      for (const name of names) {
        expect(delivery).toContain(
          `${name}: ${allowed.includes(name) ? "available." : "unavailable. Do not call"}`,
        );
      }
    } finally {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
      harness.close();
    }
  }
});
