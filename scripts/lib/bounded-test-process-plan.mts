// Bounds non-isolated projects before the shared module graph a process keeps
// for every finished file exhausts memory on Node or Bun.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { databaseWorkerCoreTestFiles } from "../../test/vitest/vitest.database-worker-core-paths.mjs";
import { isGatewayServerTestFile } from "../../test/vitest/vitest.gateway-server-paths.mjs";
import {
  isSharedVitestExcludedPath,
  matchesVitestCliSelection,
} from "../../test/vitest/vitest.pattern-file.ts";
import { autoReplyReplySubtreeTestInclude } from "../../test/vitest/vitest.test-shards.mjs";
import { getUnitFastTestFilesForIncludePatterns } from "../../test/vitest/vitest.unit-fast-paths.mjs";
import { splitTestTargetChunks } from "./test-target-chunks.mts";
import {
  collectVitestFileFilters,
  hasNonRunVitestSubcommand,
  resolveExplicitVitestMode,
} from "./vitest-cli-mode.mts";

type BoundedTestProcess = {
  root: string;
  include?: readonly string[];
  fileLimit: number;
  /** Builds the file filter for one checkout; called once per planning call. */
  targetFilter: (cwd: string) => (file: string) => boolean;
};

const databaseWorkerCoreTests = new Set(databaseWorkerCoreTestFiles);

function autoReplyProcess(include: readonly string[]): BoundedTestProcess {
  const root = "src/auto-reply";
  return {
    root,
    include,
    // Under a 10 GiB cap, Bun with two workers was killed after 92 files of one process.
    // 64-file bounds peaked at 7.62 GiB; 48 was no faster, and 80 peaked at 8.23 GiB.
    fileLimit: 64,
    targetFilter: (cwd) => {
      const unitFastTests = new Set(
        getUnitFastTestFilesForIncludePatterns([...include], { cwd, dir: root }),
      );
      return (file) =>
        file.endsWith(".test.ts") &&
        !isSharedVitestExcludedPath(file) &&
        !databaseWorkerCoreTests.has(file) &&
        !unitFastTests.has(file);
    },
  };
}

const BOUNDED_TEST_PROCESSES = new Map<string, BoundedTestProcess>([
  [
    "test/vitest/vitest.gateway-server.config.ts",
    {
      root: "src/gateway",
      // Two workers with at most 16 files per process peaked at 10.94 GiB on four CPUs.
      fileLimit: 16,
      targetFilter: () => isGatewayServerTestFile,
    },
  ],
  ["test/vitest/vitest.auto-reply.config.ts", autoReplyProcess(["src/auto-reply/**/*.test.ts"])],
  [
    "test/vitest/vitest.auto-reply-reply.config.ts",
    autoReplyProcess(autoReplyReplySubtreeTestInclude),
  ],
]);

export const boundedTestProcessConfigs = [...BOUNDED_TEST_PROCESSES.keys()];

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function listRepoFilesRecursive(root: string, cwd: string): string[] {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      return listRepoFilesRecursive(absolute, cwd);
    }
    return entry.isFile() ? [normalizePath(path.relative(cwd, absolute))] : [];
  });
}

function listFilesFromGit(cwd: string, root: string): string[] | null {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", root],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (result.status !== 0) {
    return null;
  }
  return result.stdout
    .split("\0")
    .map((line) => normalizePath(line.trim()))
    .filter((line) => line.length > 0);
}

/**
 * Splits a bounded project's selected files into per-process chunks. Returns null for
 * projects without a bound and [] when the arguments must keep one native invocation.
 */
export function createBoundedTestTargetChunks(
  config: string,
  cwd = process.cwd(),
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
  includePatterns?: readonly string[] | null,
): string[][] | null {
  const bounded = BOUNDED_TEST_PROCESSES.get(config);
  if (!bounded) {
    return null;
  }
  // Native sharding must see the whole selection before runtime filtering.
  // Stateful/output modifiers likewise retain their single-invocation semantics.
  if (
    hasNonRunVitestSubcommand(args) ||
    resolveExplicitVitestMode(args) === "watch" ||
    collectVitestFileFilters(args).some((filter) => /:\d+$/u.test(filter)) ||
    args.some(
      (arg, index) =>
        /^(?:-[rhv]|--(?:shard|changed|bail|coverage|mergeReports|outputFile|reporters?|project|root|dir|no-run|listTags|clearCache|standalone|help|version))(?:[.=]|$)/u.test(
          arg,
        ) ||
        arg === "--run=false" ||
        (arg === "--run" && args[index + 1] === "false"),
    )
  ) {
    return [];
  }
  const rootDir = path.join(cwd, bounded.root);
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const targets = (listFilesFromGit(cwd, bounded.root) ?? listRepoFilesRecursive(rootDir, cwd))
    .filter(bounded.targetFilter(cwd))
    .filter((file) =>
      matchesVitestCliSelection(
        file,
        bounded.include ? [...bounded.include] : [file],
        args,
        bounded.root,
        env,
        includePatterns,
      ),
    )
    .toSorted((a, b) => a.localeCompare(b));
  return splitTestTargetChunks(targets, Math.ceil(targets.length / bounded.fileLimit));
}
