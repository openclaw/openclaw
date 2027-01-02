import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { SANDBOX_DOC_PAGES } from "../../src/agents/sandbox-docs.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("fails when a page of the offline docs is renamed", () => {
  const cwd = tempDirs.make("openclaw-offline-docs-check-");
  for (const { file } of SANDBOX_DOC_PAGES) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), "# Page\n");
  }
  const check = () =>
    spawnSync(
      process.execPath,
      ["--import", path.resolve("scripts/tsx.mjs"), path.resolve("scripts/check-offline-docs.mts")],
      { cwd, encoding: "utf8" },
    );
  expect(check().status).toBe(0);

  const page = path.join(cwd, "docs/gateway/postgresql.md");
  fs.renameSync(page, path.join(cwd, "docs/gateway/database.md"));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("docs/gateway/postgresql.md");
});
