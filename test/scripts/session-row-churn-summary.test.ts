import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withTempDirSync } from "../../src/test-helpers/temp-dir.js";

it("rounds saved means once and keeps cancelling pair deltas", () => {
  withTempDirSync({ prefix: "session-row-churn-" }, (root) => {
    writeFileSync(join(root, "retention-notes.txt"), "campaign notes");
    const result = {
      waveReports: [{ submitted: 200, completed: 200 }],
      wireSamples: Array.from({ length: 195 }, (_, ms) => ({
        window: "wave-0:search-0",
        method: "sessions.list",
        ok: true,
        ms,
      })),
    };
    for (const [i, [base, fix]] of [
      [1e20, 0],
      [0, 1],
      [0, 1e20],
    ].entries()) {
      const pair = join(root, `pair-${i + 1}`);
      mkdirSync(pair);
      writeFileSync(join(pair, "pair.json"), JSON.stringify({ valid: true }));
      for (const [side, value] of Object.entries({ base, fix })) {
        const out = join(pair, side, "output");
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "result.json"), JSON.stringify(result));
        writeFileSync(
          join(out, "wave-0-server.json"),
          JSON.stringify({
            measurements: {
              search: { repeatBuilds: 0, initialBuilds: 0 },
              tasks: {
                "gateway:rpc:sessions.list:session-rows:consume": { inclusiveMs: 0.4, calls: 1 },
              },
            },
            mainThreadCpu: { user: 1, system: 1 },
            eventLoop: { p95Ms: 1, p99Ms: 1, count: 1 },
            gc: { totalMs: 1, maxMs: value, count: 1, byKind: {} },
            elapsedMs: 60000,
          }),
        );
      }
    }
    const report = JSON.parse(
      execFileSync(process.execPath, ["scripts/perf/session-row-churn-summary.mjs", root], {
        encoding: "utf8",
      }),
    );
    expect(report.retention).toEqual([]);
    expect(report.summary.consumeMs.baseMean).toBe(0.4);
    expect(report.summary.gcMaxMs.pairedMeanAbsoluteDelta).toBe(1 / 3);
    expect(report.summary.gcMaxMs.wins).toBe(1);
    expect(report.summary.searchP90Ms.baseMedian).toBe(175);
  });
});
