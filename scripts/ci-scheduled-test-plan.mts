#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { tuiPtyTestFiles } from "../test/vitest/vitest.test-shards.mjs";
import { encodeNodeTestGroups } from "./lib/ci-node-test-groups-codec.mts";
import { TUI_PTY_NODE_TEST_SHARD, type NodeTestShardGroup } from "./lib/ci-node-test-plan.mts";
import { listUnscheduledTestFiles } from "./lib/ci-scheduled-coverage.mts";
import { readRepoE2eFileTimings, readToolingFileTimings } from "./lib/ci-test-timings.mts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  mergeVitestPretestBuildModes,
  resolveVitestPretestBuildMode,
} from "./lib/vitest-build-prerequisites.mts";

const TARGET_SECONDS = 300;
const MAX_ROWS = 16;
const UNKNOWN_FILE_SECONDS = 20;
const TERMINAL_SECONDS = 480;

type EveryFileTestRow = {
  check_name: string;
  shard_name: string;
  runner: string;
  groups_gzip_base64: string;
  plan_concurrency: number;
  predicted_seconds: number;
  pretest_build_mode?: NodeTestShardGroup["pretestBuildMode"];
  needs_chromium?: boolean;
};

function createRow(
  checkName: string,
  shardName: string,
  groups: NodeTestShardGroup[],
  seconds: number,
): EveryFileTestRow {
  return {
    check_name: checkName,
    shard_name: shardName,
    runner: "ubuntu-24.04",
    groups_gzip_base64: encodeNodeTestGroups(groups),
    plan_concurrency: 1,
    predicted_seconds: Math.ceil(seconds),
    pretest_build_mode: mergeVitestPretestBuildModes(groups.map((group) => group.pretestBuildMode)),
  };
}

function createTerminalRows(files: string[]): EveryFileTestRow[] {
  if (files.length === 0) {
    return [];
  }
  const group: NodeTestShardGroup = {
    shard_name: TUI_PTY_NODE_TEST_SHARD.shardName,
    configs: TUI_PTY_NODE_TEST_SHARD.configs,
    includePatterns: files,
    requiresDist: false,
    runner: "ubuntu-24.04",
    env: { ...TUI_PTY_NODE_TEST_SHARD.env, OPENCLAW_VITEST_MAX_WORKERS: "2" },
    pretestBuildMode: "private-qa",
  };
  return [createRow("Scheduled terminal tests", "scheduled-terminal", [group], TERMINAL_SECONDS)];
}

export function createEveryFileTestMatrix(): { include: EveryFileTestRow[] } {
  const timings = { ...readRepoE2eFileTimings(), ...readToolingFileTimings("github") };
  const unscheduled = listUnscheduledTestFiles();
  const terminalFiles = unscheduled.filter((file) => tuiPtyTestFiles.includes(file));
  const terminalRows = createTerminalRows(terminalFiles);
  const otherFiles = unscheduled.filter((file) => !terminalFiles.includes(file));
  const entries = otherFiles.map((file) => {
    if (!/\.test\.(?:tsx?|mts|mjs|cjs)$/u.test(file)) {
      throw new Error(`Scheduled every-file test is not supported by Vitest: ${file}`);
    }
    const configs = ["test/vitest/vitest.every-file.config.ts"];
    const group: NodeTestShardGroup = {
      shard_name: `every-file:${file}`,
      configs,
      includePatterns: [file],
      requiresDist: false,
      runner: "ubuntu-24.04",
      env: {
        OPENCLAW_VITEST_MAX_WORKERS: "2",
        OPENCLAW_TEST_PROJECTS_PARALLEL: "1",
      },
      pretestBuildMode: /\.e2e\.test\./u.test(file)
        ? "private-qa"
        : resolveVitestPretestBuildMode([{ configs, includePatterns: [file] }]),
    };
    return { file, group, seconds: timings[file] ?? UNKNOWN_FILE_SECONDS };
  });
  if (entries.length === 0) {
    return { include: terminalRows };
  }

  const rowCount = Math.min(
    MAX_ROWS,
    entries.length,
    Math.max(1, Math.ceil(entries.reduce((sum, entry) => sum + entry.seconds, 0) / TARGET_SECONDS)),
  );
  const bins = Array.from({ length: rowCount }, () => ({
    groups: [] as NodeTestShardGroup[],
    seconds: 0,
  }));
  for (const entry of entries.toSorted(
    (a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file),
  )) {
    const bin = bins.reduce((best, candidate) =>
      candidate.seconds < best.seconds ? candidate : best,
    );
    bin.groups.push(entry.group);
    bin.seconds += entry.seconds;
  }
  return {
    include: [
      ...terminalRows,
      ...bins.map((bin, index) => ({
        ...createRow(
          `Scheduled every-file tests (${index + 1}/${bins.length})`,
          `scheduled-every-file-${index + 1}`,
          bin.groups,
          bin.seconds,
        ),
        needs_chromium: bin.groups
          .flatMap((group) => group.includePatterns ?? [])
          .some((file) => readFileSync(file, "utf8").includes('from "playwright"')),
      })),
    ],
  };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const matrix = createEveryFileTestMatrix();
  const outputs = `matrix=${JSON.stringify(matrix)}\nhas_files=${matrix.include.length > 0}\n`;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, outputs);
  } else {
    process.stdout.write(outputs);
  }
}
