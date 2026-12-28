import assert from "node:assert/strict";
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { createEveryFileTestMatrix } from "../../scripts/ci-scheduled-test-plan.mts";
import { decodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { SCHEDULED_COVERAGE_EXCEPTIONS } from "../../scripts/lib/ci-node-test-inventory.mts";
import { createNodeTestShards } from "../../scripts/lib/ci-node-test-plan.mts";
import {
  listScheduledTestFiles,
  listUnscheduledTestFiles,
} from "../../scripts/lib/ci-scheduled-coverage.mts";
import { spawnNodeEvalSync } from "../../src/test-utils/node-process.js";
import { listGitTrackedFiles } from "../../src/test-utils/repo-files.js";
import { tuiPtyTestFiles } from "../vitest/vitest.test-shards.mjs";

function listTrackedTests(): string[] {
  const files = listGitTrackedFiles({ pathspecs: "." });
  assert.ok(files !== null, "Scheduled coverage requires the Git-tracked inventory");
  return files.filter((file) => /\.test\.(?:tsx?|mts|mjs|cjs|py)$/u.test(file));
}

function isExcepted(file: string): boolean {
  return SCHEDULED_COVERAGE_EXCEPTIONS.some(({ pattern }) => matchesGlob(file, pattern));
}

describe("scheduled test coverage", () => {
  it("preserves the tracked test inventory with literal Git pathspecs", () => {
    const result = spawnNodeEvalSync(
      'import { scheduledTrackedTestFiles } from "./scripts/lib/ci-node-test-inventory.mts"; console.log(JSON.stringify(scheduledTrackedTestFiles()));',
      {
        env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(listTrackedTests());
  });

  it("accounts for every tracked test without leaking covered or excepted files into the daily lane", () => {
    const tracked = listTrackedTests();
    expect(tracked.length).toBeGreaterThan(0);
    const trackedSet = new Set(tracked);
    const scheduled = new Set(listScheduledTestFiles());
    const everyFile = listUnscheduledTestFiles();
    const everyFileSet = new Set(everyFile);

    expect(
      tracked.filter(
        (file) => !scheduled.has(file) && !everyFileSet.has(file) && !isExcepted(file),
      ),
    ).toEqual([]);
    expect(
      everyFile.filter((file) => !trackedSet.has(file) || scheduled.has(file) || isExcepted(file)),
    ).toEqual([]);

    for (const exception of SCHEDULED_COVERAGE_EXCEPTIONS) {
      expect(exception.owner.trim(), exception.pattern).not.toBe("");
      expect(exception.reason.trim(), exception.pattern).not.toBe("");
      expect(
        tracked.some((file) => matchesGlob(file, exception.pattern)),
        `Stale scheduled coverage exception: ${exception.pattern}`,
      ).toBe(true);
    }
  });

  it("packs every unscheduled file exactly once as an explicit runner include", () => {
    const actual: string[] = [];
    for (const row of createEveryFileTestMatrix().include) {
      const groups = decodeNodeTestGroups(row.groups_gzip_base64);
      expect(groups.length).toBeGreaterThan(0);
      for (const group of groups) {
        assert.ok(typeof group === "object" && group !== null && "includePatterns" in group);
        const patterns = group.includePatterns;
        assert.ok(Array.isArray(patterns), "Daily groups must use explicit file includes");
        expect(patterns.length).toBeGreaterThan(0);
        for (const file of patterns) {
          assert.equal(typeof file, "string");
          actual.push(file);
        }
      }
    }

    expect(actual.toSorted()).toEqual(listUnscheduledTestFiles().toSorted());
    expect(new Set(actual).size).toBe(actual.length);
  });

  it("does not count a planned group as covered when CI starts no job for it", () => {
    const planned = createNodeTestShards({
      includeProofTests: true,
      includeReleaseOnlyRuntimeTests: true,
    });
    expect(planned.map((shard) => shard.shardName)).toContain("core-runtime-tui-pty");
    const covered = new Set(listScheduledTestFiles());
    expect(tuiPtyTestFiles.filter((file) => covered.has(file))).toEqual([]);
  });

  it("runs the terminal tests in one nightly row with a built CLI", () => {
    const rows = createEveryFileTestMatrix().include.filter(
      (row) => row.shard_name === "scheduled-terminal",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pretest_build_mode).toBe("private-qa");
    const groups = decodeNodeTestGroups(rows[0]!.groups_gzip_base64);
    expect(groups).toEqual([
      expect.objectContaining({
        configs: ["test/vitest/vitest.tui-pty.config.ts"],
        includePatterns: tuiPtyTestFiles.toSorted(),
        env: expect.objectContaining({ OPENCLAW_TUI_PTY_USE_BUILT_CLI: "1" }),
      }),
    ]);
  });

  it("installs Chromium only for the row whose tests launch it", () => {
    const browserTest = "scripts/control-ui-retention/dependency-retention.test.ts";
    for (const row of createEveryFileTestMatrix().include) {
      const groups = JSON.stringify(decodeNodeTestGroups(row.groups_gzip_base64));
      expect(row.needs_chromium ?? false, row.check_name).toBe(groups.includes(browserTest));
    }
  });

  it("keeps live and non-Vitest tests out of the secretless every-file lane", () => {
    const restricted = listTrackedTests().filter(
      (file) => !/\.test\.(?:tsx?|mts)$/u.test(file) || /\.live\.test\./u.test(file),
    );
    const scheduled = new Set(listScheduledTestFiles());
    const everyFile = new Set(listUnscheduledTestFiles());

    expect(restricted.filter((file) => everyFile.has(file))).toEqual([]);
    expect(restricted.filter((file) => !scheduled.has(file) && !isExcepted(file))).toEqual([]);
  });
});
