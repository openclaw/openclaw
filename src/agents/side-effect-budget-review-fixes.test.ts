import { describe, expect, it } from "vitest";
import { Agent } from "../../packages/agent-core/src/agent.js";
import {
  createSideEffectBudgetState,
  observeSideEffectBudget,
  releaseSideEffectReservation,
  reserveSideEffectBudget,
} from "../../packages/agent-core/src/tool-repeat-guard.js";

// Regression coverage for the 2026-11-30 ClawSweeper re-review of head 418c98c:
// catalog reservation cleanup, direct-tool manifest enrollment, and worker
// shared budget state (#204076).

const budgeted = (sideEffect: true | number) => ({ sideEffect }) as never;

describe("shared-budget admission accounting", () => {
  it("refuses the second concurrent admission against a declared cap of one", () => {
    const state = createSideEffectBudgetState();
    const tool = budgeted(true);
    expect(reserveSideEffectBudget(state, "send_email", tool)).toBe(1);
    expect(reserveSideEffectBudget(state, "send_email", tool)).toBeUndefined();
    expect(observeSideEffectBudget(state, { type: "toolCall", id: "t2", name: "send_email", arguments: {} }, tool)).toMatchObject({
      kind: "stop",
    });
  });

  it("numeric caps admit concurrent calls only up to the declared capacity", () => {
    const state = createSideEffectBudgetState();
    const tool = budgeted(2);
    expect(reserveSideEffectBudget(state, "publish_comment", tool)).toBe(1);
    expect(reserveSideEffectBudget(state, "publish_comment", tool)).toBe(2);
    expect(reserveSideEffectBudget(state, "publish_comment", tool)).toBeUndefined();
  });

  it("a released slot is reclaimable and repeated release settles at zero", () => {
    const state = createSideEffectBudgetState();
    const tool = budgeted(true);
    reserveSideEffectBudget(state, "send_email", tool);
    releaseSideEffectReservation(state, "send_email");
    // A double release (validation-refusal + finally regression) must never strand.
    releaseSideEffectReservation(state, "send_email");
    expect(state.pending.get("send_email") ?? 0).toBe(0);
    expect(reserveSideEffectBudget(state, "send_email", tool)).toBe(1);
  });

  it("non-enrolled tools are never reserved, counted, or refused", () => {
    const state = createSideEffectBudgetState();
    // A sideEffecting-only hint (durable-mutation ownership) is NOT budget enrollment.
    expect(reserveSideEffectBudget(state, "memory_search", { sideEffecting: true } as never)).toBeUndefined();
    expect(
      observeSideEffectBudget(state, { type: "toolCall", id: "t1", name: "memory_search", arguments: {} }, { sideEffecting: true } as never),
    ).toBeUndefined();
    expect(state.pending.size).toBe(0);
    expect(state.counts.size).toBe(0);
  });

  it("one shared map coordinates both consumers (agent loop reserves, catalog reads)", () => {
    const state = createSideEffectBudgetState();
    const tool = budgeted(true);
    reserveSideEffectBudget(state, "dispatch_target", tool);
    // Catalog admission computes occupancy from the same map object.
    const occupancy =
      (state.counts.get("dispatch_target") ?? 0) + (state.pending.get("dispatch_target") ?? 0);
    expect(occupancy).toBe(1);
    expect(observeSideEffectBudget(state, { type: "toolCall", id: "c2", name: "dispatch_target", arguments: {} }, tool)).toMatchObject({
      kind: "stop",
    });
  });

  it("released-without-success keeps the budget free for a legitimate retry", () => {
    const state = createSideEffectBudgetState();
    const tool = budgeted(true);
    reserveSideEffectBudget(state, "send_email", tool);
    releaseSideEffectReservation(state, "send_email"); // failed call: no completion spend
    expect(state.counts.size).toBe(0);
    expect(reserveSideEffectBudget(state, "send_email", tool)).toBe(1);
  });
});

describe("worker shared-state adoption contract", () => {
  it("an Agent adopts the host map and reset() mutates it in place, keeping one identity", async () => {
    // The worker session (sessions/sdk createAgentSession) and the Tool Search
    // catalog receive the SAME map created at the run boundary. This pins both
    // halves of that contract: adoption and identity-stable reset (#204076).
    const hostMap = createSideEffectBudgetState();
    reserveSideEffectBudget(hostMap, "lobster", budgeted(true));
    (hostMap.counts as Map<string, number>).set("lobster", 1);

    const agent = new Agent({
      sideEffectBudgetState: hostMap,
      streamFn: (async () => {}) as never,
      initialState: { systemPrompt: "", model: null as never, thinkingLevel: "off" as never },
    });

    // Adopted by identity, not copied.
    expect(agent.getSideEffectBudgetState()).toBe(hostMap);
    expect(agent.getSideEffectBudgetState().counts.get("lobster")).toBe(1);

    agent.reset();

    // Reset must clear counters but never replace the object, or the catalog
    // consumer would keep reading a stale map.
    expect(agent.getSideEffectBudgetState()).toBe(hostMap);
    expect(hostMap.counts.size).toBe(0);
    expect(hostMap.pending.size).toBe(0);
  });
});
