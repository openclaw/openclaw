// #204076 revision-7 P1 regression: accepted-input budget accounting keys off the
// admitted human input, not merely off "a user-role message appeared".
//
// The unsettled-tail recovery path (session-prompt-state.continueTranscript ->
// activateInternalPrompt) re-sends a model-only CONTINUATION_PROMPT through the
// host session prompt. That produces a fresh user-role message in the loop's
// input batch. Refilling the tool-repeat and side-effect windows for it lets an
// already-paid-for side effect (e.g. one Lobster dispatch) execute again without
// any new user input. Marking such submissions with llm-core's existing
// `synthetic` admission fact keeps the budget windows pinned to the human turn.
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AgentEventSink } from "./agent-stream-response.js";
import { commitInputMessages } from "./agent-loop-steering.js";
import {
  createSideEffectBudgetState,
  resetSideEffectBudgetState,
  reserveSideEffectBudget,
} from "./tool-repeat-guard.js";
import { resetToolRepeatState } from "./tool-repeat-guard.js";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool } from "./types.js";

const sendTool: AgentTool = {
  name: "send_email",
  label: "send_email",
  description: "Send",
  parameters: Type.Object({}, { additionalProperties: false }),
  sideEffect: true,
  execute: async () => ({ content: [], details: { ok: true } }),
};

function userMessage(
  text: string,
  extras: Record<string, unknown> = {},
): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
    ...extras,
  } as AgentMessage;
}

async function commit(message: AgentMessage) {
  const repeatState = { key: "send_email|{}", count: 2 };
  const budgetState = createSideEffectBudgetState();
  // Charge one completed effect for the human input that is still running.
  reserveSideEffectBudget(budgetState, sendTool.name, sendTool);
  resetSideEffectBudgetState(budgetState);
  budgetState.counts.set(sendTool.name, 1);

  const context: AgentContext = { systemPrompt: "", messages: [], tools: [sendTool] };
  const emit: AgentEventSink = async () => {};
  await commitInputMessages([message], context, {} as AgentLoopConfig, emit, [], () => {
    resetToolRepeatState(repeatState);
    resetSideEffectBudgetState(budgetState);
  });
  return { repeatState, budgetState };
}

describe("accepted-input budget refill against prompt admission", () => {
  it("refills repeat and side-effect windows for a genuine user message", async () => {
    const { repeatState, budgetState } = await commit(userMessage("do the thing"));
    expect(repeatState.count).toBe(0);
    expect(budgetState.counts.get(sendTool.name)).toBeUndefined();
  });

  it("does NOT refill budgets for a synthetic internal continuation message", async () => {
    const { repeatState, budgetState } = await commit(
      userMessage("[internal continuation]", { synthetic: true }),
    );
    // The completed effect must still be charged and the repeat streak retained:
    // no new human input arrived, so nothing was re-earned.
    expect(repeatState.count).toBe(2);
    expect(budgetState.counts.get(sendTool.name)).toBe(1);
  });
});
