// Batch-level terminal decision contract for the completed-effect budget.
// These are the base-red/head-green regressions for ClawSweeper revision 4:
// on a159f8fc3cc (base) the mixed-success numeric-capacity batch terminated
// the turn despite a free slot, and the terminal refusal reported the stale
// pre-execution completion count. Both are settled behaviour here (#204076).
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { captureAgent, makeCall, makeTool } from "./agent-loop.test-support.js";

const answer = [{ type: "text", text: "final answer" }] as const;
import type { AgentTool } from "./types.js";

function budgetedTool(
  name: string,
  sideEffect: true | number,
  run: (index: number) => { ok: boolean },
): { tool: AgentTool; calls: number[] } {
  const calls: number[] = [];
  const tool: AgentTool = {
    ...makeTool(name, []),
    parameters: Type.Object({}, { additionalProperties: true }),
    sideEffect,
    execute: async () => {
      const index = calls.length;
      calls.push(index);
      const outcome = run(index);
      return outcome.ok
        ? { content: [{ type: "text", text: "sent" }], details: { ok: true } }
        : { content: [{ type: "text", text: "boom" }], details: { ok: false } };
    },
  };
  return { tool, calls };
}

describe("budget terminal decision against the declared cap", () => {
  it("keeps the turn alive when a numeric-capacity batch settles below its cap", async () => {
    // Capacity two; three parallel calls. Two reserve (third refused at
    // admission). First succeeds, second fails: settled completions = 1 <
    // cap 2, so the pre-admission refusal verdict must not end the turn and
    // the model keeps its retry opportunity.
    const { tool, calls } = budgetedTool("send", 2, (i) => ({ ok: i !== 1 }));
    const { agent } = captureAgent([tool], {}, [
      [
        makeCall("send", { to: "a" }, "m1"),
        makeCall("send", { to: "b" }, "m2"),
        makeCall("send", { to: "c" }, "m3"),
      ],
      [{ type: "text", text: "done" }],
    ]);
    await agent.prompt("start");

    expect(calls).toHaveLength(2);
    const last = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(last.role).toBe("assistant");
    expect(last.errorCode).not.toBe("side_effect_budget");
    expect(agent.getSideEffectBudgetState().counts.get("send")).toBe(1);
  });

  it("ends the turn with the settled completion count once the cap is reached", async () => {
    // Capacity two; both admitted calls succeed, third refused. The refusal
    // published to the model must report the settled completions (2), never
    // the stale pre-execution snapshot (0).
    const { tool, calls } = budgetedTool("send", 2, () => ({ ok: true }));
    const { agent } = captureAgent([tool], {}, [
      [
        makeCall("send", { to: "a" }, "c1"),
        makeCall("send", { to: "b" }, "c2"),
        makeCall("send", { to: "c" }, "c3"),
      ],
      [{ type: "text", text: "done" }],
    ]);
    await agent.prompt("start");

    expect(calls).toHaveLength(2);
    const terminal = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(terminal.role).toBe("assistant");
    expect(terminal.errorCode).toBe("side_effect_budget");
    // The refusal result published for the third call was rendered at refusal
    // time, before either admitted execution settled; that snapshot remains 0.
    // P3 requires the TERMINAL turn verdict to carry the settled count (2).
    const refusalTexts = agent.state.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => JSON.stringify(m));
    expect(refusalTexts.some((r) => r.includes("side-effect budget is spent"))).toBe(true);
    const terminalText = JSON.stringify(terminal);
    expect(terminalText).toContain("2 time(s) this run");
  });

  it("preserves continuation when a capped batch also settles unrelated tool work", async () => {
    // Revision-5 P2: two calls to a one-unit tool plus an unrelated read.
    // One budgeted call executes, the other is refused, and the read returns
    // real data. The refusal must stay scoped to its own tool result: the turn
    // continues so the model can use the read result instead of exiting on a
    // terminal budget failure while useful results sit unprocessed.
    const { tool, calls } = budgetedTool("publish", true, () => ({ ok: true }));
    const reads: string[] = [];
    const reader: AgentTool = {
      ...makeTool("read_note", reads),
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => {
        reads.push("note");
        return { content: [{ type: "text", text: "the note says hello" }], details: { ok: true } };
      },
    };
    const { agent } = captureAgent([tool, reader], {}, [
      [makeCall("publish", {}, "p1"), makeCall("publish", {}, "p2"), makeCall("read_note", {}, "r1")],
      [{ type: "text", text: "done" }],
    ]);
    await agent.prompt("start");

    expect(calls).toHaveLength(1);
    expect(reads).toEqual(["note"]);
    // The model saw the read result and answered normally — no terminal
    // side_effect_budget failure message was injected.
    const last = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(last.role).toBe("assistant");
    expect(last.errorCode).not.toBe("side_effect_budget");
    const refusalSeen = agent.state.messages.some(
      (m) => m.role === "toolResult" && JSON.stringify(m).includes("side-effect budget is spent"),
    );
    expect(refusalSeen).toBe(true);
  });

  it("does not terminate a mixed-success numeric-capacity batch that still has a free slot", async () => {
    // Suggested test cut from tool-repeat-guard.test.ts (revision-4 P2 case):
    // the scenario lives here because these are the budget terminal-decision
    // regressions. Capacity two, three parallel calls: two reserve; the third
    // is refused at admission. One admitted call succeeds and the other fails
    // (details.ok=false releases without spending), leaving 1/2 spent.
    const executed: string[] = [];
    const tool: AgentTool = {
      ...makeTool("send", []),
      parameters: Type.Object({}, { additionalProperties: true }),
      sideEffect: 2,
      execute: async (_id: string, params: unknown) => {
        const args = (params ?? {}) as Record<string, unknown>;
        const target = String(args.to);
        executed.push(target);
        // The second admitted call to fail is deterministic: "b". Charging it
        // would fake a spent budget.
        if (target === "b") {
          return { content: [{ type: "text", text: "boom" }], details: { ok: false } };
        }
        return { content: [{ type: "text", text: "sent" }], details: { ok: true } };
      },
    };
    const { agent } = captureAgent([tool], {}, [
      [
        makeCall("send", { to: "a" }, "m1"),
        makeCall("send", { to: "b" }, "m2"),
        makeCall("send", { to: "c" }, "m3"),
      ],
      answer,
    ]);
    await agent.prompt("start");

    // Third call refused at admission (cap 2): the mixed batch settles with
    // one completion and a free slot, so the turn continues to the scripted
    // assistant answer rather than ending on the pre-execution refusal verdict.
    expect(executed).toEqual(["a", "b"]);
    const last = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(last.role).toBe("assistant");
    expect(last.errorCode).not.toBe("side_effect_budget");
    // Only the successful execution contributes to send's completed count.
    expect(agent.getSideEffectBudgetState().counts.get("send")).toBe(1);
  });

  it("keeps the default one-unit budget terminal after a single settled success", async () => {
    // Regression guard for the boolean (default cap 1) path: one success then
    // a refusal ends the turn and reports one completion.
    const { tool, calls } = budgetedTool("publish", true, () => ({ ok: true }));
    const { agent } = captureAgent([tool], {}, [
      [makeCall("publish", {}, "p1"), makeCall("publish", {}, "p2")],
      [{ type: "text", text: "done" }],
    ]);
    await agent.prompt("start");

    expect(calls).toHaveLength(1);
    const terminal = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(terminal.errorCode).toBe("side_effect_budget");
    const terminalText = JSON.stringify(agent.state.messages.at(-1));
    expect(terminalText).toContain("1 time(s) this run");
  });
});
