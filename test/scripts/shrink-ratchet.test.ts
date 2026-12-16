import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ratchet from "../../scripts/lib/shrink-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function gitRepo(prefix: string) {
  const root = tempDirs.make(prefix);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init");
  return { root, git };
}

describe("shrink-ratchet", () => {
  it("requires an explicit base when the caller supplies prepared ancestry", () => {
    expect(() => ratchet.parseRatchetArgs(["--no-merge-base"])).toThrow(/requires --base/u);
    expect(ratchet.parseRatchetArgs(["--base", "HEAD", "--no-merge-base"])).toMatchObject({
      base: "HEAD",
      mergeBase: false,
    });
    expect(ratchet.parseRatchetArgs(["--base", "HEAD"]).mergeBase).toBe(true);
  });

  it("rejects missing paths whose names resemble successful batch headers", () => {
    const { root } = gitRepo("openclaw-shrink-ratchet-missing-");
    expect(() => ratchet.loadRatchetSources(root, ["src/missing blob 0\n\n.ts"])).toThrow(
      /Could not read staged source/u,
    );
  });

  it("parses commented count baselines without sorting them", () => {
    expect([...ratchet.parseRatchetCounts("# baseline\nb\t2\na\t1\n", "counts.txt")]).toEqual([
      ["b", 2],
      ["a", 1],
    ]);
  });

  it("loads worktree, index, and reference snapshots beyond the Git pipe limit", () => {
    const { root, git } = gitRepo("openclaw-shrink-ratchet-git-");
    const baselinePath = "baseline.txt";
    const absolutePath = path.join(root, baselinePath);
    const padding = `#${"x".repeat(2 * 1024 * 1024)}\n`;
    fs.writeFileSync(absolutePath, padding + "1\n");
    git("add", baselinePath);
    git("-c", "user.name=OpenClaw", "-c", "user.email=test@openclaw.local", "commit", "-m", "base");
    fs.writeFileSync(absolutePath, padding + "2\n");
    git("add", baselinePath);
    fs.writeFileSync(absolutePath, padding + "3\n");
    const parse = (source: string) => ratchet.parseRatchetScalar(source, baselinePath);

    expect(ratchet.loadRatchetSnapshot(root, baselinePath, false, parse)).toBe(3);
    expect(ratchet.loadRatchetSnapshot(root, baselinePath, true, parse)).toBe(2);
    expect(ratchet.loadRatchetReference(root, "HEAD", baselinePath, parse)).toBe(1);
    expect(ratchet.loadRatchetReference(root, "HEAD", "missing.txt", parse)).toBeNull();
    expect(() => ratchet.loadRatchetReference(root, "missing-ref", baselinePath, parse)).toThrow();
    const origin = path.join(tempDirs.make("ratchet-origin-"), "repo.git");
    git("clone", "--bare", root, origin);
    git("-C", origin, "config", "uploadpack.allowFilter", "true");
    const remoteOnly = execFileSync(
      "git",
      [
        "-C",
        origin,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "unprepared comparison",
      ],
      { encoding: "utf8" },
    ).trim();
    git("-C", origin, "update-ref", "refs/heads/unprepared", remoteOnly);
    git("remote", "add", "origin", origin);
    git("config", "remote.origin.promisor", "true");
    git("config", "remote.origin.partialclonefilter", "blob:none");
    expect(() =>
      ratchet.resolveRatchetBase(root, {
        base: remoteOnly,
        staged: false,
        mergeBase: false,
      }),
    ).toThrow("Could not resolve ratchet base ref");
  });

  it("compares path sets without permitting growth", () => {
    expect(ratchet.compareRatchetSets(["z", "b", "c"], new Set(["x", "a", "b"]))).toEqual({
      added: ["c", "z"],
      removed: ["a", "x"],
    });
  });

  function countOptions(current: ReadonlyMap<string, number>) {
    return {
      baselinePath: "counts.txt",
      baselineHeader: "# Counts\n",
      renameSourceRoots: ["src"],
      collectCurrent: () => current,
      countAtRef: () => 0,
      messages: {
        increaseTitle: "Counts increased",
        expansionTitle: "Allowances expanded",
        guidance: "Remove new counts",
        countNoun: "calls",
        successTitle: "Counts OK",
      },
    };
  }

  it("skips rename discovery for empty base allowances without permitting growth", () => {
    const { root, git } = gitRepo("openclaw-ratchet-empty-");
    fs.writeFileSync(path.join(root, "counts.txt"), "# Counts\n");
    git("add", ".");
    git(
      "-c",
      "user.name=OpenClaw",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "base",
    );
    const commands = vi.mocked(execFileSync);
    commands.mockClear();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const current = new Map<string, number>();
    const options = {
      ...countOptions(current),
      approvedTransfers: new Map([["src/new.ts", 1]]),
    };
    const run = () => ratchet.runPerFileCountRatchet(root, ["--base", "HEAD"], options);
    const renameCalls = () =>
      commands.mock.calls.filter(
        ([, args]) => Array.isArray(args) && args.includes("--find-renames"),
      );
    try {
      expect(run()).toBe(0);
      expect(renameCalls()).toHaveLength(0);

      current.set("src/new.ts", 1);
      expect(run()).toBe(1);
      expect(errors.mock.calls.flat().join("\n")).toContain("Counts increased");

      fs.writeFileSync(path.join(root, "counts.txt"), "src/new.ts\t1\n");
      expect(run()).toBe(1);
      expect(errors.mock.calls.flat().join("\n")).toContain("Allowances expanded");
      expect(renameCalls()).toHaveLength(0);
    } finally {
      errors.mockRestore();
      log.mockRestore();
    }
  });

  it("retains staged rename credit for nonempty base allowances", () => {
    const { root, git } = gitRepo("openclaw-ratchet-rename-");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/old.ts"), "export const value = 1;\n");
    fs.writeFileSync(path.join(root, "counts.txt"), "src/old.ts\t1\n");
    git("add", ".");
    git(
      "-c",
      "user.name=OpenClaw",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "base",
    );
    fs.renameSync(path.join(root, "src/old.ts"), path.join(root, "src/new.ts"));
    fs.writeFileSync(path.join(root, "counts.txt"), "src/new.ts\t1\n");
    git("add", "--all");
    const commands = vi.mocked(execFileSync);
    commands.mockClear();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const current = new Map([["src/new.ts", 1]]);
    const run = () =>
      ratchet.runPerFileCountRatchet(root, ["--base", "HEAD", "--staged"], countOptions(current));
    try {
      expect(run()).toBe(0);
      expect(
        commands.mock.calls.filter(
          ([, args]) => Array.isArray(args) && args.includes("--find-renames"),
        ),
      ).toHaveLength(1);
      current.set("src/new.ts", 2);
      expect(run()).toBe(1);
      expect(errors.mock.calls.flat().join("\n")).toContain("Counts increased");
    } finally {
      errors.mockRestore();
      log.mockRestore();
    }
  });
});
