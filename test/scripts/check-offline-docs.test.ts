import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("reports an unlisted reference page that is linked through a heading", () => {
  const cwd = tempDirs.make("openclaw-offline-docs-check-");
  fs.mkdirSync(path.join(cwd, "docs/gateway"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, "docs/gateway/configuration-reference.md"),
    "| Keys | Page |\n| `a` | [A](#a) |\n| `b` | [B](/gateway/doctor#doctor-pages) |\n",
  );
  const result = spawnSync(
    process.execPath,
    ["--import", path.resolve("scripts/tsx.mjs"), path.resolve("scripts/check-offline-docs.mts")],
    { cwd, encoding: "utf8" },
  );
  expect(result.stderr).toContain("docs/gateway/doctor.md is not listed");
  expect(result.status).toBe(1);
});
