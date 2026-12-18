import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as check from "../../scripts/lib/check-sources.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});
function gitRepo(prefix: string, format?: string) {
  const root = tempDirs.make(prefix);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", ...(format ? [`--object-format=${format}`] : []));
  return { root, git };
}

describe("check-sources", () => {
  it.each([undefined, "refs/check-test-replace/"])(
    "preserves replacement objects in %s",
    (namespace) => {
      vi.stubEnv("GIT_NO_REPLACE_OBJECTS", undefined);
      vi.stubEnv("GIT_REPLACE_REF_BASE", namespace);
      const { root, git } = gitRepo("openclaw-check-replace-");
      const original = "original\n";
      const replacement = "replaced\n";
      fs.writeFileSync(path.join(root, "source.ts"), original);
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      fs.writeFileSync(path.join(root, "replacement"), replacement);
      const resolve = (...args: string[]) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git(
        "replace",
        resolve("rev-parse", "HEAD:source.ts"),
        resolve("hash-object", "-w", "replacement"),
      );
      expect(check.loadCheckSources(root, ["source.ts"], "HEAD").get("source.ts")).toBe(
        replacement,
      );
    },
  );

  it("requires an explicit base when the caller supplies prepared ancestry", () => {
    expect(() => check.parseCheckArgs(["--no-merge-base"])).toThrow(/requires --base/u);
    expect(check.parseCheckArgs(["--base", "HEAD", "--no-merge-base"])).toMatchObject({
      base: "HEAD",
      mergeBase: false,
    });
    expect(check.parseCheckArgs(["--base", "HEAD"]).mergeBase).toBe(true);
  });

  it("reads the index rather than the worktree and rejects missing files", () => {
    const { root, git } = gitRepo("openclaw-check-sources-");
    const file = "source.ts";
    fs.writeFileSync(path.join(root, file), "index");
    git("add", file);
    fs.writeFileSync(path.join(root, file), "worktree");
    expect(check.loadCheckSources(root, [file]).get(file)).toBe("index");
    expect(() => check.loadCheckSources(root, ["missing.ts"])).toThrow(/Could not read staged/u);
  });
  it("does not fetch an unprepared comparison base", () => {
    const { root, git } = gitRepo("openclaw-check-source-base-");
    fs.writeFileSync(path.join(root, "source.ts"), "base");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
    const origin = path.join(tempDirs.make("check-origin-"), "repo.git");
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
      check.resolveCheckBase(root, {
        base: remoteOnly,
        staged: false,
        mergeBase: false,
      }),
    ).toThrow("Could not resolve check base ref");
  });
});
