import { statSync } from "node:fs";
import path from "node:path";
import { BUNDLED_PLUGIN_E2E_TEST_GLOB } from "./vitest.bundled-plugin-paths.ts";
import { packageContractTestFiles } from "./vitest.package-contract-paths.mjs";
import {
  matchesVitestGlob,
  sharedVitestExcludePatterns,
  vitestE2eTestGlob,
} from "./vitest.pattern-file.ts";
import { tuiPtyTestFiles } from "./vitest.test-shards.mjs";
import {
  controlUiE2eTestGlobs,
  getRepositoryFileInventory,
  getUiE2eRealGatewayTestFiles,
} from "./vitest.ui-paths.mjs";

export const nativeGatewayE2eIncludes = [
  "test/**/*.e2e.test.ts",
  "src/**/*.e2e.test.ts",
  "packages/**/*.e2e.test.ts",
  "src/gateway/gateway.test.ts",
  BUNDLED_PLUGIN_E2E_TEST_GLOB,
];

const nativeE2eExcludes = sharedVitestExcludePatterns.filter(
  (pattern) => pattern !== vitestE2eTestGlob,
);

export function discoverNativeE2eFiles(repoRoot) {
  const files = getRepositoryFileInventory(repoRoot);
  if (!files) {
    throw new Error("Native E2E discovery requires a Git source checkout.");
  }
  const pty = new Set(tuiPtyTestFiles);
  const realGateway = new Set(getUiE2eRealGatewayTestFiles(repoRoot));
  return [...files].toSorted().flatMap((file) => {
    const matches = (patterns) => patterns.some((pattern) => matchesVitestGlob(file, pattern));
    const runner = pty.has(file)
      ? "pty"
      : realGateway.has(file) || matches(controlUiE2eTestGlobs)
        ? "browser"
        : packageContractTestFiles.includes(file)
          ? "package-contract"
          : matches(nativeGatewayE2eIncludes)
            ? "gateway"
            : null;
    return runner &&
      !matches(nativeE2eExcludes) &&
      statSync(path.join(repoRoot, file), { throwIfNoEntry: false })?.isFile()
      ? [{ file, runner }]
      : [];
  });
}
