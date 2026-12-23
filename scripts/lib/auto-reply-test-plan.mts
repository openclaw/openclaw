import { globSync } from "node:fs";
import { databaseWorkerCoreTestFiles } from "../../test/vitest/vitest.database-worker-core-paths.mjs";
import {
  isSharedVitestExcludedPath,
  matchesVitestCliSelection,
} from "../../test/vitest/vitest.pattern-file.ts";
import { autoReplyReplySubtreeTestInclude } from "../../test/vitest/vitest.test-shards.mjs";
import { getUnitFastTestFilesForIncludePatterns } from "../../test/vitest/vitest.unit-fast-paths.mjs";
import { splitTestTargetChunks } from "./test-target-chunks.mts";
import { canBatchVitestFileSelection } from "./vitest-cli-mode.mts";
import { isCiLikeEnv } from "./vitest-local-scheduling.mts";

export const AUTO_REPLY_VITEST_CONFIG = "test/vitest/vitest.auto-reply.config.ts";
export const AUTO_REPLY_REPLY_VITEST_CONFIG = "test/vitest/vitest.auto-reply-reply.config.ts";
const AUTO_REPLY_TEST_DIR = "src/auto-reply";
const AUTO_REPLY_TEST_FILE_LIMIT = 32;
const databaseWorkerFiles = new Set<string>(databaseWorkerCoreTestFiles);

export function createAutoReplyTestTargetChunks(
  config: string,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  includePatterns?: readonly string[] | null,
): string[][] {
  if (
    (config !== AUTO_REPLY_VITEST_CONFIG && config !== AUTO_REPLY_REPLY_VITEST_CONFIG) ||
    isCiLikeEnv(env) ||
    // A direct include-file override can replace the project's usual inventory.
    (includePatterns == null && Boolean(env.OPENCLAW_VITEST_INCLUDE_FILE)) ||
    !canBatchVitestFileSelection(args)
  ) {
    return [];
  }
  const include =
    config === AUTO_REPLY_REPLY_VITEST_CONFIG
      ? [...autoReplyReplySubtreeTestInclude]
      : [`${AUTO_REPLY_TEST_DIR}/**/*.test.ts`];
  const unitFastFiles = new Set(
    getUnitFastTestFilesForIncludePatterns(include, { dir: AUTO_REPLY_TEST_DIR }),
  );
  const targets = globSync(include, { cwd })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        !databaseWorkerFiles.has(file) &&
        !unitFastFiles.has(file) &&
        !isSharedVitestExcludedPath(file, AUTO_REPLY_TEST_DIR) &&
        matchesVitestCliSelection(file, include, args, AUTO_REPLY_TEST_DIR, env, includePatterns),
    )
    .toSorted();
  return splitTestTargetChunks(targets, Math.ceil(targets.length / AUTO_REPLY_TEST_FILE_LIMIT));
}
