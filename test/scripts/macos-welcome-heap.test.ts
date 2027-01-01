import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

const node = resolveTestNodeExecPath();
const checker = "scripts/perf/check-macos-welcome-heap.mts";

function run(startReport: string, endReport: string) {
  const reports = { "start graph.memgraph": startReport, "end graph.memgraph": endReport };
  const preload = `
    import assert from "node:assert/strict";
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const reports = ${JSON.stringify(reports)};
    cp.execFileSync = (file, [flag, graph]) => {
      assert.equal(file, "/usr/bin/heap");
      assert.equal(flag, "--noContent");
      return reports[graph];
    };
    syncBuiltinESMExports();
  `;
  return spawnSync(
    node,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      checker,
      ...Object.keys(reports),
    ],
    { encoding: "utf8" },
  );
}

function report(bytes: bigint): string {
  return `All zones: 10 nodes malloced - Sizes: 16KB[1]\nAll zones: 10 nodes (${bytes} bytes)\n`;
}

it("prints half-even MiB and reports a doubled heap after printing the totals", () => {
  const result = run(report(262144n), report(786432n));
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("Allocated heap: 0.2 → 0.8 MiB\n");
  expect(result.stderr).toBe("The idle Welcome process doubled its allocated heap.\n");
});

it("distinguishes exact doubling from one byte below it above the safe integer range", () => {
  const start = 9007199254740993n;
  expect(run(report(start), report(2n * start - 1n)).status).toBe(0);
  expect(run(report(start), report(2n * start)).status).toBe(1);
});

it("names the graph that lacks an allocated total and suppresses the summary", () => {
  const result = run(report(1n), "All zones: 10 nodes malloced - Sizes: 16KB[1]\n");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("Missing allocated heap total in end graph.memgraph\n");
});
