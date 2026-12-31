import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function checkRows(...rows: string[]) {
  const cwd = tempDirs.make("openclaw-offline-docs-check-");
  fs.mkdirSync(path.join(cwd, "docs/gateway/postgresql"), { recursive: true });
  for (const page of [
    "doctor",
    "health",
    "logging",
    "postgresql",
    "postgresql/connection-budget",
  ]) {
    fs.writeFileSync(path.join(cwd, `docs/gateway/${page}.md`), "# Page\n");
  }
  fs.writeFileSync(
    path.join(cwd, "docs/docs.json"),
    JSON.stringify({
      redirects: [
        { source: "/reference/database-engines", destination: "/gateway/postgresql" },
        { source: "/doctor", destination: "/gateway/old-doctor" },
        { source: "/gateway/old-doctor", destination: "/gateway/doctor#checks" },
      ],
    }),
  );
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

it("resolves a published redirect to the page it serves", () => {
  const result = checkRows(
    "| `a` | [A](/reference/database-engines) |",
    "| `b` | [B](/doctor) |",
    "| `c` | [C](https://example.com/page) |",
  );
  expect(result.stderr).toContain("docs/gateway/postgresql/connection-budget.md is not listed");
  expect(result.stderr).toContain("docs/gateway/doctor.md is not listed");
  for (const page of ["reference/database-engines", "doctor", "gateway/old-doctor"]) {
    expect(result.stderr).not.toContain(`docs/${page}.md`);
  }
  expect(result.status).toBe(1);
});
