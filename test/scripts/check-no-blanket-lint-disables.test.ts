import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { collectBlanketLintDisables, main } from "../../scripts/check-no-blanket-lint-disables.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const nestedGitEnvKeys = new Set(
  (
    "ALTERNATE_OBJECT_DIRECTORIES COMMON_DIR CONFIG CONFIG_COUNT CONFIG_PARAMETERS DIR " +
    "GRAFT_FILE IMPLICIT_WORK_TREE INDEX_FILE NAMESPACE NO_REPLACE_OBJECTS OBJECT_DIRECTORY " +
    "PREFIX QUARANTINE_PATH REPLACE_REF_BASE SHALLOW_FILE WORK_TREE"
  )
    .split(" ")
    .map((key) => `GIT_${key}`),
);

function git(cwd: string, args: string[]): void {
  const env = Object.fromEntries(
    Object.entries(createNestedGitEnv()).filter(([key]) => !nestedGitEnvKeys.has(key)),
  );
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], {
    cwd,
    env,
    stdio: "ignore",
  });
}

const suppression = "/* oxlint-disable */\n";
function makeRepo(files: Record<string, string> = {}) {
  const root = tempDirs.make("openclaw-lint-disables-");
  Object.entries(files).forEach(([file, source]) => fixtureFiles(root).write(file, source));
  [["init"], ["add", "."], ["commit", "--allow-empty", "-m", "base"]].forEach((args) =>
    git(root, args),
  );
  return root;
}

afterEach(() => vi.restoreAllMocks());

it("rejects a blanket disable in the index even when the worktree is clean", () => {
  const root = makeRepo({ "src/a.ts": "export const a = 1;\n" });
  fixtureFiles(root).write("src/a.ts", suppression);
  git(root, ["add", "."]);
  fixtureFiles(root).write("src/a.ts", "export const a = 1;\n");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(root)).toBe(0);
  expect(main(root, true)).toBe(1);
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining("All-rule lint disables are forbidden"),
  );
});

it.skipIf(process.platform === "win32")("keeps staged filenames NUL-framed", () => {
  const file = "src/newline\nname.ts";
  const root = makeRepo({ [file]: suppression });
  expect(collectBlanketLintDisables(root, { staged: true })).toEqual([file]);
});

it("checks pending and tracked sources, not strings, named directives or ignored files", () => {
  const root = makeRepo({
    ".gitignore": "src/ignored.ts\n",
    "src/deleted.ts": suppression,
    "src/named.ts": "/* eslint-disable no-console, no-debugger -- reason */\n",
    "src/string.ts": 'export const value = "🚀 /* oxlint-disable */";\r\n',
    "src/only-comment.ts": "// Example: oxlint-disable\r\n",
    "extensions/demo/index.mjs": "/* eslint-disable - reason */\n",
    "src/fixture.generated.ts": suppression,
  });
  fs.rmSync(path.join(root, "src/deleted.ts"));
  fixtureFiles(root).write("src/ignored.ts", suppression);
  fixtureFiles(root).write("src/untracked.ts", "// eslint-disable-next-line -- reason\n");
  expect(collectBlanketLintDisables(root)).toEqual([
    "extensions/demo/index.mjs",
    "src/untracked.ts",
  ]);
});

it.skipIf(process.platform === "win32")(
  "reads worktree contents despite indexed types and skip flags",
  () => {
    const root = makeRepo({
      "fixture.txt": suppression,
      "src/assumed.ts": "export const value = 1;\n",
      "src/replaced.ts": "export const value = 1;\n",
      "src/skipped.ts": "export const value = 1;\n",
    });
    fs.symlinkSync("../fixture.txt", path.join(root, "src/reverse.ts"));
    fs.symlinkSync("../fixture.txt", path.join(root, "src/tracked.ts"));
    git(root, ["add", "."]);
    git(root, ["update-index", "--assume-unchanged", "src/assumed.ts"]);
    git(root, ["update-index", "--skip-worktree", "src/skipped.ts"]);
    fixtureFiles(root).write("src/assumed.ts", suppression);
    fixtureFiles(root).write("src/skipped.ts", suppression);
    fs.unlinkSync(path.join(root, "src/replaced.ts"));
    fs.symlinkSync("../fixture.txt", path.join(root, "src/replaced.ts"));
    fs.unlinkSync(path.join(root, "src/reverse.ts"));
    fixtureFiles(root).write("src/reverse.ts", suppression);
    fs.symlinkSync("../fixture.txt", path.join(root, "src/untracked.ts"));

    expect(collectBlanketLintDisables(root)).toEqual([
      "src/assumed.ts",
      "src/replaced.ts",
      "src/reverse.ts",
      "src/skipped.ts",
      "src/tracked.ts",
      "src/untracked.ts",
    ]);
  },
);
