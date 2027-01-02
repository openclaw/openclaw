import { expect, it, vi } from "vitest";
import { resolveDeferredLifecycleTerminal } from "../../../auto-reply/reply/agent-lifecycle-terminal.js";
import { applyAssistantDeliveryDirectives } from "../../../config/sessions/transcript-assistant-delivery.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import { isSilentAssistantTranscriptMessage } from "../../../shared/chat-message-content.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../../shared/provider-refusal-notice.test-support.js";
import {
  stripInlineDirectiveTagsForDelivery,
  stripInlineDirectiveTagsForDisplay,
} from "../../../utils/directive-tags-batch.js";
import { renderStorageFailureSummary } from "../../failover/assistant-request-failure-copy.js";
import { AgentHarnessPreflightError } from "../../harness/errors.js";
import {
  DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG,
  DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG,
  wrapDeliveredTextToolCallTranscriptPreparer,
} from "./incomplete-turn-recovery.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  assistantAttempt,
  emptyAssistant,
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

it.each(["missing", "delivered"] as const)(
  "nudges once, then returns a visible failure instead of successful JSON text (delivery: %s)",
  async (replyDeliveryState) => {
    const input = makeTextCallInput();
    input.prepared.replyDeliveryState = replyDeliveryState;
    input.retryState.emptyResponseAttempts = 1;
    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining("call the tool natively"),
    );
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalledWith(
      expect.stringContaining("NO_REPLY"),
    );
    expect(input.retryState.textToolCallAttempts).toBe(1);

    const repeated = await resolveEmbeddedRunTerminal(input);
    expectComplete(repeated);
    const failureText =
      "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
    expect(repeated.result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      message: failureText,
      notice: failureText,
    });
    expect(repeated.result.payloads).toEqual([{ text: failureText, isError: true }]);
    const deferred = resolveDeferredLifecycleTerminal(
      repeated.result,
      undefined,
      repeated.result.payloads?.[0]?.text,
    );
    expect(deferred).toMatchObject({
      error: failureText,
      metadata: { errorNotice: failureText, summaryAsTitle: true },
    });
  },
);

it("keeps delivery custody while a webchat text call reply is still pending", async () => {
  const input = makeTextCallInput();
  input.prepared.replyDeliveryState = "pending";

  const result = await resolveEmbeddedRunTerminal(input);
  expectComplete(result);
  expect(result.result.meta.error).toBeUndefined();
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
});

it.each(["telegram", "discord"] as const)(
  "keeps delivery custody for an already delivered text call on %s",
  async (channel) => {
    const input = makeTextCallInput({}, toolCallText, { messageChannel: channel });
    input.prepared.replyDeliveryState = "delivered";

    const result = await resolveEmbeddedRunTerminal(input);
    expectComplete(result);
    expect(result.result.meta.error).toBeUndefined();
    expect(result.result.payloads).toEqual([{ text: toolCallText }]);
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  },
);

it("keeps a delivered real answer on webchat without starting text-call recovery", async () => {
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

it.each([
  { label: "bare directive", reply: DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG },
  {
    label: "final-tagged directive",
    reply: `<final>${DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG}</final>`,
  },
])(
  "preserves a delivered webchat literal example silently when continuation confirms with $label",
  async ({ reply }) => {
    const first = makeTextCallInput({}, toolCallText, { messageChannel: "webchat" });
    first.prepared.replyDeliveryState = "delivered";

    await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });
    expect(first.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Only call the tool natively"),
    );
    expect(first.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining(DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG),
    );
    expect(first.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      expect.stringContaining(DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG),
    );
    expect(first.retryState.textToolCallAttempts).toBe(1);
    expect(first.retryState.pendingTextToolCallName).toBe("write");
    expect(first.retryState.allowLiteralTextToolCallConfirmation).toBe(true);

    const second = makeTerminalInput({
      assistant: textAssistant(reply, { stopReason: "stop" }),
      attemptOverrides: {
        assistantTexts: [reply],
        textToolCallAttempt: false,
        toolMetas: [],
      },
      payloadsWithToolMedia: [{ text: reply }],
      replyDeliveryState: "missing",
      runParams: { messageChannel: "webchat", terminalReplyExpectation: "required" },
      retryState: { ...first.retryState },
    });

    const resolved = await resolveEmbeddedRunTerminal(second);
    expectComplete(resolved);
    expect(resolved.result.meta.error).toBeUndefined();
    expect(resolved.result.payloads).toBeUndefined();
    expect(resolved.result.meta.finalAssistantVisibleText).toBeUndefined();
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "silent" });
    expect(second.retryState.pendingTextToolCallName).toBeUndefined();
    expect(second.retryState.allowLiteralTextToolCallConfirmation).toBeUndefined();

    const preparer = wrapDeliveredTextToolCallTranscriptPreparer();
    const persisted = preparer(textAssistant(reply, { stopReason: "stop" }), reply);
    expect(persisted).toMatchObject({ display: false });
    expect(isSilentAssistantTranscriptMessage(persisted)).toBe(true);
  },
);

it("keeps ordinary wiki-link text and pre-upgrade transcripts untouched outside corrective attempts", () => {
  const wikiLinkText = `See ${DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG} for details.`;
  expect(stripInlineDirectiveTagsForDisplay(wikiLinkText).text).toBe(wikiLinkText);
  expect(stripInlineDirectiveTagsForDelivery(wikiLinkText).text).toBe(wikiLinkText);

  const ordinaryMessage = textAssistant(wikiLinkText, { stopReason: "stop" });
  const preparedOrdinary = applyAssistantDeliveryDirectives(ordinaryMessage);
  expect(preparedOrdinary.content).toEqual([{ type: "text", text: wikiLinkText }]);
  expect(isSilentAssistantTranscriptMessage(preparedOrdinary)).toBe(false);

  const preUpgradeBareMessage = textAssistant(DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG, {
    stopReason: "stop",
  });
  expect(isSilentAssistantTranscriptMessage(preUpgradeBareMessage)).toBe(false);

  const preparer = wrapDeliveredTextToolCallTranscriptPreparer();
  expect(
    preparer(textAssistant(wikiLinkText, { stopReason: "stop" }), wikiLinkText),
  ).not.toHaveProperty("display", false);
  expect(
    preparer(
      textAssistant(DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG, { stopReason: "stop" }),
      DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG,
    ),
  ).toMatchObject({ display: false });
});

it.each([
  {
    name: "only NO_REPLY (silence never clears a pending failure)",
    reply: "NO_REPLY",
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "tool-free no_tool_needed outcome on a closing turn",
    reply: DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG,
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "prose restating the printed call",
    reply: `I couldn't save the report.\n${toolCallText}`,
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "literal directive mixed with extra prose",
    reply: `${DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG} here is the example`,
    toolMetas: [] as Array<{ toolName: string; isError: boolean; replaySafe: boolean }>,
  },
  {
    name: "NO_REPLY after running an unrelated tool",
    reply: "NO_REPLY",
    toolMetas: [{ toolName: "read", isError: false, replaySafe: true }],
  },
  {
    name: "literal directive after running an unrelated tool",
    reply: DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG,
    toolMetas: [{ toolName: "read", isError: false, replaySafe: true }],
  },
])("still fails a delivered webchat continuation on $name", async ({ reply, toolMetas }) => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const second = makeTerminalInput({
    assistant: textAssistant(reply, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [reply],
      textToolCallAttempt: false,
      toolMetas,
    },
    payloadsWithToolMedia: reply === "NO_REPLY" ? [] : [{ text: reply }],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat", terminalReplyExpectation: "required" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(resolved.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it.each([
  "NO_REPLY",
  DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG,
  DELIVERED_TEXT_TOOL_CALL_NO_TOOL_NEEDED_TAG,
])("never lets %s settle a scheduled cron run", async (reply) => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  first.runParams.trigger = "cron";
  first.runParams.terminalReplyExpectation = "optional";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });
  expect(first.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalledWith(
    expect.stringContaining(DELIVERED_TEXT_TOOL_CALL_LITERAL_EXAMPLE_TAG),
  );
  expect(first.retryState.allowLiteralTextToolCallConfirmation).toBeUndefined();

  const second = makeTerminalInput({
    assistant: textAssistant(reply, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [reply],
      textToolCallAttempt: false,
      toolMetas: [],
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "delivered",
    runParams: {
      messageChannel: "webchat",
      trigger: "cron",
      terminalReplyExpectation: "optional",
    },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  expect(resolved.result.payloads?.[0]?.text).toContain("No tool ran for that call");
});

it("preserves a structured provider refusal when the corrective attempt refuses", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const refusalAssistant = emptyAssistant({
    provider: "openai",
    api: "openai-responses",
    model: "gpt-5.6-luna",
    stopReason: "error",
    errorMessage: "Provider refused request",
    diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { provider: "openai" } }],
  });
  const second = makeTerminalInput({
    assistant: refusalAssistant,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: PROVIDER_REFUSAL_NOTICE,
  });
  expect(resolved.result.meta.error?.notice).toBeUndefined();
  expect(resolved.result.payloads).toEqual([{ text: PROVIDER_REFUSAL_NOTICE, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: PROVIDER_REFUSAL_NOTICE });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(PROVIDER_REFUSAL_NOTICE);
  expect(deferred.metadata).not.toHaveProperty("errorNotice");
});

it("preserves a storage failure when a text-call corrective retry fails", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const storageError = Object.assign(new Error("SQLITE_FULL: database or disk is full"), {
    code: "SQLITE_FULL",
  });
  const expectedStorageSummary = renderStorageFailureSummary(
    classifyGatewayStorageFailure(storageError),
  );
  expect(expectedStorageSummary).toBeDefined();

  const second = makeTerminalInput({
    assistant: undefined,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
      terminal: { kind: "failed", error: storageError, source: "prompt" },
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: expectedStorageSummary,
    notice: expectedStorageSummary,
  });
  expect(resolved.result.payloads).toEqual([{ text: expectedStorageSummary, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: expectedStorageSummary });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(expectedStorageSummary);
  expect(deferred.metadata).not.toHaveProperty("summaryAsTitle");

  const third = makeTerminalInput({
    assistant: textAssistant("", {
      stopReason: "error",
      errorMessage: "database or disk is full",
    }),
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });
  const resolvedFromAssistant = await resolveEmbeddedRunTerminal(third);
  expectComplete(resolvedFromAssistant);
  expect(resolvedFromAssistant.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    message: expectedStorageSummary,
    notice: expectedStorageSummary,
  });
});

it("preserves a harness preflight failure when a text-call corrective retry fails", async () => {
  const first = makeTextCallInput();
  first.prepared.replyDeliveryState = "delivered";
  await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

  const userMessage =
    "Fixture ACP could not complete this turn because permission was not granted.";
  const preflightError = new AgentHarnessPreflightError("403 permission denied", { userMessage });
  const second = makeTerminalInput({
    assistant: undefined,
    attemptOverrides: {
      assistantTexts: [],
      textToolCallAttempt: false,
      terminal: { kind: "failed", error: preflightError, source: "prompt" },
    },
    payloadsWithToolMedia: [],
    replyDeliveryState: "missing",
    runParams: { messageChannel: "webchat" },
    retryState: { ...first.retryState },
  });

  const resolved = await resolveEmbeddedRunTerminal(second);
  expectComplete(resolved);
  expect(resolved.result.meta.error).toMatchObject({
    kind: "incomplete_turn",
    notice: userMessage,
  });
  expect(resolved.result.payloads).toEqual([{ text: userMessage, isError: true }]);
  expect(resolved.result.meta.terminalReply).toMatchObject({ text: userMessage });
  const deferred = resolveDeferredLifecycleTerminal(
    resolved.result,
    undefined,
    resolved.result.payloads?.[0]?.text,
  );
  expect(deferred.error).toBe(userMessage);
  expect(deferred.metadata).not.toHaveProperty("summaryAsTitle");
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

it.each(["missing", "delivered"] as const)(
  "accepts a real answer after the corrective retry (delivery: %s)",
  async (replyDeliveryState) => {
    const input = makeTextCallInput();
    input.prepared.replyDeliveryState = replyDeliveryState;
    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    const answer = "Created and read proof.txt: OK";
    const recovery = makeTextCallInput(
      {
        lastAssistant: undefined,
        textToolCallAttempt: false,
        toolMetas: [{ toolName: "write", isError: false, replaySafe: false }],
        replayMetadata: { replaySafe: false, hadPotentialSideEffects: true },
      },
      answer,
    );
    recovery.prepared.replyDeliveryState = replyDeliveryState;
    recovery.retryState = { ...input.retryState };
    const recovered = await resolveEmbeddedRunTerminal(recovery);
    expectComplete(recovered);
    expect(recovered.result.meta.error).toBeUndefined();
    expect(recovered.result.payloads).toEqual([{ text: answer }]);
  },
);
