import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { buildReplyPayloads } from "../../../auto-reply/reply/agent-runner-payloads.js";
import { createReplyTurnLedger } from "../../../auto-reply/reply/dispatch-from-config.turn-ledger.js";
import { createReplyDispatcher } from "../../../auto-reply/reply/reply-dispatcher.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../../../infra/outbound/deliver-types.js";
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
function makeTextCallInput(overrides: AttemptOverrides = {}, text = toolCallText) {
  return makeTerminalInput({
    assistant: textAssistant(text, { stopReason: "stop" }),
    attemptOverrides: {
      assistantTexts: [text],
      textToolCallAttempt: true,
      textToolCallName: overrides.textToolCallAttempt === false ? undefined : "write",
      ...overrides,
    },
    payloadsWithToolMedia: [{ text }],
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

it("nudges once, then returns a visible failure instead of successful JSON text", async () => {
  const input = makeTextCallInput();
  input.retryState.emptyResponseAttempts = 1;
  await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
  expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
    expect.stringContaining("call the tool natively"),
  );
  expect(input.retryState.textToolCallAttempts).toBe(1);

  const repeated = await resolveEmbeddedRunTerminal(input);
  expectComplete(repeated);
  expect(repeated.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
  const failureText =
    "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
  expect(repeated.result.payloads).toEqual([{ text: failureText, isError: true }]);

  const answerText = "The command failed with exit code 2. Correct the input path before retrying.";
  const answered = await resolveEmbeddedRunTerminal(
    makeTextCallInput(
      {
        textToolCallAttempt: false,
        lastToolError: { toolName: "exec", error: "Command exited with code 2" },
      },
      answerText,
    ),
  );
  expectComplete(answered);
  expect(answered.result.meta.error).toBeUndefined();

  for (const [result, isAnswer] of [
    [repeated.result, false],
    [answered.result, true],
  ] as const) {
    const { replyPayloads } = await buildReplyPayloads({
      payloads: result.payloads ?? [],
      blockStreamingEnabled: false,
      blockReplyPipeline: null,
      replyToMode: "off",
    });
    expect(replyPayloads).toHaveLength(1);
    expect(replyPayloads[0]).toMatchObject(
      isAnswer ? { text: answerText } : { text: failureText, isError: true },
    );
    expect(replyPayloads[0]?.isError === true).toBe(!isAnswer);
    for (const outcome of ["delivered", "pending", "ambiguous", "recovery-owned"] as const) {
      const release = createDeferred();
      const deliver = vi.fn(async () => {
        await release.promise;
        if (outcome === "recovery-owned") {
          const error = new OutboundDeliveryError("retained for recovery", {
            cause: new PlatformMessageNotDispatchedError("offline", {
              cause: new Error("offline"),
            }),
          });
          error.queueCustody = "held";
          throw error;
        }
        return outcome === "pending"
          ? { visibleReplySent: false, suppression: { reason: "adapter_returned_no_identity" } }
          : outcome === "ambiguous"
            ? { visibleReplySent: true, ambiguous: true }
            : undefined;
      });
      const dispatcher = createReplyDispatcher({ deliver });
      const onTerminalDelivered = vi.fn();
      const ledger = createReplyTurnLedger(dispatcher, { onTerminalDelivered });
      try {
        expect(ledger.sendQueued("final", replyPayloads[0]!).queued).toBe(true);
        expect(ledger.resolveTerminalDelivery()).toBe("pending");
        expect(onTerminalDelivered).not.toHaveBeenCalled();
        release.resolve();
        expect(await ledger.settleQueued()).toBe("settled");
        expect(deliver).toHaveBeenCalledOnce();
        const delivery = outcome === "delivered" ? "delivered" : "pending";
        expect(ledger.resolveTerminalDelivery()).toBe(delivery);
        expect(onTerminalDelivered).toHaveBeenCalledTimes(
          isAnswer && outcome === "delivered" ? 1 : 0,
        );
        expect(ledger.canAttemptFallback()).toBe(false);
      } finally {
        release.resolve();
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      }
    }
  }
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

it("accepts a real answer after the corrective retry", async () => {
  const input = makeTextCallInput();
  await resolveEmbeddedRunTerminal(input);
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
  recovery.retryState = { ...input.retryState };
  const recovered = await resolveEmbeddedRunTerminal(recovery);
  expectComplete(recovered);
  expect(recovered.result.meta.error).toBeUndefined();
  expect(recovered.result.payloads).toEqual([{ text: answer }]);
});
