import { describe, expect, it } from "vitest";
import { makeMissingToolResult } from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { makeEmbeddedRunnerAttempt as makeAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import { isIncompleteTerminalAssistantTurn } from "./incomplete-turn-classification.js";
import {
  resolveSettledToolBatchEvidence,
  resolveSettledToolTerminalContinuation,
} from "./incomplete-turn-recovery.js";
import { resolveReplayInvalidFlag, resolveRunLivenessState } from "./incomplete-turn-resolution.js";
import {
  settledBatch,
  textAssistant,
  toolAssistant,
} from "./settled-turn-fixtures.test-support.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

const CONTINUATION =
  "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.";

function continuation(
  attemptOverrides: Partial<EmbeddedRunAttemptResult>,
  overrides: Partial<
    Omit<Parameters<typeof resolveSettledToolTerminalContinuation>[0], "attempt">
  > = {},
) {
  return resolveSettledToolTerminalContinuation({
    provider: "openai",
    modelId: "gpt-5.6-luna",
    modelApi: "openai-responses",
    replyDeliveryState: "missing",
    payloadCount: 0,
    aborted: false,
    timedOut: false,
    attempt: makeAttempt(attemptOverrides),
    ...overrides,
  });
}

function makeSettledIdleWriteAttempt(options?: {
  terminal?: EmbeddedRunAttemptResult["terminal"];
  stalePriorTurn?: boolean;
}) {
  const batch = settledBatch(["tool_1", "write"]);
  const abortedAssistant = textAssistant(undefined, { stopReason: "aborted" });
  return makeAttempt({
    terminal: options?.terminal ?? { kind: "timeout", phase: "prompt", source: "idle" },
    toolMetas: [{ toolName: "write", replaySafe: false }],
    itemLifecycle: batch.itemLifecycle,
    messagesSnapshot: [
      { role: "user", content: [{ type: "text", text: "old turn" }] },
      ...batch.messagesSnapshot,
      ...(options?.stalePriorTurn
        ? [{ role: "user", content: [{ type: "text", text: "current turn" }] }]
        : []),
      abortedAssistant,
    ] as unknown as EmbeddedRunAttemptResult["messagesSnapshot"],
    lastAssistant: abortedAssistant,
    currentAttemptAssistant: abortedAssistant,
    currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
  });
}

function failedToolInput(
  assistant = toolAssistant(["tool_1", "exec"]),
  resultToolName = "exec",
  lastErrorToolName = "exec",
) {
  return {
    assistantTexts: [],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    toolMetas: [{ toolName: resultToolName, isError: true }],
    messagesSnapshot: [
      assistant,
      { role: "toolResult", toolCallId: "tool_1", toolName: resultToolName, isError: true },
    ] as unknown as EmbeddedRunAttemptResult["messagesSnapshot"],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    lastToolError: { toolName: lastErrorToolName, error: "post-processing error" },
  };
}

function emptyStop(overrides: Partial<EmbeddedRunAttemptResult>) {
  const assistant = textAssistant();
  return {
    assistantTexts: [],
    toolMetas: [{ toolName: "write" }],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...overrides,
  };
}

const helper = { runId: "run-child", childSessionKey: "agent:main:subagent:child" };

describe("runEmbeddedAgent incomplete-turn safety", () => {
  it("marks incomplete-turn retries as replay-invalid abandoned runs", () => {
    const attempt = makeAttempt({
      lastAssistant: textAssistant(undefined, { stopReason: "toolUse", model: "gpt-5.4" }),
    });
    const incompleteTurnText = "⚠️ Agent couldn't generate a response. Please try again.";

    expect(resolveReplayInvalidFlag({ attempt, incompleteTurnText })).toBe(true);
    expect(
      resolveRunLivenessState({
        payloadCount: 0,
        aborted: false,
        timedOut: false,
        attempt,
        incompleteTurnText,
      }),
    ).toBe("abandoned");
  });

  it("flags tool-use stop reason as incomplete even when pre-tool text exists (#76477)", () => {
    for (const [stopReason, hasAssistantVisibleText, hasTerminalOutput, expected] of [
      ["toolUse", true, undefined, true],
      ["toolUse", false, undefined, true],
      ["end_turn", true, undefined, false],
      ["length", true, undefined, false],
      ["length", false, undefined, true],
      ["length", true, true, false],
      ["toolUse", true, true, true],
    ] as const) {
      expect(
        isIncompleteTerminalAssistantTurn({
          hasAssistantVisibleText,
          hasTerminalOutput,
          lastAssistant: { stopReason },
        }),
      ).toBe(expected);
    }
  });

  it.each([
    { source: "missing", terminal: "missing", continues: true },
    { source: "delivered", terminal: "missing", continues: true },
    { source: "missing", terminal: "delivered", continues: false },
    { source: "missing", terminal: "pending", continues: false },
  ] as const)(
    "uses prepared terminal $terminal rather than source $source for settled recovery",
    ({ source, terminal, continues }) => {
      const instruction = continuation(
        { ...makeSettledIdleWriteAttempt(), sourceReplyDeliveryState: source },
        { timedOut: true, replyDeliveryState: terminal },
      );

      expect(instruction?.instruction ?? null).toBe(continues ? CONTINUATION : null);
    },
  );

  it.each(["tool_1", "tool_stale"])(
    "matches terminal metadata to the current call (%s)",
    (toolCallId) => {
      const instruction = continuation({
        ...makeSettledIdleWriteAttempt(),
        toolMetas: [{ toolName: "write", toolCallId, replaySafe: false, terminate: true }],
      });
      expect(instruction?.instruction ?? null).toBe(toolCallId === "tool_1" ? null : CONTINUATION);
    },
  );

  it.each([false, true])(
    "uses the current occurrence of reused call IDs (terminal=%s)",
    (terminate) => {
      expect(
        continuation({
          ...makeSettledIdleWriteAttempt(),
          toolMetas: [
            { toolName: "write", toolCallId: "tool_1", terminate: true },
            { toolName: "write", toolCallId: "tool_1", ...(terminate ? { terminate } : {}) },
          ],
        })?.instruction ?? null,
      ).toBe(terminate ? null : CONTINUATION);
    },
  );

  it.each([false, true])("keeps sibling receipts after a terminal prompt (failed=%s)", (failed) => {
    const batch = settledBatch(["ask", "ask_user"], ["save", "write", failed]);
    const attempt = makeAttempt({
      ...batch,
      messagesSnapshot: [
        batch.lastAssistant,
        textAssistant("Question shown."),
        ...batch.messagesSnapshot.slice(1),
      ],
      toolMetas: [
        { toolCallId: "ask", toolName: "ask_user", terminate: true },
        { toolCallId: "save", toolName: "write", isError: failed },
      ],
    });
    expect(continuation(attempt)).toEqual({
      instruction: failed ? `${CONTINUATION} ${TOOL_FAILURE_INSTRUCTION}` : CONTINUATION,
      disableTools: true,
    });
  });

  it("continues when the current requested batch mixes terminal and nonterminal results", () => {
    const attempt = makeSettledIdleWriteAttempt();
    const batch = settledBatch(["tool_1", "write"], ["tool_2", "read"]);
    const instruction = continuation({
      ...attempt,
      ...batch,
      lastAssistant: attempt.lastAssistant,
      currentAttemptAssistant: attempt.currentAttemptAssistant,
      toolMetas: [
        { toolName: "write", toolCallId: "tool_1", terminate: true },
        { toolName: "read", toolCallId: "tool_2" },
      ],
      messagesSnapshot: [
        { role: "user", content: [{ type: "text", text: "current turn" }], timestamp: 0 },
        ...batch.messagesSnapshot,
        attempt.currentAttemptAssistant!,
      ],
    });

    expect(instruction?.instruction ?? null).toBe(CONTINUATION);
  });

  it.each([true, false])(
    "continues provider failure after settled tools only with finalization context (%s)",
    (hasContext) => {
      const attempt = makeSettledIdleWriteAttempt({
        terminal: { kind: "failed", source: "prompt", error: new Error("provider failure") },
      });
      if (hasContext) {
        attempt.settledTurnFinalizationContext = {
          source: "openclaw-transcript",
          messages: attempt.messagesSnapshot,
        };
      }
      const instruction = continuation(attempt);

      expect(instruction?.instruction === CONTINUATION).toBe(hasContext);
    },
  );

  it.each([
    {
      label: "external abort",
      terminal: { kind: "timeout", phase: "prompt", source: "external" } as const,
      aborted: true,
      timedOut: true,
    },
    {
      label: "runtime timeout",
      terminal: { kind: "timeout", phase: "prompt", source: "runtime" } as const,
      aborted: false,
      timedOut: true,
    },
    {
      label: "run budget timeout",
      terminal: { kind: "timeout", phase: "prompt", source: "run_budget" } as const,
      aborted: false,
      timedOut: true,
    },
    {
      label: "compaction timeout",
      terminal: { kind: "timeout", phase: "compaction", source: "idle" } as const,
      aborted: false,
      timedOut: true,
    },
    {
      label: "tool execution timeout",
      terminal: { kind: "timeout", phase: "tool_execution", source: "idle" } as const,
      aborted: false,
      timedOut: true,
    },
    {
      label: "timeout observation",
      terminal: { kind: "timeout", phase: "tool_execution", source: "observation" } as const,
      aborted: false,
      timedOut: false,
    },
  ])("does not finalize settled tools after a $label", ({ terminal, aborted, timedOut }) => {
    const instruction = continuation(makeSettledIdleWriteAttempt({ terminal }), {
      aborted,
      timedOut,
    });

    expect(instruction).toBeNull();
  });

  it.each([
    ["read-id", "read"],
    ["write-id", "write"],
  ])("does not settle a missing write result from a real %s receipt", (id, name) => {
    const assistant = toolAssistant([id, name], ["write-id", "write"]);
    const attempt = makeAttempt({
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
      toolMetas: [{ toolName: name, toolCallId: id, replaySafe: name === "read" }],
      messagesSnapshot: [
        assistant,
        makeTextToolResult(id, name, "Receipt found", false, 1),
        makeMissingToolResult({ toolCallId: "write-id", toolName: "write", timestamp: 2 }),
      ],
    });
    expect(resolveSettledToolBatchEvidence(attempt).allToolsProvenSettled).toBe(false);
    expect(continuation(attempt)).toBeNull();
  });

  it.each([
    { failed: false, terminate: false },
    { failed: true, terminate: false },
    { failed: false, terminate: true },
  ])(
    "answers after two writes with the same call ID (first failed=$failed, last terminal=$terminate)",
    ({ failed, terminate }) => {
      const attempt = makeAttempt({
        ...settledBatch(["shared", "write", failed], ["shared", "write"]),
        toolMetas: [
          { toolName: "write", toolCallId: "shared", isError: failed },
          { toolName: "write", toolCallId: "shared", terminate },
        ],
      });
      expect(continuation(attempt)).toEqual({
        instruction: failed ? `${CONTINUATION} ${TOOL_FAILURE_INSTRUCTION}` : CONTINUATION,
        disableTools: true,
      });
    },
  );

  it.each([
    ["missing", null],
    ["placeholder", null],
    ["early", CONTINUATION],
    ["late", CONTINUATION],
    ["failed", `${CONTINUATION} ${TOOL_FAILURE_INSTRUCTION}`],
    ["other response", CONTINUATION],
  ] as const)("checks the streamed write before finishing a read (%s)", (kind, instruction) => {
    const failed = kind === "failed";
    const write = textAssistant(undefined, {
      stopReason: "toolUse",
      turnId: "turn",
      ...(kind === "other response" ? { responseId: "previous" } : {}),
      content: [{ type: "toolCall", id: "save", name: "write", arguments: {}, async: true }],
    });
    const read = { ...toolAssistant(["lookup", "read"]), turnId: "turn", responseId: "response" };
    const result = makeTextToolResult("save", "write", "Result", failed, 2);
    const attempt = makeAttempt({
      lastAssistant: read,
      itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
      toolMetas: [
        { toolName: "write", toolCallId: "save", replaySafe: false, isError: failed },
        { toolName: "read", toolCallId: "lookup" },
      ],
      messagesSnapshot: [
        write,
        ...(kind === "early" ? [result] : []),
        read,
        makeTextToolResult("lookup", "read", "Read", false, 1),
        ...(kind === "late" || failed ? [result] : []),
        ...(kind === "placeholder" || kind === "other response"
          ? [makeMissingToolResult({ toolCallId: "save", toolName: "write", timestamp: 2 })]
          : []),
      ],
    });
    expect(continuation(attempt)).toEqual(instruction ? { instruction, disableTools: true } : null);
    expect(resolveSettledToolBatchEvidence(attempt).allToolCallsRecorded).toBe(
      instruction !== null,
    );
  });

  it.each([
    ["success", [false], "toolUse"],
    ["failure", [true], "toolUse"],
    ["success followed by failure", [false, true], "toolUse"],
    ["failure followed by success", [true, false], "toolUse"],
    ["success before an empty stop", [false], "stop"],
  ] as const)(
    "does not credit a repeated streamed write with a late %s",
    (_, errors, stopReason) => {
      const first = textAssistant(undefined, {
        stopReason: "toolUse",
        responseId: "response",
        content: [{ type: "toolCall", id: "shared", name: "write", arguments: {}, async: true }],
      });
      const second = textAssistant(undefined, {
        stopReason,
        responseId: "response",
        content: [
          {
            type: "toolCall",
            id: "shared",
            name: "write",
            arguments: { path: "second" },
            ...(stopReason === "stop" ? { async: true } : {}),
          },
        ],
      });
      const stopped = textAssistant();
      const attempt = makeAttempt({
        lastAssistant: stopped,
        messagesSnapshot: [
          first,
          second,
          ...errors.map((error) => makeTextToolResult("shared", "write", "", error, 1)),
          stopped,
        ],
        itemLifecycle: {
          startedCount: errors.length,
          completedCount: errors.length,
          activeCount: 0,
        },
        toolMetas: errors.map((isError) => ({
          toolName: "write",
          toolCallId: "shared",
          isError,
          replaySafe: false,
        })),
      });
      expect(resolveSettledToolBatchEvidence(attempt).allToolCallsRecorded).toBe(false);
      expect(continuation(attempt, { allowEmptyStopContinuation: true })).toBeNull();
    },
  );

  it.each([
    ["responseId", "responseId"],
    ["turnId", "turnId"],
    ["turnId", "responseId"],
    ["responseId", "turnId"],
  ] as const)(
    "answers after a skipped write ID is reused across responses (%s to %s)",
    (first, next) => {
      const write = (identity: "turnId" | "responseId", id: string) =>
        textAssistant(undefined, {
          [identity]: id,
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "shared", name: "write", arguments: {}, async: true }],
        });
      const stopped = textAssistant();
      const attempt = makeAttempt({
        lastAssistant: stopped,
        messagesSnapshot: [
          write(first, "first"),
          write(first, "first"),
          textAssistant(undefined, {
            responseId: "first",
            ...(first === "turnId" ? { turnId: "first" } : {}),
          }),
          makeTextToolResult("shared", "write", "Saved first", false, 1),
          write(next, "next"),
          makeTextToolResult("shared", "write", "Saved next", false, 2),
          stopped,
        ],
        itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
        toolMetas: [
          { toolCallId: "shared", toolName: "write", replaySafe: false },
          { toolCallId: "shared", toolName: "write", replaySafe: false },
        ],
      });
      expect(continuation(attempt, { allowEmptyStopContinuation: true })).toEqual({
        instruction: CONTINUATION,
        disableTools: true,
      });
    },
  );

  it.each([false, true])(
    "keeps a late read from consuming a same-ID result or terminal flag (terminal=%s)",
    (terminate) => {
      const name = terminate ? "ask_user" : "write";
      const read = textAssistant(undefined, {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "shared", name: "read", arguments: {}, async: true }],
      });
      const current = toolAssistant(["shared", name]);
      const late = makeTextToolResult("shared", "read", "Read", false, 2);
      const result = makeTextToolResult("shared", name, "Done", false, 2);
      const attempt = makeAttempt({
        lastAssistant: current,
        messagesSnapshot: [read, current, ...(terminate ? [result, late] : [late, result])],
        itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
        toolMetas: [
          { toolCallId: "shared", toolName: name, terminate },
          { toolCallId: "shared", toolName: "read" },
        ],
      });
      expect(continuation(attempt)).toEqual(
        terminate ? null : { instruction: CONTINUATION, disableTools: true },
      );
    },
  );

  it.each([
    ["missing", []],
    ["wrong name", [makeTextToolResult("shared", "read", "", false, 2)]],
    [
      "next batch",
      [toolAssistant(["shared", "write"]), makeTextToolResult("shared", "write", "", false, 2)],
    ],
    [
      "next input",
      [
        { role: "user", content: "Next", timestamp: 1 },
        makeTextToolResult("shared", "write", "", false, 2),
      ],
    ],
  ] satisfies [string, EmbeddedRunAttemptResult["messagesSnapshot"]][])(
    "does not reuse a result for a repeated write ID (%s)",
    (_, tail) => {
      const batch = settledBatch(["shared", "write"], ["shared", "write"]);
      const attempt = makeAttempt({
        ...batch,
        messagesSnapshot: [...batch.messagesSnapshot.slice(0, 2), ...tail],
      });
      expect(resolveSettledToolBatchEvidence(attempt, { midTurn: true }).allToolCallsRecorded).toBe(
        false,
      );
      expect(continuation(attempt)).toBeNull();
    },
  );

  it.each([
    ["same response", { responseId: "one" }, { responseId: "one" }, true],
    ["late response ID", { turnId: "turn" }, { turnId: "turn", responseId: "one" }, true],
    ["new response", { responseId: "one" }, { responseId: "two" }, false],
    ["unidentified fragment", {}, {}, false],
    [
      "new batch",
      { responseId: "one" },
      { responseId: "one", content: toolAssistant(["shared", "write"]).content },
      false,
    ],
  ] as const)(
    "checks a late write result after a streamed fragment (%s)",
    (_, first, tail, settled) => {
      const issued = textAssistant(undefined, {
        ...first,
        stopReason: "toolUse",
        content: [{ type: "toolCall", name: "write", id: "shared", arguments: {}, async: true }],
      });
      const attempt = makeAttempt({
        itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        lastAssistant: issued,
        messagesSnapshot: [
          issued,
          textAssistant(undefined, tail),
          makeTextToolResult("shared", "write", "Saved", false, 1),
        ],
      });
      expect(resolveSettledToolBatchEvidence(attempt).allToolsProvenSettled).toBe(settled);
    },
  );

  it("does not use a settled prior-turn batch to authorize idle-timeout finalization", () => {
    const instruction = continuation(makeSettledIdleWriteAttempt({ stalePriorTurn: true }), {
      timedOut: true,
    });

    expect(instruction).toBeNull();
  });

  it.each([
    ["a matching failure summary", true, false],
    ["no remaining failure summary", false, false],
    ["a terminal-marked failed tool", true, true],
  ] as const)(
    "recognizes successful and failed current-batch tools with %s (#118274)",
    (_label, hasError, failedToolTerminate) => {
      const instruction = continuation({
        assistantTexts: [],
        ...settledBatch(["tool_ok", "read"], ["tool_failed", "exec", true]),
        toolMetas: [
          { toolName: "read" },
          {
            toolName: "exec",
            toolCallId: "tool_failed",
            isError: true,
            ...(failedToolTerminate ? { terminate: true } : {}),
          },
        ],
        lastToolError: hasError ? { toolName: "exec", error: "post-processing error" } : undefined,
      });

      expect(instruction?.instruction).toContain(CONTINUATION);
      expect(instruction?.instruction).toContain(TOOL_FAILURE_INSTRUCTION);
    },
  );

  it.each([
    ["progress", false, false, "missing", true],
    ["final reply", true, false, "delivered", false],
    ["legacy source-confirmed send", undefined, true, "delivered", false],
    ["legacy coarse outbound send", undefined, false, "missing", true],
  ] as const)(
    "handles %s delivery evidence before settled finalization",
    (
      _label,
      sourceReplyFinal,
      didDeliverSourceReplyViaMessageTool,
      replyDeliveryState,
      expectedFinalization,
    ) => {
      const instruction = continuation(
        emptyStop({
          didSendViaMessagingTool: true,
          didDeliverSourceReplyViaMessageTool,
          messagingToolSentTexts: ["Writing note.txt…"],
          messagingToolSentTargets: [
            {
              tool: "message",
              provider: "telegram",
              to: "chat:123",
              text: "Writing note.txt…",
              sourceReplyFinal,
            },
          ],
        }),
        { allowEmptyStopContinuation: true, replyDeliveryState },
      );

      expect(instruction?.instruction ?? null).toBe(expectedFinalization ? CONTINUATION : null);
    },
  );

  it.each([
    ["an unrelated current-batch failure summary", "exec", "read"],
    ["a failed result with the wrong tool identity", "read", "exec"],
  ])("does not finalize %s (#118274)", (_label, resultToolName, lastErrorToolName) => {
    expect(continuation(failedToolInput(undefined, resultToolName, lastErrorToolName))).toBeNull();
  });

  it("does not settle same-name terminal calls from one failed result (#118274)", () => {
    const toolUseAssistant = toolAssistant(["tool_1", "exec"], ["tool_2", "exec"]);
    const instruction = continuation(failedToolInput(toolUseAssistant));

    expect(instruction).toBeNull();
  });

  it("keeps a successful terminating batch terminal with a stale earlier error (#132762)", () => {
    const failedAssistant = toolAssistant(["tool-failed", "exec"]);
    const toolUseAssistant = toolAssistant(["tool_1", "ask_user"]);
    const lastToolError = { toolName: "exec", error: "earlier failure" };
    const attempt = makeAttempt({
      assistantTexts: [],
      toolMetas: [
        { toolName: "exec", toolCallId: "tool-failed", isError: true },
        { toolName: "ask_user", toolCallId: "tool_1", isError: false, terminate: true },
      ],
      itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
      messagesSnapshot: [
        { role: "user", content: "Ask for the missing detail.", timestamp: 0 },
        failedAssistant,
        makeTextToolResult("tool-failed", "exec", "earlier failure", true, 1),
        toolUseAssistant,
        makeTextToolResult("tool_1", "ask_user", "Question delivered", false, 2),
      ],
      lastAssistant: toolUseAssistant,
      currentAttemptAssistant: toolUseAssistant,
      lastToolError,
    });
    const evidence = resolveSettledToolBatchEvidence(attempt);

    expect(evidence).toMatchObject({
      allToolsProvenSettled: true,
      hasStaleToolError: true,
      hasUnsettledToolError: false,
      intentionalTermination: true,
    });
    expect(continuation(attempt)).toBeNull();
    expect(attempt.lastToolError).toBe(lastToolError);
  });

  it.each([
    ["recorded", true],
    ["rejected", false],
  ] as const)(
    "treats a %s structured_output beside a non-terminal read as terminal=%s",
    (_label, recorded) => {
      const toolUseAssistant = toolAssistant(["tool_1", "read"], ["tool_2", "structured_output"]);
      const attempt = makeAttempt({
        assistantTexts: [],
        toolMetas: [
          { toolName: "read", toolCallId: "tool_1", isError: false },
          {
            toolName: "structured_output",
            toolCallId: "tool_2",
            isError: false,
            ...(recorded ? { terminate: true } : {}),
          },
        ],
        itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
        messagesSnapshot: [
          { role: "user", content: "Collect the answer.", timestamp: 0 },
          toolUseAssistant,
          makeTextToolResult("tool_1", "read", "file text", false, 1),
          makeTextToolResult("tool_2", "structured_output", "recorded", false, 2),
        ],
        lastAssistant: toolUseAssistant,
        currentAttemptAssistant: toolUseAssistant,
      });

      expect(resolveSettledToolBatchEvidence(attempt).intentionalTermination).toBe(recorded);
    },
  );

  it("treats a recorded structured_output as terminal when Codex projects read last without call IDs", () => {
    const outputAssistant = toolAssistant(["tool_2", "structured_output"]);
    const readAssistant = toolAssistant(["tool_1", "read"]);
    const attempt = makeAttempt({
      assistantTexts: [],
      toolMetas: [
        { toolName: "structured_output", terminate: true, isError: false },
        { toolName: "read", isError: false },
      ],
      itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
      messagesSnapshot: [
        { role: "user", content: "Collect the answer.", timestamp: 0 },
        outputAssistant,
        makeTextToolResult("tool_2", "structured_output", "recorded", false, 1),
        readAssistant,
        makeTextToolResult("tool_1", "read", "file text", false, 2),
      ],
      lastAssistant: readAssistant,
      currentAttemptAssistant: readAssistant,
    });

    expect(resolveSettledToolBatchEvidence(attempt).intentionalTermination).toBe(true);
  });

  it.each<[string, Partial<EmbeddedRunAttemptResult>]>([
    ["async tool", { toolMetas: [{ toolName: "exec", isError: true, asyncStarted: true }] }],
    [
      "a child that will announce its result",
      { acceptedSessionSpawns: [{ ...helper, expectsCompletionMessage: true }] },
    ],
    ["a running collector", { acceptedSessionSpawns: [{ ...helper, collector: true }] }],
    ["pending client tool", { clientToolCalls: [{ name: "pending", params: {} }] }],
    ["yielded turn", { yieldDetected: true }],
    ["delivered approval", { didSendDeterministicApprovalPrompt: true }],
  ])("does not finalize a failed terminal tool with %s (#118274)", (_label, overrides) => {
    expect(continuation({ ...failedToolInput(), ...overrides })).toBeNull();
  });

  it.each<[string, Partial<EmbeddedRunAttemptResult>]>([
    ["a collected helper", { acceptedSessionSpawns: [helper] }],
    [
      "a helper that owes nothing further",
      { acceptedSessionSpawns: [{ ...helper, expectsCompletionMessage: false }] },
    ],
  ])("asks for a final reply after an empty stop that follows %s", (_label, overrides) => {
    expect(continuation(emptyStop(overrides), { allowEmptyStopContinuation: true })).toMatchObject({
      disableTools: true,
    });
  });

  it.each<[string, Partial<EmbeddedRunAttemptResult>]>([
    ["a running collector", { acceptedSessionSpawns: [{ ...helper, collector: true }] }],
    [
      "a helper that will announce its result",
      { acceptedSessionSpawns: [helper, { ...helper, expectsCompletionMessage: true }] },
    ],
  ])("does not ask for a final reply after an empty stop with %s", (_label, overrides) => {
    expect(continuation(emptyStop(overrides), { allowEmptyStopContinuation: true })).toBeNull();
  });

  it.each([
    ["background trigger", false, 1, 1, 0, undefined, undefined],
    ["active tool", true, 1, 0, 1, undefined, undefined],
    ["partially completed batch", true, 2, 1, 0, undefined, undefined],
    ["async tool", true, 1, 1, 0, true, undefined],
    ["failed tool", true, 1, 1, 0, undefined, true],
  ] as const)(
    "does not continue an empty stop after %s activity",
    (
      _label,
      allowEmptyStopContinuation,
      startedCount,
      completedCount,
      activeCount,
      asyncStarted,
      isError,
    ) => {
      const instruction = continuation(
        emptyStop({
          toolMetas: [{ toolName: "write", asyncStarted, isError }],
          itemLifecycle: { startedCount, completedCount, activeCount },
        }),
        { allowEmptyStopContinuation },
      );

      expect(instruction).toBeNull();
    },
  );

  it("does not use a stale prior-turn empty stop to prove a settled continuation", () => {
    const instruction = continuation(emptyStop({ currentAttemptAssistant: undefined }), {
      allowEmptyStopContinuation: true,
    });

    expect(instruction).toBeNull();
  });
});
