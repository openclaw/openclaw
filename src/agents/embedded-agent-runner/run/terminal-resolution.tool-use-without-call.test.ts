import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildEmbeddedRunnerAssistant } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  textAssistant,
  assistantAttempt,
  expectComplete,
  makeTerminalInput,
  type TerminalInput,
} from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

const PSEUDO_TOOL_CALL_TEXT =
  'exec\n<invoke name="read">\n<parameter name="path">~/skills/example/SKILL.md</parameter>\n</invoke>';

function toolUseStopWithoutCall(
  assistant = buildEmbeddedRunnerAssistant({
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5",
    stopReason: "toolUse",
    content: [
      { type: "thinking", thinking: "Load the skill first.", thinkingSignature: "sig_pseudo_call" },
      { type: "text", text: PSEUDO_TOOL_CALL_TEXT },
    ],
  }),
  sessionKey = "session:tool-use-without-call",
) {
  const text = assistant.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const attempt = assistantAttempt(assistant, {
    assistantTexts: text,
    currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
  });
  return {
    attempt,
    attemptAssistant: assistant,
    payloadsWithToolMedia: buildEmbeddedRunPayloads({
      assistantTexts: attempt.assistantTexts,
      lastAssistant: assistant,
      currentAssistant: assistant,
      sessionKey,
    }),
  } satisfies Partial<TerminalInput>;
}

describe("terminal resolution for a tool-use stop without a tool call", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports an empty tool-use stop as a failed optional cron turn", async () => {
    const input = makeTerminalInput({
      ...toolUseStopWithoutCall(textAssistant("", { stopReason: "toolUse", content: [] })),
      runParams: { terminalReplyExpectation: "optional" },
    });

    let resolved = await resolveEmbeddedRunTerminal(input);
    if (resolved.action === "retry") {
      resolved = await resolveEmbeddedRunTerminal(input);
    }
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(resolved.result.meta.stopReason).toBe("error");
  });

  it("fails an optional turn when a call-less final stop follows completed reads", async () => {
    const turn = toolUseStopWithoutCall(textAssistant("", { stopReason: "toolUse", content: [] }));
    turn.attempt.toolMetas = [{ toolName: "read", replaySafe: true }];
    turn.attempt.itemLifecycle = { startedCount: 1, completedCount: 1, activeCount: 0 };
    const input = makeTerminalInput({
      ...turn,
      runParams: { terminalReplyExpectation: "optional" },
    });

    let resolved = await resolveEmbeddedRunTerminal(input);
    if (resolved.action === "retry") {
      resolved = await resolveEmbeddedRunTerminal(input);
    }
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(resolved.result.meta.stopReason).toBe("error");
  });

  it.each([
    { reply: "", failed: true },
    { reply: "Done.", failed: false },
    { reply: "NO_REPLY", failed: false },
  ])("resolves a call-less tool-use stop followed by %j", async ({ reply, failed }) => {
    const first = makeTerminalInput({
      ...toolUseStopWithoutCall(textAssistant("", { stopReason: "toolUse", content: [] })),
      runParams: { terminalReplyExpectation: "optional" },
    });
    expect(await resolveEmbeddedRunTerminal(first)).toEqual({ action: "retry" });

    const continuation = makeTerminalInput({
      assistant: textAssistant(reply, { stopReason: "stop" }),
      retryState: first.retryState,
      runParams: { terminalReplyExpectation: "optional" },
    });
    const resolved = await resolveEmbeddedRunTerminal(continuation);
    expectComplete(resolved);
    if (failed) {
      expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
      expect(resolved.result.meta.stopReason).toBe("error");
    } else {
      expect(resolved.result.meta.error).toBeUndefined();
    }
  });

  it("keeps a call-less tool-use heartbeat acknowledgement eligible for recovery in a required group turn", async () => {
    const text = "HEARTBEAT_OK";
    const input = makeTerminalInput({
      assistant: textAssistant(text, { stopReason: "toolUse" }),
      attemptOverrides: {
        assistantTexts: [text],
        currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      },
      payloadsWithToolMedia: [{ text }],
      payloadsForVisibleCompletion: [],
      finalAssistantRawText: text,
      finalAssistantVisibleText: text,
      runParams: {
        chatType: "group",
        terminalReplyExpectation: "required",
        trigger: "user",
        inputProvenance: { kind: "external_user" },
      },
    });

    expect(await resolveEmbeddedRunTerminal(input)).toEqual({ action: "retry" });
    expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledOnce();

    const resolved = await resolveEmbeddedRunTerminal(input);
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({ kind: "incomplete_turn" });
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "empty" });
  });

  it.each(["pseudo", "toolUse", "length"] as const)("recovers %s", async (kind) => {
    const pseudo = kind === "pseudo";
    const sessionKey = "agent:main:telegram:direct:user";
    const turn = pseudo
      ? {
          ...toolUseStopWithoutCall(),
          activeErrorContext: { provider: "anthropic", model: "claude-sonnet-5" },
          modelApi: "anthropic-messages",
        }
      : {
          ...toolUseStopWithoutCall(textAssistant("NO_REPLY", { stopReason: kind }), sessionKey),
          runParams: { messageChannel: "telegram", sessionKey },
        };
    if (pseudo) {
      expect(turn.payloadsWithToolMedia).toEqual([expect.objectContaining({ text: "exec" })]);
    }
    const input = makeTerminalInput(turn);
    let resolved = await resolveEmbeddedRunTerminal(input);
    if (kind !== "length") {
      expect(resolved).toEqual({ action: "retry" });
      expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledOnce();
      resolved = await resolveEmbeddedRunTerminal(input);
    }
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      ...(pseudo ? { fallbackSafe: true } : {}),
    });
    if (!pseudo) {
      expect(resolved.result.meta.stopReason).toBe("error");
      expect(resolved.result.sourceReplyDeliveryState).toBe("missing");
    }
    if (kind !== "length") {
      expect(resolved.result.meta.terminalReply).toEqual({ disposition: "empty" });
      expect(resolved.result.payloads).toBeUndefined();
    } else {
      expect(resolved.result.meta.terminalReply?.disposition).toBe("visible");
      expect(resolved.result.payloads).toEqual([
        expect.objectContaining({ text: expect.any(String), isError: true }),
      ]);
      expect(resolved.result.payloads?.[0]?.text).not.toBe("NO_REPLY");
    }
  });
});
