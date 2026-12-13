import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { summarizeHistoryRecovery } from "../../scripts/perf/inline-command-history-recovery.mjs";
import { comparisonPlanCells } from "../../scripts/perf/inline-command-opt-in-analysis.mjs";

describe("inline command benchmark facts", () => {
  it("keeps missing readiness publications out of latency samples", () => {
    const metrics = {
      ScriptDuration: 0,
      TaskDuration: 0,
      LayoutDuration: 0,
      RecalcStyleDuration: 0,
    };
    const summary = summarizeHistoryRecovery([
      {
        label: "upstream-inline",
        status: "complete",
        before: metrics,
        after: metrics,
        resources: { load: [1, 2, 3] },
        browserReceipt: { startup: { ready: { at: 4 }, sendAt: 1 } },
        historyRecovery: [
          {
            phase: "cold",
            visibleMs: 2,
            publishedMs: null,
            before: metrics,
            after: metrics,
            receipt: { published: false, changes: [], repeatedTrue: 0 },
          },
        ],
      },
    ]);
    expect(summary["upstream-inline"].phases.cold).toMatchObject({
      publishedMs: null,
      missingPublications: 1,
    });
  });
  it("binds identical inline settings for history-recovery comparisons", () => {
    const candidate = { cwd: "/proof/candidate", source: "1".repeat(40), tree: "2".repeat(40) };
    const plan = {
      contractId: "history-recovery-v1",
      mode: "history-recovery",
      cells: [
        {
          cwd: "/proof/main",
          source: "3".repeat(40),
          tree: "4".repeat(40),
          label: "upstream-inline",
          role: "upstream",
          inline: true,
        },
        { ...candidate, label: "candidate-inline", role: "candidate", inline: true },
      ],
    };
    expect(comparisonPlanCells(plan, candidate).map(({ inline }) => inline)).toEqual([true, true]);
    plan.cells[0]!.inline = false;
    expect(() => comparisonPlanCells(plan, candidate)).toThrow();
  });
  it("binds explicit contemporary comparisons without replacing the original control or candidate", () => {
    const candidate = { cwd: "/proof/candidate", source: "1".repeat(40), tree: "2".repeat(40) };
    type Cell = typeof candidate & { label: string; role: string; inline: boolean };
    const plan = (): { contractId: string; cells: [Cell, Cell, Cell] } => ({
      contractId: "contemporary-main-v1",
      cells: [
        {
          label: "upstream-grouped",
          role: "upstream",
          cwd: "/proof/main",
          source: "3".repeat(40),
          tree: "4".repeat(40),
          inline: false,
        },
        { ...candidate, label: "candidate-grouped", role: "candidate", inline: false },
        { ...candidate, label: "candidate-inline", role: "candidate", inline: true },
      ],
    });
    expect(comparisonPlanCells(plan(), candidate)).toMatchObject([
      { label: "upstream-grouped", integration: true },
      { label: "candidate-grouped", integration: false },
      { label: "candidate-inline", integration: false },
    ]);
    const anchored = plan();
    anchored.cells.push({
      label: "control-grouped",
      role: "control",
      cwd: "/proof/control",
      inline: false,
      source: "454004eab143e6bb25ee95f905fa650173e0c4a4",
      tree: "5".repeat(40),
    });
    expect(comparisonPlanCells(anchored, candidate).at(-1)).toMatchObject({ control: true });
    for (const change of [
      (value: ReturnType<typeof plan>) => {
        value.contractId = "";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells.shift();
      },
      (value: ReturnType<typeof plan>) => {
        value.cells.push({ ...value.cells[0] });
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].role = "candidate";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].inline = true;
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].source = "floating-main";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[0].tree = "floating-tree";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[1].cwd = "relative";
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[1].source = "6".repeat(40);
      },
      (value: ReturnType<typeof plan>) => {
        value.cells[2].tree = "7".repeat(40);
      },
    ]) {
      const value = plan();
      change(value);
      expect(() => comparisonPlanCells(value, candidate)).toThrow();
    }
    const originalControl = anchored.cells.at(-1);
    assert(originalControl);
    originalControl.source = "8".repeat(40);
    expect(() => comparisonPlanCells(anchored, candidate)).toThrow(
      "Original control cannot be replaced",
    );
  });
});
