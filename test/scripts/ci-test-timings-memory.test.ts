import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  ciTestTimingsSchema,
  type CiTestTimings,
} from "../../scripts/lib/ci-test-timings-schema.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeTimingReplayMemoryCapture } from "./fixtures/ci-timing-replay-memory.mts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("replays many timing cohorts within a bounded Node heap", () => {
  const directory = tempDirs.make("ci-timing-replay-memory-");
  const capture = path.join(directory, "capture.jsonl");
  const output = path.join(directory, "timings.json");
  const workload = writeTimingReplayMemoryCapture(capture, "fixture/repo", 112 * 1024);
  const baseline: CiTestTimings = {
    version: 1,
    updatedAt: "2026-08-20",
    source: "fixture",
    compactGroupSeconds: { blacksmith: {}, github: {}, boat: {} },
    toolingFileSeconds: { blacksmith: {}, github: {}, boat: {} },
    runtimePlacementTimings: { blacksmith: [], github: [], boat: [] },
    repoE2eFileSeconds: {},
    uiE2e: { fileSeconds: {}, perFileOverheadSeconds: 0 },
  };
  writeFileSync(output, JSON.stringify(baseline));
  const node = process.versions.bun ? "node" : process.execPath;
  const result = spawnSync(
    node,
    [
      "scripts/ci-refit-test-timings.mjs",
      "--repo",
      "fixture/repo",
      "--replay",
      capture,
      "--out",
      output,
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        OPENCLAW_GH_BIN: path.join(directory, "missing-gh"),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--max-old-space-size=128"]
          .filter(Boolean)
          .join(" "),
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`Independent main compact contributors: ${workload.cohorts}`);
  const timings = ciTestTimingsSchema.parse(JSON.parse(readFileSync(output, "utf8")));
  expect(timings.compactGroupSeconds.blacksmith).toEqual(
    Object.fromEntries(
      Array.from({ length: 4 }, (_, index) => [`memory-replay-fixture-${index}`, 20]),
    ),
  );
});
