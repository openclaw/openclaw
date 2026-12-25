import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  countDocsWordBudget,
  isBudgetedDocsPath,
  main,
} from "../../scripts/check-docs-word-budget.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => vi.stubEnv("GITHUB_ACTIONS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function git(cwd: string, args: string[]) {
  const gitArgs = ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args];
  execFileSync("git", gitArgs, { cwd, env: createNestedGitEnv(), stdio: "ignore" });
}

const words = (count: number) => "word ".repeat(count);

it("counts hundred-word units only above the cap", () => {
  expect(countDocsWordBudget(words(3000))).toBe(0);
  expect(countDocsWordBudget(words(3001))).toBe(31);
  expect(countDocsWordBudget(`---\ntitle: x\n---\n\n${words(4200)}`)).toBe(43);
});

it("exempts release notes, generated pages and instruction files", () => {
  expect(isBudgetedDocsPath("docs/gateway/logging.md")).toBe(true);
  expect(isBudgetedDocsPath("docs/web/control-ui.mdx")).toBe(true);
  expect(isBudgetedDocsPath("docs/releases/2026.11.5.md")).toBe(false);
  expect(isBudgetedDocsPath("docs/plugins/reference/advisor.md")).toBe(false);
  expect(isBudgetedDocsPath("docs/maturity/taxonomy.md")).toBe(false);
  expect(isBudgetedDocsPath("docs/AGENTS.md")).toBe(false);
  expect(isBudgetedDocsPath("docs/docs.json")).toBe(false);
  expect(isBudgetedDocsPath("README.md")).toBe(false);
});

it("refuses growth of a grandfathered page and new pages over the cap", () => {
  const root = tempDirs.make("openclaw-docs-budget-");
  const { file, read, write } = fixtureFiles(root);
  write("docs/big.md", words(4000));
  write("docs/small.md", words(100));
  write("docs/releases/huge.md", words(9000));
  write("config/docs-word-budget-baseline.txt", "docs/big.md\t40\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    git(root, args);
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const check = (...extra: string[]) => main(root, ["--base", "HEAD", ...extra]);

  expect(check()).toBe(0);

  write("docs/big.md", words(4150));
  expect(check()).toBe(1);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
  vi.stubEnv("GITHUB_BASE_REF", "main");
  vi.stubEnv("GITHUB_STEP_SUMMARY", file("summary.md"));
  try {
    expect(check()).toBe(1);
    expect(read("summary.md")).toContain("docs/big.md: 42 &gt; 40");
    expect(check("--base", "nonexistent")).toBe(1);
    expect(check("--prune")).toBe(1);
    vi.stubEnv("GITHUB_REF", "refs/heads/main");
    write("docs/big.md", words(3900));
    for (const event of ["push", "schedule"]) {
      vi.stubEnv("GITHUB_EVENT_NAME", event);
      expect(check()).toBe(1);
    }
  } finally {
    vi.stubEnv("GITHUB_ACTIONS", "");
  }

  write("docs/big.md", words(4000));
  write("docs/small.md", words(3100));
  expect(check()).toBe(1);

  write("docs/small.md", words(100));
  write("docs/big.md", words(2000));
  expect(check()).toBe(1);
  expect(check("--prune")).toBe(0);
  expect(check()).toBe(0);
});

it("checks committed docs growth against the prepared CI base in a detached checkout", () => {
  const root = tempDirs.make("openclaw-docs-ci-");
  const { write } = fixtureFiles(root);
  write("docs/page.md", words(3000));
  write("config/docs-word-budget-baseline.txt", "");
  git(root, ["init"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  write("docs/page.md", words(3100));
  git(root, ["commit", "-am", "grow page"]);
  git(root, ["checkout", "--detach"]);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
  vi.stubEnv("GITHUB_BASE_REF", "main");
  vi.stubEnv("CHECKOUT_BASE_SHA", "HEAD^");
  vi.stubEnv("GITHUB_STEP_SUMMARY", undefined);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(root, [])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining("docs/page.md: 31 > 0"));
});

it("rejects release history outside release notes", () => {
  const root = tempDirs.make("openclaw-docs-history-");
  const { write } = fixtureFiles(root);
  write("docs/page.md", "### Change history\n\nRestore an earlier edit.\n");
  write("docs/releases/2026.1.1.md", "## Changelog\n");
  write("config/docs-word-budget-baseline.txt", "");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    git(root, args);
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const check = () => main(root, ["--base", "HEAD"]);

  expect(check()).toBe(0);
  for (const source of ["## History across releases\n", "| Unreleased (main) | Adds X. |\n"]) {
    write("docs/page.md", source);
    expect(check()).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("docs/page.md"));
  }
});
