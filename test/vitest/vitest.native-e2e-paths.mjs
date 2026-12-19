import path from "node:path";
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
  "extensions/**/*.e2e.test.ts",
];

export function discoverNativeE2eFiles(repoRoot) {
  const files = getRepositoryFileInventory(repoRoot);
  if (!files) {
    throw new Error("Native E2E discovery requires a Git source checkout.");
  }
  const pty = new Set(tuiPtyTestFiles);
  const realGateway = new Set(getUiE2eRealGatewayTestFiles(repoRoot));
  return [...files].toSorted().flatMap((file) => {
    const matches = (patterns) => patterns.some((pattern) => path.matchesGlob(file, pattern));
    const runner = pty.has(file)
      ? "pty"
      : realGateway.has(file) || matches(controlUiE2eTestGlobs)
        ? "browser"
        : matches(nativeGatewayE2eIncludes)
          ? "gateway"
          : null;
    return runner ? [{ file, runner }] : [];
  });
}
