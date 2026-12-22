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

const settledInstruction =
  "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step.";

it("strips complete recovery echoes before empty-answer handling", async () => {
  for (const echoed of [settledInstruction, `> "${settledInstruction}"`]) {
    const result = await runAgentHarnessLifecycleFinalization(
      createLifecycleHarness(),
      { ...createFinalizationParams(), prompt: settledInstruction },
      async () => safeResult({ content: [{ type: "text", text: echoed }] }),
    );
    expect(result.outcome).toBe("empty");
    expect(result.result.preparedTerminalReply.text).toBe("");
    expect(result.result.preparedTerminalReply.terminalReply.disposition).toBe("empty");
    expect(result.result.assistant.content).toEqual([]);
  }
});

it("preserves answers that quote all or part of an instruction and other nudges", () => {
  for (const validReply of [
    "Your turn ended without a final reply because the provider stopped early. The disk has 12 GB free.",
    'The log contains "Give results, not progress" twice. The command printed settled-ok.',
    `The prompt says "${settledInstruction}" and the check found 12 GB free.`,
    "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.",
  ]) {
    expect(
      assertSettledTurnFinalizationResult(
        safeResult({ content: [{ type: "text", text: validReply }] }),
        { injectedInstruction: settledInstruction },
      ).preparedTerminalReply.text,
    ).toBe(validReply);
  }
});

it("rejects only complete echoes of the injected nudge or its appended notice", () => {
  const lengthNotice =
    "Your previous turn reached a length limit, so the task may be incomplete. Report only what the tool results show was done, and say plainly what was not finished. Do not describe unfinished steps as done.";
  const toolFailureNotice =
    "Report unresolved tool failures and avoid claiming success for the work they block. If a retry confirms success, report that result.";
  const required =
    "Your turn ended without a final result. Continue from the current transcript and produce the required result now. NO_REPLY is not allowed. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step. Summarize the recorded results in plain text.";
  const readOnly =
    "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.";
  for (const [base, notice] of [
    [settledInstruction, lengthNotice],
    [required, toolFailureNotice],
    [required, `${lengthNotice} ${toolFailureNotice}`],
    [readOnly, `NO_REPLY is not allowed. ${toolFailureNotice}`],
  ] as const) {
    const nudge = `${base} ${notice}`;
    const injectedInstruction = `${nudge}\n\nAdditional notice about unverified local changes.`;
    for (const echoed of [base, notice, nudge, injectedInstruction]) {
      expect(() =>
        assertSettledTurnFinalizationResult(
          safeResult({ content: [{ type: "text", text: echoed }] }),
          { injectedInstruction },
        ),
      ).toThrow(EmptySettledTurnFinalizationError);
    }
    const answer = `The prompt says "${notice}" and the command printed settled-ok.`;
    expect(
      assertSettledTurnFinalizationResult(
        safeResult({ content: [{ type: "text", text: answer }] }),
        { injectedInstruction },
      ).preparedTerminalReply.text,
    ).toBe(answer);
  }
});
