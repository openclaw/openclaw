import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  mockedBuildEmbeddedRunPayloads,
  mockedRunEmbeddedAttempt,
  resetSharedRunIntegrationHarnessMocks,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

const MODEL = { provider: "openai", model: "gpt-5.6-luna" } as const;
const MODEL_API = "openai-responses";
const PROMPT = "Read index.txt, then read the file it names and return its value.";
const ANSWER = "VX-5904";
const EXPECTED_TOOL_SUMMARY = { calls: 2, tools: ["read"], failures: 0 };

describe("direct embedded tool summary across retries", () => {
  let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
  let session: Awaited<ReturnType<typeof createSharedRunIntegrationSession>>;

  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    useOpenAIPlatformAuthFixture();
    mockedBuildEmbeddedRunPayloads.mockImplementation(({ assistantTexts }) =>
      assistantTexts.map((text) => ({ text })),
    );
    session = await createSharedRunIntegrationSession();
  });

  afterEach(() => session?.cleanup());

  function stoppedAttempt(text: string, assistantTurns: number) {
    const assistant = makeAssistantMessageFixture({
      ...MODEL,
      api: MODEL_API,
      stopReason: "stop",
      timestamp: 5,
      content: text ? [{ type: "text", text }] : [],
    });
    return {
      assistantTexts: text ? [text] : [],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      assistantTurns,
      hasSuccessfulModelResponse: true,
    };
  }

  function makeReadAttempt(text: string) {
    const stopped = stoppedAttempt(text, 3);
    const reads = [
      { id: "read-index", path: "index.txt", output: "value.txt" },
      { id: "read-value", path: "value.txt", output: ANSWER },
    ];
    return session.makeAttemptResult({
      ...stopped,
      toolMetas: reads.map(({ id }) => ({
        toolName: "read",
        toolCallId: id,
        isError: false,
        replaySafe: true,
      })),
      itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      messagesSnapshot: [
        { role: "user", content: PROMPT, timestamp: 0 },
        ...reads.flatMap(({ id, path, output }, index) => [
          makeAssistantMessageFixture({
            ...MODEL,
            api: MODEL_API,
            stopReason: "toolUse",
            content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
            timestamp: index * 2 + 1,
          }),
          makeTextToolResult(id, "read", output, false, index * 2 + 2),
        ]),
        stopped.lastAssistant,
      ],
    });
  }

  function run() {
    return runEmbeddedAgent({
      ...session.runParams,
      ...MODEL,
      prompt: PROMPT,
      terminalReplyExpectation: "result-required",
    });
  }

  it("preserves tool totals when a tool-free retry answers after successful reads", async () => {
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeReadAttempt(""))
      .mockResolvedValueOnce(session.makeAttemptResult(stoppedAttempt(ANSWER, 1)));

    const result = await run();

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    const retry = mockedRunEmbeddedAttempt.mock.calls[1]?.[0];
    expect(retry?.prompt).toContain("using tools for any remaining work");
    expect(retry?.disableTools).not.toBe(true);
    expect(result.meta.finalAssistantVisibleText).toBe(ANSWER);
    expect(result.meta.agentMeta?.assistantTurns).toBe(4);
    expect(result.meta.toolSummary).toStrictEqual(EXPECTED_TOOL_SUMMARY);
  });

  it("reports both reads when the first attempt provides a visible reply", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeReadAttempt(ANSWER));

    const result = await run();

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.finalAssistantVisibleText).toBe(ANSWER);
    expect(result.meta.toolSummary).toStrictEqual(EXPECTED_TOOL_SUMMARY);
  });
});
