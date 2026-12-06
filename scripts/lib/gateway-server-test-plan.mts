// Bounds the non-isolated Gateway server project before its shared module graph
// exhausts memory on Node or Bun.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isGatewayServerTestFile } from "../../test/vitest/vitest.gateway-server-paths.mjs";
import { matchesVitestCliSelection } from "../../test/vitest/vitest.pattern-file.ts";
import { splitTestTargetChunks } from "./test-target-chunks.mts";
import { canBatchVitestFileSelection } from "./vitest-cli-mode.mts";

// Two workers with at most 16 files per process peaked at 10.94 GiB on four CPUs.
const GATEWAY_SERVER_TEST_FILE_LIMIT = 16;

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

function listGatewayFilesFromGit(cwd: string): string[] | null {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/gateway"],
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

function listGatewayServerTestTargets(cwd = process.cwd()): string[] {
  const gatewayDir = path.join(cwd, "src/gateway");
  if (!fs.existsSync(gatewayDir)) {
    return [];
  }
  return (listGatewayFilesFromGit(cwd) ?? listRepoFilesRecursive(gatewayDir, cwd))
    .filter(isGatewayServerTestFile)
    .toSorted((a, b) => a.localeCompare(b));
}

export function createGatewayServerTestTargetChunks(
  cwd = process.cwd(),
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
  includePatterns?: readonly string[] | null,
): string[][] {
  if (!canBatchVitestFileSelection(args)) {
    return [];
  }
  const targets = listGatewayServerTestTargets(cwd).filter((file) =>
    matchesVitestCliSelection(file, [file], args, "src/gateway", env, includePatterns),
  );
  return splitTestTargetChunks(targets, Math.ceil(targets.length / GATEWAY_SERVER_TEST_FILE_LIMIT));
}
