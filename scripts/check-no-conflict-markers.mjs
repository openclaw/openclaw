#!/usr/bin/env node

import { spawnSync } from "node:child_process";

const CONFLICT_MARKER_GREP_PATTERN = "^(<<<<<<< |\\|\\|\\|\\|\\|\\|\\| |=======$|>>>>>>> )";

function parseGitGrepConflictMarkerOutput(stdout) {
  const byPath = new Map();
  const output = stdout.toString("utf8");
  let cursor = 0;

  while (cursor < output.length) {
    const pathEnd = output.indexOf("\0", cursor);
    if (pathEnd === -1) {
      break;
    }
    const lineNumberEnd = output.indexOf("\0", pathEnd + 1);
    if (lineNumberEnd === -1) {
      break;
    }
    const matchEnd = output.indexOf("\n", lineNumberEnd + 1);
    const relativePath = output.slice(cursor, pathEnd);
    const lineNumber = Number(output.slice(pathEnd + 1, lineNumberEnd));
    cursor = matchEnd === -1 ? output.length : matchEnd + 1;
    if (!relativePath || !Number.isFinite(lineNumber) || lineNumber <= 0) {
      continue;
    }
    const existing = byPath.get(relativePath);
    if (existing) {
      existing.push(lineNumber);
    } else {
      byPath.set(relativePath, [lineNumber]);
    }
  }

  const violations = [];
  for (const [relativePath, lineNumbers] of byPath) {
    lineNumbers.sort((a, b) => a - b);
    violations.push({
      filePath: relativePath,
      lines: lineNumbers,
    });
  }
  violations.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return violations;
}

export function findConflictMarkersInTrackedFiles(cwd = process.cwd()) {
  const result = spawnSync(
    "git",
    ["grep", "--no-color", "-n", "-z", "-o", "-I", "-E", CONFLICT_MARKER_GREP_PATTERN, "--", "."],
    {
      cwd,
      encoding: "buffer",
    },
  );
  if (result.status === 1) {
    return [];
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.toString("utf8").trim();
    throw new Error(stderr || `git grep failed with status ${result.status ?? "unknown"}`);
  }
  return parseGitGrepConflictMarkerOutput(result.stdout);
}

export async function main() {
  const cwd = process.cwd();
  const violations = findConflictMarkersInTrackedFiles(cwd);
  if (violations.length === 0) {
    return;
  }

  console.error("Found unresolved merge conflict markers:");
  for (const violation of violations) {
    console.error(`- ${violation.filePath}:${violation.lines.join(",")}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(
    /** @param {unknown} error */ (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
