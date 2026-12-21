import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ratchet from "../../scripts/lib/shrink-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

function gitRepo(prefix: string, format?: string) {
  const root = tempDirs.make(prefix);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", ...(format ? [`--object-format=${format}`] : []));
  return { root, git };
}

describe("shrink-ratchet", () => {
  it("keeps index checks, pruning and release runs strict when main CI reports debt", () => {
    const args = { staged: false, prune: false };
    const env = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_BASE_REF: "main",
    };
    expect(ratchet.reportsMainRatchets(args, env)).toBe(true);
    expect(ratchet.reportsMainRatchets({ ...args, staged: true }, env)).toBe(false);
    expect(ratchet.reportsMainRatchets({ ...args, prune: true }, env)).toBe(false);
    expect(
      ratchet.reportsMainRatchets(args, { ...env, GITHUB_BASE_REF: "release/2026.11.4" }),
    ).toBe(false);
    const main = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_REF: "refs/heads/main",
    };
    expect(ratchet.reportsMainRatchets(args, main)).toBe(true);
    expect(
      ratchet.reportsMainRatchets(args, { ...main, GITHUB_EVENT_NAME: "workflow_dispatch" }),
    ).toBe(false);
  });

  it.each(["sha1", "sha256"])(
    "requires an exact %s commit and benchmarks the selected checkout",
    (format) => {
      const { root, git } = gitRepo("openclaw-ratchet-benchmark-", format);
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "src/value.ts"), "export const value = 1;\n");
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const resolve = (ref: string) =>
        execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
      const run = (base: string, ...args: string[]) =>
        execFileSync(
          process.execPath,
          [
            "--import",
            pathToFileURL(path.resolve("scripts/tsx.mjs")).href,
            path.resolve("scripts/perf/ci-ratchet-source-read-measure.mts"),
            "--base",
            base,
            ...args,
          ],
          { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      expect(() => run(resolve("HEAD^{tree}"))).toThrow(/exact commit SHA/u);
      expect(JSON.parse(run(resolve("HEAD")))).toMatchObject({
        files: 1,
        identical: 1,
        changedBytes: 0,
      });
      expect(JSON.parse(run(resolve("HEAD"), "--all-changed"))).toMatchObject({ identical: 0 });
      fs.writeFileSync(path.join(root, "src/value.ts"), "export const value = 1;");
      expect(() => run(resolve("HEAD"), "--all-changed")).toThrow(/still match the base/u);
      fs.renameSync(path.join(root, "src/value.ts"), path.join(root, "src/renamed.ts"));
      expect(() => run(resolve("HEAD"), "--all-changed")).toThrow(/no captured sources/u);
    },
  );

  it.each([undefined, "refs/ratchet-test-replace/"])(
    "preserves replacement objects in %s",
    (namespace) => {
      vi.stubEnv("GIT_NO_REPLACE_OBJECTS", undefined);
      vi.stubEnv("GIT_REPLACE_REF_BASE", namespace);
      const { root, git } = gitRepo("openclaw-ratchet-replace-");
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
      expect(ratchet.loadRatchetSources(root, ["source.ts"], "HEAD").get("source.ts")).toBe(
        replacement,
      );
      expect(
        ratchet
          .loadRatchetSources(root, ["source.ts"], "HEAD", new Map([["source.ts", original]]))
          .get("source.ts"),
      ).toBe(replacement);
    },
  );

  it.each(["sha1", "sha256"])("reuses captured text only for identical %s blobs", (format) => {
    vi.stubEnv("GIT_REPLACE_REF_BASE", undefined);
    vi.stubEnv("GIT_NAMESPACE", undefined);
    const { root, git } = gitRepo("openclaw-ratchet-reuse-", format);
    git("config", "core.autocrlf", "false");
    const texts = new Map([
      ["changed.ts", "original\n"],
      ["unicode name.ts", "export const text = '☃';\r\n"],
      ["empty.ts", ""],
    ]);
    for (const [file, text] of texts) {
      fs.writeFileSync(path.join(root, file), text);
    }
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
    const captured = new Map(texts).set("changed.ts", "modified\n");
    const changedOid = execFileSync("git", ["rev-parse", "HEAD:changed.ts"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    vi.mocked(execFileSync).mockClear();
    expect([...ratchet.loadRatchetSources(root, [...texts.keys()], "HEAD", captured)]).toEqual([
      ...texts,
    ]);
    const reads = vi
      .mocked(execFileSync)
      .mock.calls.filter(([, args]) => args?.includes("--batch"));
    expect(reads).toHaveLength(1);
    expect(reads[0]![2]).toMatchObject({ input: `${changedOid}\0` });
    vi.mocked(execFileSync).mockClear();
    expect([...ratchet.loadRatchetSources(root, [...texts.keys()], "HEAD", texts)]).toEqual([
      ...texts,
    ]);
    expect(
      vi.mocked(execFileSync).mock.calls.filter(([, args]) => args?.includes("--batch")),
    ).toEqual([]);
    vi.mocked(execFileSync).mockClear();
    const changed = new Map([...texts].map(([file, text]) => [file, text + "\n"]));
    expect([...ratchet.loadRatchetSources(root, [...texts.keys()], "HEAD", changed)]).toEqual([
      ...texts,
    ]);
    const changedReads = vi
      .mocked(execFileSync)
      .mock.calls.filter(([, args]) => args?.includes("--batch"));
    expect(changedReads).toHaveLength(1);
    expect(changedReads[0]![2]).toMatchObject({ input: expect.not.stringContaining("HEAD:") });
  });

  it("does not reuse blobs through lossy filename decoding", () => {
    const { root } = gitRepo("openclaw-ratchet-filename-");
    const text = "export const value = 1;\n";
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: text,
      encoding: "utf8",
    }).trim();
    const tree = execFileSync("git", ["mktree", "-z"], {
      cwd: root,
      input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), Buffer.from([0xff, 0])]),
      encoding: "utf8",
    }).trim();
    const file = "\ufffd";
    expect(() => ratchet.loadRatchetSources(root, [file], tree)).toThrow(/Could not read/u);
    expect(() => ratchet.loadRatchetSources(root, [file], tree, new Map([[file, text]]))).toThrow(
      /Could not read/u,
    );
  });

  it("requires an explicit base when the caller supplies prepared ancestry", () => {
    expect(() => ratchet.parseRatchetArgs(["--no-merge-base"])).toThrow(/requires --base/u);
    expect(ratchet.parseRatchetArgs(["--base", "HEAD", "--no-merge-base"])).toMatchObject({
      base: "HEAD",
      mergeBase: false,
    });
    expect(ratchet.parseRatchetArgs(["--base", "HEAD"]).mergeBase).toBe(true);
  });

  it.each([false, true])(
    "rejects missing paths resembling batch headers with captured=%s",
    (captured) => {
      const { root } = gitRepo("openclaw-shrink-ratchet-missing-");
      const file = "src/missing blob 0\n\n.ts";
      expect(() =>
        ratchet.loadRatchetSources(root, [file], "", captured ? new Map([[file, ""]]) : undefined),
      ).toThrow(/Could not read staged source/u);
    },
  );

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
});
