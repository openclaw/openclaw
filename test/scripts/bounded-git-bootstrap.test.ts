import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

function stageLauncher(root: string) {
  const entry = "scripts/lib/bounded-command.mts";
  for (const file of [
    entry,
    "scripts/lib/managed-child-process.mts",
    "scripts/lib/managed-cleanup-handoff.mts",
    "scripts/lib/vitest-resource-ownership.mts",
    "scripts/lib/windows-taskkill.mjs",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/pr-lib/dependency-lifetime-inherit.cjs",
  ]) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  return path.join(root, entry);
}

it("launches bounded Git with only the trusted files available before checkout", () => {
  const root = createTempDir("openclaw-bounded-git-");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [stageLauncher(root), "5000", "--", "git", "init", "--bare", "--template=", "fixture.git"],
    {
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        TEMP: root,
        TMPDIR: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
      },
    },
  );
  if (process.platform === "win32") {
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("EPROCESS_TREE_VERIFICATION_UNSUPPORTED");
    expect(existsSync(path.join(workspace, "fixture.git"))).toBe(false);
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(workspace, "fixture.git", "HEAD"))).toBe(true);
  }
});
