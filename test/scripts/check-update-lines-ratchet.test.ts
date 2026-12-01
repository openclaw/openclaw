import { execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-update-lines-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const baseline = "config/update-lines-baseline.txt";
const source = "src/update/run.ts";
afterEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllEnvs());

function fixture(withBaseline = true) {
  const files = fixtureFiles(temporary.make("openclaw-update-lines-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: files.root,
      env: { ...createNestedGitEnv(), GIT_CONFIG_GLOBAL: devNull },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  files.write(source, "// comment\n\nunterminated");
  if (withBaseline) {
    files.write(baseline, "# baseline\n2\n");
  }
  git("init", "-q");
  const base = commit();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  return {
    ...files,
    git,
    commit,
    check: (extra: string[] = [], ref = base) =>
      main(files.root, ["--base", ref, "--no-merge-base", ...extra]),
  };
}

it("counts recursive LF lines, including untracked TypeScript, but not tests or guides", () => {
  const f = fixture();
  for (const name of [
    "run.test.ts",
    "run.test-support.ts",
    "run.e2e.test.ts",
    "nested/run.test.tsx",
    "nested/test-helpers.ts",
    "nested/test-support/fixture.ts",
    "AGENTS.md",
  ]) {
    f.write(`src/update/${name}`, "ignored\n".repeat(10));
  }
  f.write(source, "// comment\nunterminated");
  f.write("src/update/nested/helper.mts", "界\r\nunterminated");
  expect(f.check()).toBe(0);
  f.write("src/update/nested/added.tsx", "\n");
  expect(f.check()).toBe(1);
  expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("3 > 2 LF lines"));
});

it("requires lowering the budget on shrink and prevents buying the lines back after merge", () => {
  const f = fixture();
  f.git("rm", source);
  f.write("src/update/replacement.ts", "replacement\n");
  expect(f.check()).toBe(1);
  expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("from 2 to 1"));
  expect(f.check(["--prune"])).toBe(0);
  expect(f.read(baseline)).toContain("\n1\n");
  const merged = f.commit();
  vi.stubEnv("GITHUB_ACTIONS", "true");
  f.write(source, "regrowth\n");
  f.write(baseline, "2\n");
  expect(f.check([], merged)).toBe(1);
  expect(f.check(["--prune"], merged)).toBe(1);
  expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("may only shrink: 2 > 1"));
});

it("checks the index with --staged rather than unstaged sources or budget edits", () => {
  const f = fixture();
  f.write(source, "one\n");
  f.write(baseline, "1\n");
  f.git("add", ".");
  f.write(source, "one\ntwo\nthree\n");
  f.write(baseline, "3\n");
  expect(f.check(["--staged"])).toBe(0);
  expect(f.check()).toBe(1);
  expect(f.check(["--staged", "--prune"])).toBe(1);
});

it("limits the first baseline to the comparison tree's actual size", () => {
  const f = fixture(false);
  f.write(source, "one\ntwo\nthree\n");
  f.write(baseline, "3\n");
  expect(f.check()).toBe(1);
  expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("may only shrink: 3 > 2"));
});

it("lets the budget record growth that already landed on the base, and no more", () => {
  const f = fixture();
  // Growth merged after the budget was set: the base holds 4 lines under a budget of 2.
  f.write(source, "one\ntwo\nthree\nfour\n");
  const grown = f.commit();
  f.write(baseline, "4\n");
  expect(f.check([], grown)).toBe(0);
  f.write(baseline, "5\n");
  f.write(source, "one\ntwo\nthree\nfour\nfive\n");
  expect(f.check([], grown)).toBe(1);
  expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining("may only shrink: 5 > 4"));
});
