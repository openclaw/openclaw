import { expect, it } from "vitest";
import type { AssistantMessage } from "../../llm/types.js";
import { prepareTerminalAssistantReply } from "../assistant-terminal-reply.js";
import type { EmbeddedRunAttemptResult } from "../embedded-agent-runner/run/types.js";
import { runAgentHarnessLifecycleFinalization } from "./lifecycle.js";
import {
  createAttemptResult,
  createFinalAssistant,
  createFinalizationParams,
  createLifecycleHarness,
} from "./lifecycle.test-support.js";
import { EmptySettledTurnFinalizationError } from "./settled-turn-finalization-outcome.js";
import {
  assertSettledTurnFinalizationResult,
  projectSettledTurnFinalizationAttemptResult,
} from "./settled-turn-finalization-result.js";
import type { AgentHarnessSettledTurnFinalizationResult } from "./types.js";

function safeResult(
  assistant: Partial<AssistantMessage> = {},
): AgentHarnessSettledTurnFinalizationResult {
  return { assistant: { ...createFinalAssistant(), ...assistant } };
}

function successfulAttempt(overrides: Partial<EmbeddedRunAttemptResult>): EmbeddedRunAttemptResult {
  const assistant = createFinalAssistant();
  return {
    ...createAttemptResult(),
    diagnosticTrace: undefined,
    messagesSnapshot: [assistant],
    assistantTexts: ["done"],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
    ...overrides,
  };
}

it("classifies a normally completed empty rendered answer", () => {
  const result = safeResult({ content: [{ type: "text", text: "  " }] });
  try {
    assertSettledTurnFinalizationResult(result);
    throw new Error("expected completed-empty classification");
  } catch (error) {
    expect(error).toBeInstanceOf(EmptySettledTurnFinalizationError);
    expect((error as EmptySettledTurnFinalizationError).result).toMatchObject(result);
  }
});

it("accepts a media-only answer", () => {
  const result = safeResult({ content: [{ type: "text", text: "MEDIA:./reply.txt" }] });

  // The prepared text keeps the directive so reply payloads still attach the file.
  expect(assertSettledTurnFinalizationResult(result).preparedTerminalReply.text).toBe(
    "MEDIA:./reply.txt",
  );
});

it("classifies a voice tag without media as empty", () => {
  expect(() =>
    assertSettledTurnFinalizationResult(
      safeResult({ content: [{ type: "text", text: "[[audio_as_voice]]" }] }),
    ),
  ).toThrow(EmptySettledTurnFinalizationError);
});

it.each<[string, AgentHarnessSettledTurnFinalizationResult]>([
  [
    "returned a tool call",
    safeResult({
      content: [{ type: "toolCall", id: "call-1", name: "write", arguments: {} }],
      stopReason: "toolUse",
    }),
  ],
  [
    "unsuccessful stop reason: length",
    safeResult({ content: [{ type: "text", text: "partial" }], stopReason: "length" }),
  ],
  ["invalid assistant message index", { ...safeResult(), assistantMessageIndex: -1 }],
  [
    "unsupported result field: futureCapabilityEvidence",
    {
      ...safeResult(),
      futureCapabilityEvidence: true,
    } as AgentHarnessSettledTurnFinalizationResult,
  ],
])("rejects invalid finals: %s", (error, result) => {
  expect(() => assertSettledTurnFinalizationResult(result)).toThrow(error);
});

it.each([
  ["MEDIA:./reply.txt", "answered"],
  ["[[audio_as_voice]]", "empty"],
] as const)("classifies a prepared built-in finalization of %s as %s", async (text, outcome) => {
  const assistant = { ...createFinalAssistant(), content: [{ type: "text" as const, text }] };
  const attempt = successfulAttempt({
    messagesSnapshot: [assistant],
    assistantTexts: [text],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
    preparedTerminalReply: prepareTerminalAssistantReply(assistant),
  });
  const result = await runAgentHarnessLifecycleFinalization(
    createLifecycleHarness(),
    createFinalizationParams(),
    async () => projectSettledTurnFinalizationAttemptResult(attempt),
  );

  expect(result.outcome).toBe(outcome);
});

it.each([
  ["MEDIA:./reply.txt", "answered"],
  ["[[audio_as_voice]]", "empty"],
] as const)(
  "keeps an unprepared finalization of %s %s through revalidation",
  async (text, outcome) => {
    const assistant = { ...createFinalAssistant(), content: [{ type: "text" as const, text }] };
    const attempt = successfulAttempt({
      messagesSnapshot: [assistant],
      assistantTexts: [text],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
      preparedTerminalReply: undefined,
    });
    const result = await runAgentHarnessLifecycleFinalization(
      createLifecycleHarness(),
      createFinalizationParams(),
      async () => projectSettledTurnFinalizationAttemptResult(attempt),
    );

    expect(result.outcome).toBe(outcome);
  },
);

it("projects a successful full attempt into the narrow result", () => {
  const attempt = successfulAttempt({ lastAssistantTextMessageIndex: 2 });

  expect(projectSettledTurnFinalizationAttemptResult(attempt)).toMatchObject({
    assistant: attempt.currentAttemptCompletedAssistant,
    assistantMessageIndex: 2,
  });
});

it.each<[Partial<EmbeddedRunAttemptResult>, string]>([
  [{ compactionCount: 1 }, "did not complete successfully"],
  [
    {
      toolMetas: [{ toolName: "write" }],
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    },
    "reported capability activity",
  ],
  [
    {
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: false },
    },
    "reported capability activity",
  ],
  [{ currentAttemptCompletedAssistant: undefined }, "no completed assistant message"],
])("rejects a full attempt with %j", (overrides, error) => {
  expect(() => projectSettledTurnFinalizationAttemptResult(successfulAttempt(overrides))).toThrow(
    error,
  );
});

it("refuses complete echoes of the injected recovery instruction and strips rejected text", () => {
  const baseInstruction =
    "Your turn ended without a final reply. Give results, not progress. Note unfinished work. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step.";
  const contract =
    "Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";
  const injectedInstruction = `${baseInstruction} ${contract}`;

  for (const echoed of [
    injectedInstruction,
    `> "${injectedInstruction}"`,
    baseInstruction,
    contract,
  ]) {
    try {
      assertSettledTurnFinalizationResult(
        safeResult({ content: [{ type: "text", text: echoed }] }),
        {
          injectedInstruction,
        },
      );
      throw new Error(`expected recovery-echo classification for: ${echoed}`);
    } catch (error) {
      expect(error).toBeInstanceOf(EmptySettledTurnFinalizationError);
      const empty = error as EmptySettledTurnFinalizationError;
      expect(empty.result.preparedTerminalReply.text).toBe("");
      expect(empty.result.preparedTerminalReply.terminalReply.disposition).toBe("empty");
      expect(empty.result.assistant.content).toEqual([]);
    }
  }
});

it("preserves genuine answers that quote recovery fragments or the contract inline", async () => {
  const contract =
    "Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";
  const injectedInstruction = `Your turn ended without a final reply. Give results, not progress. Note unfinished work. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step. ${contract}`;
  const shortQuote =
    "Your turn ended without a final reply because the provider stopped early. The disk has 12 GB free.";
  const repeatedFragmentDiagnostic =
    'Diagnostics saw "output only the final answer with no plan" twice while checking the prompt, and the command printed settled-ok.';
  const inlineContractDiagnostic = `The prompt says "${contract}" and the check found 12 GB free.`;
  const differentNudge =
    "The previous assistant turn stopped for tool use but contained no tool call, so nothing ran. Continue from the current state.";

  for (const validReply of [
    shortQuote,
    repeatedFragmentDiagnostic,
    inlineContractDiagnostic,
    differentNudge,
  ]) {
    expect(
      assertSettledTurnFinalizationResult(
        safeResult({ content: [{ type: "text", text: validReply }] }),
        { injectedInstruction },
      ).preparedTerminalReply.text,
    ).toBe(validReply);
  }

  const lifecycleResult = await runAgentHarnessLifecycleFinalization(
    createLifecycleHarness(),
    { ...createFinalizationParams(), prompt: injectedInstruction },
    async () =>
      safeResult({
        content: [{ type: "text", text: contract }],
      }),
  );
  expect(lifecycleResult.outcome).toBe("empty");
  expect(lifecycleResult.result.preparedTerminalReply.text).toBe("");
});

it("rejects standalone contract and base echoes when trailing recovery notices follow", () => {
  const baseInstruction =
    "Your turn ended without a final reply. Give results, not progress. Note unfinished work. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step.";
  const contract =
    "Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";
  const lengthNotice =
    "Your previous turn reached a length limit, so the task may be incomplete. Report only what the tool results show was done, and say plainly what was not finished. Do not describe unfinished steps as done.";
  const toolFailureNotice =
    "Report unresolved tool failures and avoid claiming success for the work they block. If a retry confirms success, report that result.";
  const baseWithContract = `${baseInstruction} ${contract}`;

  for (const promptWithNotices of [
    `${baseWithContract} ${lengthNotice}`,
    `${baseWithContract} ${toolFailureNotice}`,
    `${baseWithContract} ${lengthNotice} ${toolFailureNotice}`,
    `${baseWithContract} NO_REPLY is not allowed. ${toolFailureNotice}`,
  ]) {
    for (const echoed of [contract, baseInstruction, baseWithContract, promptWithNotices]) {
      expect(() =>
        assertSettledTurnFinalizationResult(
          safeResult({ content: [{ type: "text", text: echoed }] }),
          {
            injectedInstruction: promptWithNotices,
          },
        ),
      ).toThrow(EmptySettledTurnFinalizationError);
    }

    const genuineInlineQuote = `The prompt says "${contract}" and the command printed settled-ok.`;
    expect(
      assertSettledTurnFinalizationResult(
        safeResult({ content: [{ type: "text", text: genuineInlineQuote }] }),
        { injectedInstruction: promptWithNotices },
      ).preparedTerminalReply.text,
    ).toBe(genuineInlineQuote);
  }
});
