import { spawnSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const node = requireNodeTool("node");
const phases = [
  "cold-open",
  "switch-away",
  "warm-return",
  "unobserved-final",
  "menu-open",
  "versions-open",
  "versions-reopen",
  "observed-final",
];

it.each(["none", "run", "observation", "session"])(
  "validates %s identity duplication in branch timing reports",
  (duplicate) => {
    const directory = directories.make("branch-results-");
    const files: string[] = [];
    for (const variant of ["baseline", "candidate"]) {
      for (let run = 0; run < 5; run += 1) {
        const runId = `${variant}-${duplicate === "run" && run === 4 ? 3 : run}`;
        const report = {
          runId,
          options: { scenario: "branch-demand", variant, profileBranchPhase: "" },
          gateway: { cleanup: { ok: true } },
          samples: [
            {
              branchSamples: Array.from({ length: 4 }, (_, index) => ({
                verification: { ok: true },
                browserCleanup: { ok: true },
                branchDemand: {
                  observationId: `${runId}-${duplicate === "observation" && index === 3 ? 2 : index}`,
                  sessionKey: `agent:main:fixture-${duplicate === "session" && index === 3 ? 2 : index}`,
                  observations: phases.map((phase) => ({
                    phase,
                    durationMs: 10,
                    branchCalls: 0,
                    decodedBytes: 0,
                    heapBytes: null,
                  })),
                },
              })),
            },
          ],
        };
        const file = path.join(directory, `${variant}-${run}.json`);
        if (duplicate === "run" && run === 4) {
          copyFileSync(path.join(directory, `${variant}-3.json`), file);
        } else {
          writeFileSync(file, JSON.stringify(report));
        }
        files.push(file);
      }
    }
    const result = spawnSync(
      node,
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/bench-control-ui-history-depth.ts",
        "--branch-results",
        files.join(","),
        "--output",
        path.join(directory, "summary"),
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    expect(result.error).toBeUndefined();
    if (duplicate === "none") {
      expect(result.status, result.stderr).toBe(0);
    } else {
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toMatch(/duplicat|counted only once/i);
    }
  },
  120_000,
);
