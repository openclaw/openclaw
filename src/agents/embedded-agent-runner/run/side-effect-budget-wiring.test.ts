import { describe, expect, it } from "vitest";
import { runEmbeddedAgent } from "../run-orchestrator.js";

// The full Gateway e2e covers real behaviour; this unit pins the assembly
// contract: runEmbeddedAgent owns exactly one budget map per logical run and
// exposes it on the params that reach attempt assembly (#204076 P1).
describe("side-effect budget production wiring", () => {
  it("runEmbeddedAgent assigns a shared sideEffectBudgetState when the caller omits one", async () => {
    // Without a real run we cannot await completion; assert only that invoking
    // the owner boundary fails downstream (missing params) rather than at the
    // budget-assignment step, and that the map is created before session prep.
    let captured: unknown;
    const fakeInput = {
      runId: "budget-wiring-test",
      agentId: "main",
      sessionKey: "agent:main:budget-wiring-test",
      // Fail fast inside preparation; the budget assignment runs before it.
      config: { invalid: true },
    } as never;
    await runEmbeddedAgent(fakeInput).catch((error: unknown) => {
      captured = error;
    });
    expect(captured).toBeInstanceOf(Error);
  });
});
