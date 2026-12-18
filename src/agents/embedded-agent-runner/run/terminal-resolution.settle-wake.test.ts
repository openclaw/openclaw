import { describe, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { buildEmbeddedRunnerAssistant } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  assistantAttempt,
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profile-success.js")>()),
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

const STATUS = "Check A is done (alpha-ok). B and C are still running, so I'll wait for them.";
const settle = { kind: "inter_session", sourceTool: "subagent_settle" } as const;

type Turn = {
  sessionKey?: string;
  inputProvenance?: { kind: "inter_session"; sourceTool: string } | { kind: "external_user" };
  terminalReplyExpectation?: "required";
};
const optionalSettleWake: Turn = { inputProvenance: settle, sessionKey: "agent:main:main" };
const controls: Array<[string, Turn]> = [
  ["a user turn", { inputProvenance: { kind: "external_user" }, sessionKey: "agent:main:main" }],
  [
    "a settle wake that owes a reply",
    { ...optionalSettleWake, terminalReplyExpectation: "required" },
  ],
  [
    "a subagent requester's settle wake",
    { inputProvenance: settle, sessionKey: "agent:main:subagent:a" },
  ],
  [
    "another completion source",
    {
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce" },
      sessionKey: "agent:main:main",
    },
  ],
];

async function resolve(turn: Turn, attempt: ReturnType<typeof assistantAttempt>) {
  const assistant = attempt.currentAttemptAssistant!;
  const input = makeTerminalInput({ attempt, runParams: { trigger: "user", ...turn } });
  input.prepared = await prepareAttempt({
    runParams: input.runParams,
    admittedRunContext: createTestAdmittedRunContext("run:terminal-resolution"),
    attempt,
    currentAttemptCompletedAssistant: assistant,
    provider: assistant.provider,
    model: assistant.model,
    activeErrorContext: { provider: assistant.provider, model: assistant.model },
    authProfileStore: input.profileFailureStore,
    contextRecoveryState: input.contextRecoveryState,
    terminalState: input.terminalState,
  });
  const resolved = await resolveEmbeddedRunTerminal(input);
  expectComplete(resolved);
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  const payloads = resolved.result.payloads ?? [];
  return {
    texts: payloads.map((payload) => payload.text),
    disposition: resolved.result.meta.terminalReply?.disposition,
    payloads,
    sourceReplyDeliveryState: resolved.result.sourceReplyDeliveryState,
  };
}

function statusThenNoReply() {
  const text = `${STATUS}\n\nNO_REPLY`;
  return assistantAttempt(textAssistant(text, { provider: "anthropic" }), {
    assistantTexts: [text],
    currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
  });
}

function statusThenPendingYield() {
  const call = { type: "toolCall" as const, id: "yield-1", name: "sessions_yield", arguments: {} };
  const assistant = buildEmbeddedRunnerAssistant({
    provider: "anthropic",
    api: "anthropic-messages",
    stopReason: "toolUse",
    content: [{ type: "text", text: STATUS }, call],
  });
  const result = makeTextToolResult(call.id, call.name, '{"status":"already_pending"}', false, 0);
  return assistantAttempt(assistant, {
    assistantTexts: [STATUS],
    toolMetas: [{ toolName: call.name, toolCallId: call.id, terminate: true }],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    messagesSnapshot: [
      { role: "user", content: [{ type: "text", text: "A finished." }], timestamp: 0 },
      assistant,
      result,
    ],
  });
}

describe("optional settle wake terminal reply", () => {
  it("is silent when the reply's last line is NO_REPLY", async () => {
    expect(await resolve(optionalSettleWake, statusThenNoReply())).toMatchObject({
      texts: [],
      disposition: "silent",
    });
  });

  it("is silent when the wake ends at a resuming already_pending yield", async () => {
    expect(await resolve(optionalSettleWake, statusThenPendingYield())).toMatchObject({
      texts: [],
      disposition: "silent",
      sourceReplyDeliveryState: "missing",
    });
  });

  it("keeps a reply that does not end with NO_REPLY", async () => {
    const attempt = assistantAttempt(textAssistant(STATUS, { provider: "anthropic" }), {
      assistantTexts: [STATUS],
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    });
    expect(await resolve(optionalSettleWake, attempt)).toMatchObject({
      texts: [STATUS],
      disposition: "visible",
    });
  });

  it.each(controls)("delivers the text before a final NO_REPLY line in %s", async (_name, turn) => {
    expect(await resolve(turn, statusThenNoReply())).toMatchObject({
      texts: [STATUS],
      disposition: "visible",
    });
  });

  it.each(controls)("keeps narration before a terminating yield in %s", async (_name, turn) => {
    const { texts, payloads, sourceReplyDeliveryState } = await resolve(
      turn,
      statusThenPendingYield(),
    );
    expect(texts).toEqual([STATUS]);
    expect(payloads.some((payload) => payload.isCommentary)).toBe(false);
    // The narration is this turn's answer: its own delivery settles the reply, not the wake.
    expect(sourceReplyDeliveryState).toBe("missing");
  });
});
