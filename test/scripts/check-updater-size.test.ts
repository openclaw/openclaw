import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-updater-size.mts";
import { resolveCiCheckFamilyScope } from "../../scripts/lib/ci-check-family-scope.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const budgetPath = "config/updater-size-budget.txt";
const gitIdentity = ["-c", "user.name=OpenClaw", "-c", "user.email=test@openclaw.local"];
beforeEach(() => vi.stubEnv("GITHUB_ACTIONS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const lines = (count: number, prefix = "line") =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index}\n`).join("");

function createRepo(runLines: number, budget = 6000) {
  const root = tempDirs.make("openclaw-updater-size-");
  const git = (...args: string[]) =>
    execFileSync("git", [...gitIdentity, ...args], { cwd: root }).toString();
  const write = (file: string, source: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  };
  git("init");
  write(budgetPath, `${budget}\n`);
  write("src/update/run.ts", lines(runLines));
  write("src/update/launcher-config.generated.ts", lines(3));
  write("src/update/AGENTS.md", lines(9));
  git("add", ".");
  git("commit", "-m", "base");
  const output: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => output.push(line));
  const check = (...args: string[]) => {
    output.length = 0;
    return main(["--base", "HEAD", ...args], root);
  };
  return { root, git, write, check, output };
}

it("allows the updater to reach the hard maximum and fails one line past it", () => {
  const { write, check, output } = createRepo(5884);
  expect(check()).toBe(5887);
  write("src/update/new-owner.mts", lines(113));
  expect(check()).toBe(6000);
  expect(output).toContain("  src/update/new-owner.mts +113 -0");
  expect(output[0]).toBe("updater production size 6000/6000 (0 headroom; +113 vs base)");
  write("src/update/new-owner.mts", lines(114));
  expect(() => check()).toThrow(/size 6001 exceeds budget 6000 by 1/u);
});

it("reports and rejects an inherited overage on a main PR until the updater fits", () => {
  const { root, write, check } = createRepo(5998);
  const summary = path.join(root, "summary.md");
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
  vi.stubEnv("GITHUB_BASE_REF", "main");
  vi.stubEnv("GITHUB_STEP_SUMMARY", summary);

  expect(() => check()).toThrow(/size 6001 exceeds budget 6000 by 1/u);
  expect(fs.readFileSync(summary, "utf8")).toContain("size 6001 exceeds budget 6000 by 1");
  write("src/update/run.ts", lines(5997));
  expect(check()).toBe(6000);
});

it("exempts tests, test support, fixtures and docs from the count", () => {
  const { write, check } = createRepo(5997);
  write("src/update/run.test.ts", lines(500));
  write("src/update/run.e2e.test.ts", lines(500));
  write("src/update/run.test-support.ts", lines(500));
  write("src/update/fixtures/release.ts", lines(500));
  write("src/update/test-support/harness.ts", lines(500));
  write("src/update/AGENTS.md", lines(500));
  expect(check()).toBe(6000);
});

it("rejects budgets above the hard maximum or above the merge base", () => {
  const { git, write, check } = createRepo(5000, 5900);
  write(budgetPath, "6100\n");
  expect(() => check()).toThrow(/budget 6100 exceeds the hard maximum 6000/u);
  write(budgetPath, "6000\n");
  expect(() => check()).toThrow(
    /rose from 5900 to 6000; the updater size budget may only be lowered/u,
  );
  write(budgetPath, "5800\n");
  expect(check()).toBe(5003);
  git("commit", "-am", "lower");
  write(budgetPath, "5900\n");
  expect(() => check()).toThrow(/rose from 5800 to 5900/u);
});

it("reports renames inside the owner and flags logic moved out of it", () => {
  const { git, write, check, output } = createRepo(5000);
  write("src/update/store.ts", lines(200, "store"));
  git("add", ".");
  git("commit", "-m", "store");
  git("mv", "src/update/store.ts", "src/update/state-store.ts");
  expect(check()).toBe(5203);
  expect(output).toContain("  src/update/store.ts -> src/update/state-store.ts +0 -0");
  git("mv", "src/update/state-store.ts", "src/update/state-store.test.ts");
  expect(check()).toBe(5003);
  expect(output).toContain("overall production source delta -200");
  expect(output.some((line) => line.includes("other production source changed"))).toBe(false);
  git("mv", "src/update/state-store.test.ts", "src/update/state-store.ts");
  write("src/infra/index.ts", "");
  git("mv", "src/update/state-store.ts", "src/infra/state-store.ts");
  expect(check()).toBe(5003);
  expect(output).toContain("  src/update/store.ts -> src/infra/state-store.ts +0 -0");
  expect(output).toContain("overall production source delta +0");
  expect(output).toContain(
    "src/update changed by -200 while other production source changed by +200; confirm updater logic did not move to an uncounted module",
  );
});

it("reports independent deltas and ignores unrelated untracked entries", () => {
  const { root, write, check, output } = createRepo(5000);
  write("src/update/run.ts", lines(4900));
  write("src/infra/feature.ts", lines(250));
  fs.mkdirSync(path.join(root, "ui/src"), { recursive: true });
  fs.symlinkSync(tempDirs.make("openclaw-updater-size-link-"), path.join(root, "ui/src/linked"));
  fs.symlinkSync(
    tempDirs.make("openclaw-updater-size-link-"),
    path.join(root, "src/update/linked"),
  );
  expect(check()).toBe(4903);
  expect(output).toContain("overall production source delta +150");
  expect(output).toContain(
    "src/update changed by -100 while other production source changed by +250; confirm updater logic did not move to an uncounted module",
  );
});

it("counts the index for staged checks and the worktree otherwise", () => {
  const { git, write, check } = createRepo(5884);
  write("src/update/run.ts", lines(5998));
  git("add", "src/update/run.ts");
  write("src/update/run.ts", lines(5884));
  write("src/update/untracked.ts", lines(50));
  expect(() => check("--staged")).toThrow(/size 6001 exceeds budget 6000 by 1/u);
  expect(check()).toBe(5937);
  write(budgetPath, "6100\n");
  expect(() => check()).toThrow(/hard maximum/u);
  expect(() => check("--staged")).toThrow(/size 6001 exceeds budget 6000 by 1/u);
});

it("runs in the baseline ratchet lane for updater, budget and checker changes", () => {
  for (const file of [
    "src/update/run.ts",
    "src/update/run.test.ts",
    budgetPath,
    "scripts/check-updater-size.mts",
  ]) {
    expect(resolveCiCheckFamilyScope([file]).baselineRatchets).toBe(true);
  }
});
