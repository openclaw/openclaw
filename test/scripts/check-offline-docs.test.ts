import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function checkRows(...rows: string[]) {
  const cwd = tempDirs.make("openclaw-offline-docs-check-");
  fs.mkdirSync(path.join(cwd, "docs/gateway/postgresql"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "docs/gateway/postgresql/connection-budget.md"), "# Budget\n");
  fs.writeFileSync(
    path.join(cwd, "docs/gateway/configuration-reference.md"),
    ["| Keys | Page |", "| --- | --- |", ...rows, ""].join("\n"),
  );
  return spawnSync(
    process.execPath,
    ["--import", path.resolve("scripts/tsx.mjs"), path.resolve("scripts/check-offline-docs.mts")],
    { cwd, encoding: "utf8" },
  );
}

it("reports unlisted reference pages in every link form, and their subpages", () => {
  const result = checkRows(
    "| `a` | [A](#a) |",
    "| `b` | [B](/gateway/doctor#doctor-pages) |",
    "| `c` | [C](</gateway/health#checks>) |",
    '| `d` | <a href="/gateway/logging">D</a> |',
    "| `e` | [E](/gateway/postgresql) |",
  );
  for (const page of ["doctor", "health", "logging", "postgresql/connection-budget"]) {
    expect(result.stderr).toContain(`docs/gateway/${page}.md is not listed`);
  }
  expect(result.stderr).not.toContain("docs/gateway/configuration-reference.md is not listed");
  expect(result.status).toBe(1);
});

it("fails on a reference row without a link it can read", () => {
  const result = checkRows("| `a` | [A][missing] |");
  expect(result.stderr).toContain("No link found in this row");
  expect(result.status).toBe(1);
});
