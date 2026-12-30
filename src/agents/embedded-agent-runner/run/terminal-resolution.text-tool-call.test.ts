import { expect, it, vi } from "vitest";
import { buildRunEntryTerminal, resolveRunEntryTerminalOutcome } from "../run-entry-terminal.js";
import type { EmbeddedAgentRunResult } from "../types.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  assistantAttempt,
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "./terminal-resolution.test-support.js";

// mock-isolation: Terminal recovery must not publish auth success to persistent stores.
vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

const toolCallText = '```json\n{"name":"write","arguments":{"path":"proof.txt"}}\n```';

type AttemptOverrides = Parameters<typeof assistantAttempt>[1];
function makeTextCallInput(
  overrides: AttemptOverrides = {},
  text = toolCallText,
  runParams: NonNullable<Parameters<typeof makeTerminalInput>[0]>["runParams"] = {
    messageChannel: "webchat",
  },
) {
  return makeTerminalInput({
    assistant: textAssistant(text, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [text],
      textToolCallAttempt: true,
      textToolCallName: overrides.textToolCallAttempt === false ? undefined : "write",
      ...overrides,
    },
    payloadsWithToolMedia: [{ text }],
    runParams,
  });
}

it.each([
  { toolName: "read", replaySafe: true, exhausted: false },
  { toolName: "write", replaySafe: false, exhausted: false },
  { toolName: "none (exhausted retry)", replaySafe: true, exhausted: true },
])("preserves retry safety with $toolName", async ({ toolName, replaySafe, exhausted }) => {
  const count = exhausted ? 0 : 1;
  const input = makeTextCallInput({
    toolMetas: exhausted ? [] : [{ toolName, replaySafe, isError: false }],
    itemLifecycle: { startedCount: count, completedCount: count, activeCount: 0 },
    replayMetadata: { replaySafe, hadPotentialSideEffects: !replaySafe },
  });
  if (exhausted) {
    input.retryState.textToolCallAttempts = 1;
    input.replayState.hadPotentialSideEffects = true;
  }
  const retries = replaySafe && !exhausted;
  const result = await resolveEmbeddedRunTerminal(input);
  expect(result.action).toBe(retries ? "retry" : "complete");
  expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledTimes(Number(retries));
  if (result.action === "complete") {
    expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
    expect(result.result.payloads?.[0]?.text).toContain("please verify before retrying");
  }
});

it.each([
  { replyDeliveryState: "missing", refusal: false },
  { replyDeliveryState: "delivered", refusal: false },
  { replyDeliveryState: "missing", refusal: true },
] as const)(
  "nudges once, then returns a visible failure instead of successful JSON text (delivery state: $replyDeliveryState, provider refusal: $refusal)",
  async ({ replyDeliveryState, refusal }) => {
    const input = makeTextCallInput();
    input.prepared.replyDeliveryState = replyDeliveryState;
    input.retryState.emptyResponseAttempts = 1;
    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining("call the tool natively"),
    );
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining("as literal text or an example"),
    );
    expect(input.retryState.textToolCallAttempts).toBe(1);

    if (refusal && input.attempt.currentAttemptAssistant) {
      Object.assign(input.attempt.currentAttemptAssistant, {
        diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { provider: "openai" } }],
      });
    }
    const repeated = await resolveEmbeddedRunTerminal(input);
    expectComplete(repeated);
    expect(repeated.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    const failureText =
      "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
    expect(repeated.result.payloads).toEqual([{ text: failureText, isError: true }]);
    if (refusal) {
      expect(repeated.result.meta.error?.message).toBe(
        "The AI model declined to answer. This can happen with ordinary requests, so please try again.",
      );
      expect(repeated.result.meta.error?.notice).toBeUndefined();
    } else {
      expect(repeated.result.meta.error?.notice).toBe(failureText);
    }
  },
);

it("keeps delivery custody while a text call reply is still pending", async () => {
  const input = makeTextCallInput();
  input.prepared.replyDeliveryState = "pending";

  const result = await resolveEmbeddedRunTerminal(input);
  expectComplete(result);
  expect(result.result.meta.error).toBeUndefined();
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
});

it.each([
  { channel: "telegram", prompt: undefined, retry: false },
  { channel: "discord", prompt: undefined, retry: false },
  { channel: "webchat", prompt: "Read notes.txt and return the contents as JSON", retry: true },
])(
  "resolves delivery custody for an already delivered text call on $channel (retry: $retry)",
  async ({ channel, prompt, retry }) => {
    const input = makeTextCallInput({}, toolCallText, {
      messageChannel: channel,
      ...(prompt !== undefined ? { prompt } : {}),
    });
    input.prepared.replyDeliveryState = "delivered";

    const result = await resolveEmbeddedRunTerminal(input);
    if (retry) {
      expect(result).toEqual({ action: "retry" });
      expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
        expect.stringContaining("call the tool natively"),
      );
      return;
    }
    expectComplete(result);
    expect(result.result.meta.error).toBeUndefined();
    expect(result.result.payloads).toEqual([{ text: toolCallText }]);
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  },
);

it("keeps unmarked error diagnostics out of the public host notice", () => {
  const result: EmbeddedAgentRunResult = {
    payloads: [{ text: "private diagnostic", isError: true }],
    meta: { durationMs: 0, error: { kind: "incomplete_turn", message: "private diagnostic" } },
  };
  const terminal = buildRunEntryTerminal({
    result,
    outcome: resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }),
    behavior: { kind: "followup-delivery" },
    runId: "run-1",
    sessionId: "session-1",
    requested: { provider: "openai", model: "gpt-5.6-luna" },
  });
  expect(terminal.metadata).not.toHaveProperty("errorNotice");
  expect(terminal.metadata).not.toHaveProperty("summaryAsTitle");
});

it("keeps a delivered real answer without starting text-call recovery", async () => {
  const text = "Your name is Alex.";
  const input = makeTerminalInput({
    assistant: textAssistant(text, { stopReason: "stop" }),
    attemptOverrides: { assistantTexts: [text] },
    payloadsWithToolMedia: [{ text }],
    replyDeliveryState: "delivered",
    runParams: { messageChannel: "webchat", terminalReplyExpectation: "required" },
  });

  const result = await resolveEmbeddedRunTerminal(input);
  expectComplete(result);
  expect(result.result.meta.error).toBeUndefined();
  expect(result.result.payloads).toEqual([{ text }]);
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
});

it.each([true, false])(
  "does not accept text calls in scheduled runs (replay safe: %s)",
  async (replaySafe) => {
    const input = makeTextCallInput({
      toolMetas: [{ toolName: replaySafe ? "read" : "write", replaySafe, isError: false }],
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
      replayMetadata: { replaySafe, hadPotentialSideEffects: !replaySafe },
    });
    input.runParams.trigger = "cron";
    input.runParams.terminalReplyExpectation = "optional";

    const first = await resolveEmbeddedRunTerminal(input);
    expect(first.action).toBe(replaySafe ? "retry" : "complete");
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledTimes(
      Number(replaySafe),
    );
    const terminal = replaySafe ? await resolveEmbeddedRunTerminal(input) : first;
    expectComplete(terminal);
    expect(terminal.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(terminal.result.payloads?.[0]?.text).toContain("No tool ran for that call");
  },
);

it("rejects a corrective answer that still made no native call", async () => {
  const input = makeTextCallInput();
  input.runParams.terminalReplyExpectation = "optional";
  await resolveEmbeddedRunTerminal(input);
  const recovery = makeTextCallInput({ textToolCallAttempt: false }, "done");
  recovery.runParams.terminalReplyExpectation = "optional";
  recovery.retryState = input.retryState;

  const result = await resolveEmbeddedRunTerminal(recovery);
  expectComplete(result);
  expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it.each(["NO_REPLY", "unrelated read"])(
  "does not settle a pending write with %s",
  async (reply) => {
    const input = makeTextCallInput();
    input.runParams.trigger = "cron";
    input.runParams.terminalReplyExpectation = "optional";
    await resolveEmbeddedRunTerminal(input);
    const recovery = makeTextCallInput(
      {
        textToolCallAttempt: false,
        toolMetas:
          reply === "unrelated read"
            ? [{ toolName: "read", isError: false, replaySafe: true }]
            : [],
      },
      reply === "NO_REPLY" ? reply : "done",
    );
    recovery.runParams.trigger = "cron";
    recovery.runParams.terminalReplyExpectation = "optional";
    recovery.retryState = input.retryState;

    const result = await resolveEmbeddedRunTerminal(recovery);
    expectComplete(result);
    expect(result.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(result.result.payloads?.[0]?.text).toContain("No tool ran for that call");
  },
);

it.each([
  {
    kind: "native tool execution",
    printed: toolCallText,
    printedToolName: "write",
    answer: "Created and read proof.txt: OK",
    toolMetas: [{ toolName: "write", isError: false, replaySafe: false }],
    replayMetadata: { replaySafe: false, hadPotentialSideEffects: true },
  },
  {
    kind: "requested literal example kept as prose",
    printed: '[\n  {"name": "read", "arguments": {"path": "USER.md"}}\n]',
    printedToolName: "read",
    answer:
      'Here is the read-call example you asked for, as JSON only:\n[\n  {"name": "read", "arguments": {"path": "USER.md"}}\n]',
    toolMetas: [],
    replayMetadata: undefined,
  },
])(
  "accepts a real answer after the corrective retry ($kind)",
  async ({ printed, printedToolName, answer, toolMetas, replayMetadata }) => {
    const input = makeTextCallInput({ textToolCallName: printedToolName }, printed);
    await resolveEmbeddedRunTerminal(input);
    const recovery = makeTextCallInput(
      {
        lastAssistant: undefined,
        textToolCallAttempt: false,
        toolMetas,
        ...(replayMetadata ? { replayMetadata } : {}),
      },
      answer,
    );
    recovery.retryState = { ...input.retryState };
    const recovered = await resolveEmbeddedRunTerminal(recovery);
    expectComplete(recovered);
    expect(recovered.result.meta.error).toBeUndefined();
    expect(recovered.result.payloads).toEqual([{ text: answer }]);
  },
);
