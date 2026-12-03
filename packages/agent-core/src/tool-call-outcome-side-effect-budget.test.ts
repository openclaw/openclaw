// Settled occupancy drives budget accounting: reservations convert to a
// completion only for successful executions; failures and pre-execution
// refusals must leave the budget free for the model's legitimate retry
// (#204076 review P2).
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { FinalizedToolCallOutcome } from "./tool-call-outcome.js";
import { finalizeToolCallOutcome } from "./tool-call-outcome.js";
import {
  createSideEffectBudgetState,
  releaseSideEffectReservation,
  reserveSideEffectBudget,
} from "./tool-repeat-guard.js";
import type { AgentLoopConfig, AgentTool, AgentToolCall, AgentToolResult } from "./types.js";

const budgetedTool: AgentTool = {
  name: "send_email",
  label: "send_email",
  description: "Send",
  parameters: Type.Object({}, { additionalProperties: false }),
  sideEffect: true,
  execute: async () => ({ content: [], details: { ok: true } }),
};

function call(id: string): AgentToolCall {
  return { type: "toolCall", id, name: sendName, arguments: {} };
}
const sendName = "send_email";

function outcome(
  toolCall: AgentToolCall,
  result: AgentToolResult<unknown>,
  options: { isError?: boolean; executionStarted?: boolean } = {},
): FinalizedToolCallOutcome {
  // Match FinalizedToolCallOutcome exactly: no extraneous `tool`/`args`
  // fields (the explicit return type enforces excess-property checking in
  // the packages TS lane; Vitest transpilation alone would not) (#204076 P2).
  return {
    toolCall,
    result,
    isError: options.isError ?? false,
    executionStarted: options.executionStarted ?? true,
  };
}

function batch(toolCall: AgentToolCall) {
  const sideEffectBudgetState = createSideEffectBudgetState();
  // The production reservation lives on the batch's reserved-call set; the
  // settle path only converts it to accounting when the call is a member.
  const sideEffectReserved = new Set<AgentToolCall>();
  const reserve = () => {
    if (reserveSideEffectBudget(sideEffectBudgetState, sendName, budgetedTool) !== undefined) {
      sideEffectReserved.add(toolCall);
    }
  };
  return {
    batch: {
      assistantMessage: { role: "assistant" as const, content: [], timestamp: 1 } as never,
      currentContext: { systemPrompt: "", messages: [], tools: [budgetedTool] } as never,
      config: {} as Pick<AgentLoopConfig, "afterToolCall" | "afterToolOutcome">,
      signal: undefined,
      sideEffectBudgetState,
      sideEffectReserved,
      resolved: new Map([[toolCall, { kind: "resolved" as const, tool: budgetedTool }]]),
    },
    reserve,
  };
}

describe("side-effect budget settle accounting", () => {
  it("converts a reserved slot into one completion only on success", async () => {
    const toolCall = call("ok-1");
    const { batch: ctx, reserve } = batch(toolCall);
    reserve();
    expect(ctx.sideEffectBudgetState.pending.get(sendName)).toBe(1);

    await finalizeToolCallOutcome(
      ctx,
      outcome(toolCall, { content: [{ type: "text", text: "sent" }], details: { ok: true } }),
      {},
    );
    expect(ctx.sideEffectBudgetState.counts.get(sendName)).toBe(1);
    expect(ctx.sideEffectBudgetState.pending.size).toBe(0);
  });

  it("releases a reserved slot without spending on self-reported failure (retry stays free)", async () => {
    const toolCall = call("fail-1");
    const { batch: ctx, reserve } = batch(toolCall);
    reserve();

    await finalizeToolCallOutcome(
      ctx,
      outcome(toolCall, { content: [{ type: "text", text: "boom" }], details: { ok: false } }, { isError: true }),
      {},
    );
    expect(ctx.sideEffectBudgetState.counts.size).toBe(0);
    expect(ctx.sideEffectBudgetState.pending.size).toBe(0);
    // The promised retry is still admissible.
    expect(reserveSideEffectBudget(ctx.sideEffectBudgetState, sendName, budgetedTool)).toBe(1);
  });

  it("releases reservations of calls skipped before execution without charging", async () => {
    const toolCall = call("skip-1");
    const { batch: ctx, reserve } = batch(toolCall);
    reserve();

    await finalizeToolCallOutcome(
      ctx,
      outcome(
        toolCall,
        { content: [{ type: "text", text: "skipped" }], details: { status: "skipped" } },
        { isError: true, executionStarted: false },
      ),
      {},
    );
    expect(ctx.sideEffectBudgetState.counts.size).toBe(0);
    expect(reserveSideEffectBudget(ctx.sideEffectBudgetState, sendName, budgetedTool)).toBe(1);
  });

  it("a reservation released at settlement then again externally cannot go negative", async () => {
    const toolCall = call("idem-1");
    const { batch: ctx, reserve } = batch(toolCall);
    reserve();
    await finalizeToolCallOutcome(
      ctx,
      outcome(toolCall, { content: [{ type: "text", text: "sent" }], details: { ok: true } }),
      {},
    );
    releaseSideEffectReservation(ctx.sideEffectBudgetState, sendName);
    expect(ctx.sideEffectBudgetState.pending.get(sendName) ?? 0).toBe(0);
    // Completion charge stands; further admissions refuse at the cap of one.
    expect(reserveSideEffectBudget(ctx.sideEffectBudgetState, sendName, budgetedTool)).toBeUndefined();
  });
});
