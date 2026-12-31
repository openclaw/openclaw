import { describe, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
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
const helperResult = {
  kind: "internal_system",
  sourceTool: "exec",
  sourceRole: "subagent",
} as const;

type Turn = {
  sessionKey?: string;
  inputProvenance?: InputProvenance;
  terminalReplyExpectation?: "required";
};
const optionalResultTurn: Turn = { inputProvenance: helperResult, sessionKey: "agent:main:main" };
const controls: Array<[string, Turn]> = [
  ["a user turn", { inputProvenance: { kind: "external_user" }, sessionKey: "agent:main:main" }],
  [
    "a helper's result that needs an answer",
    { ...optionalResultTurn, terminalReplyExpectation: "required" },
  ],
  [
    "a result for a parent that is a helper itself",
    { inputProvenance: helperResult, sessionKey: "agent:main:subagent:a" },
  ],
  [
    "another completion source",
    {
      inputProvenance: { kind: "internal_system", sourceTool: "exec" },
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
    intentionalTerminalCompletion: resolved.result.meta.intentionalTerminalCompletion,
    payloads,
  };
}

function statusThenNoReply() {
  const text = `${STATUS}\n\nNO_REPLY`;
  return assistantAttempt(textAssistant(text, { provider: "anthropic" }), {
    assistantTexts: [text],
    currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
  });
}

const armedYield = {
  status: "already_pending",
  pendingChildren: [{ state: "running", wakeArmed: true }],
};

function statusThenYield(
  details = armedYield,
  options?: { finalMessage: true; yieldEnds: boolean },
) {
  const call = { type: "toolCall" as const, id: "yield-1", name: "sessions_yield", arguments: {} };
  const finalMessage = {
    type: "toolCall" as const,
    id: "message-1",
    name: "message",
    arguments: { action: "send", message: STATUS, final: true },
  };
  const calls = options?.finalMessage ? [call, finalMessage] : [call];
  const assistant = buildEmbeddedRunnerAssistant({
    provider: "anthropic",
    api: "anthropic-messages",
    stopReason: "toolUse",
    content: [{ type: "text", text: STATUS }, ...calls],
  });
  return assistantAttempt(assistant, {
    assistantTexts: [STATUS],
    toolMetas: calls.map(({ id, name }) => ({
      toolName: name,
      toolCallId: id,
      terminate: id !== call.id || (options?.yieldEnds ?? true),
    })),
    itemLifecycle: { startedCount: calls.length, completedCount: calls.length, activeCount: 0 },
    messagesSnapshot: [
      { role: "user", content: [{ type: "text", text: "A finished." }], timestamp: 0 },
      assistant,
      { ...makeTextToolResult(call.id, call.name, JSON.stringify(details), false, 0), details },
      ...(options?.finalMessage
        ? [makeTextToolResult(finalMessage.id, finalMessage.name, '{"status":"sent"}', false, 0)]
        : []),
    ],
  });
}

describe("reply to a helper's result that needs no answer", () => {
  it("is silent when the reply's last line is NO_REPLY", async () => {
    expect(await resolve(optionalResultTurn, statusThenNoReply())).toMatchObject({
      texts: [],
      disposition: "silent",
    });
  });

  it("is silent when the turn ends at a resuming already_pending yield", async () => {
    expect(await resolve(optionalResultTurn, statusThenYield())).toMatchObject({
      texts: [],
      disposition: "silent",
      intentionalTerminalCompletion: "tool-batch",
    });
  });

  it.each([
    [false, undefined],
    [true, "tool-batch"],
  ] as const)(
    "keeps a final message after a yield with no wake (yield terminal=%s)",
    async (yieldEnds, completion) => {
      const attempt = statusThenYield(
        { status: "nothing_pending", pendingChildren: [] },
        { finalMessage: true, yieldEnds },
      );
      expect(await resolve(optionalResultTurn, attempt)).toMatchObject({
        texts: [STATUS],
        disposition: "visible",
        intentionalTerminalCompletion: completion,
      });
    },
  );

  it("keeps a reply that does not end with NO_REPLY", async () => {
    const attempt = assistantAttempt(textAssistant(STATUS, { provider: "anthropic" }), {
      assistantTexts: [STATUS],
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    });
    expect(await resolve(optionalResultTurn, attempt)).toMatchObject({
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
    const { texts, payloads, intentionalTerminalCompletion } = await resolve(
      turn,
      statusThenYield(),
    );
    expect(texts).toEqual([STATUS]);
    expect(intentionalTerminalCompletion).toBe("pending-yield");
    expect(payloads.some((payload) => payload.isCommentary)).toBe(false);
  });
});
