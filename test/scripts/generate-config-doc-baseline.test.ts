import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("fails the main PR check and reports count drift even when the config hash matches", () => {
  const root = createTempDir("config-count-check-");
  const script = "scripts/generate-config-doc-baseline.ts";
  const summary = path.join(root, "summary.md");
  mkdirSync(path.join(root, "scripts"));
  copyFileSync(script, path.join(root, script));
  symlinkSync(path.resolve("scripts/lib"), path.join(root, "scripts/lib"), "junction");
  mkdirSync(path.join(root, "src/config"), { recursive: true });
  writeFileSync(
    path.join(root, "src/config/doc-baseline.js"),
    `export function writeConfigDocBaselineArtifacts({ repoRoot }) {
      return {
        changed: true,
        hashChanged: false,
        countsPath: repoRoot + "/counts.json",
        countViolations: [{ message: "core: current 2 > budget 1" }],
      };
    }`,
  );
  const result = spawnSync(process.execPath, [script, "--check"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_BASE_REF: "main",
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  expect(result.stderr).toContain("core: current 2 > budget 1");
  expect(readFileSync(summary, "utf8")).toContain("core: current 2 &gt; budget 1");
  expect(result.status).toBe(1);
});
