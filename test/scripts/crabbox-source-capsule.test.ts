import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareCrabboxSourceCapsule,
  type CrabboxSourceCapsule,
} from "../../scripts/crabbox-source-capsule.mts";
import { createMirrorStaging } from "../../scripts/crabbox-staging.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
  return { ...childProcess, execFileSync: vi.fn(childProcess.execFileSync) };
});

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync) };
});

vi.mock("../../scripts/crabbox-staging.mts", async (importOriginal) => {
  const staging = await importOriginal<typeof import("../../scripts/crabbox-staging.mts")>();
  return { ...staging, createMirrorStaging: vi.fn(staging.createMirrorStaging) };
});

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Git owns this fixture's eligibility. The existing wrapper integration suite
// separately exercises Crabbox's privacy policy and receiver boundary.
const selectSource = String.raw`
const {execFileSync}=require("node:child_process");
const files=[...new Set(execFileSync("git",["ls-files","--cached","--others","--exclude-standard","-z"],{encoding:"utf8"}).split("\0").filter(Boolean))];
process.stdout.write(JSON.stringify({candidate:{files:files.length},topFiles:files.map(path=>({path}))}));
`;

function fixture(extraFiles: Record<string, string> = {}) {
  const root = temporary.make("openclaw-capsule-mirror-");
  const repository = join(root, "repository");
  const home = join(root, "home");
  const syncRoot = join(root, "staging");
  mkdirSync(repository);
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...createNestedGitEnv(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, "state"),
    GIT_CONFIG_GLOBAL: join(home, "empty-global"),
    GIT_CONFIG_SYSTEM: join(home, "empty-system"),
    GIT_CONFIG_COUNT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
  };
  delete env.GIT_CONFIG_PARAMETERS;
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git(repository, "init", "--quiet", "--initial-branch=main", "--template=");
  git(repository, "remote", "add", "origin", "https://example.invalid/fixture.git");
  git(repository, "config", "core.fileMode", "true");
  for (const [path, content] of Object.entries({
    ".gitignore": "*.secret\n*.ignored\n",
    "stable.txt": "untouched bytes\n",
    "change.txt": "original bytes\n",
    "deleted.txt": "deleted bytes\n",
    ...extraFiles,
  })) {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    writeFileSync(join(repository, path), content);
  }
  git(repository, "add", "-A");
  git(repository, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  for (const key of [
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_DATE",
  ]) {
    vi.stubEnv(key, env[key]);
  }
  vi.stubEnv("CRABBOX_CONFIG", undefined);
  const prepare = (reuseMirror = true, afterSelection = "", repoRoot = repository) =>
    prepareCrabboxSourceCapsule({
      repoRoot,
      syncRoot,
      base: "HEAD",
      reuseMirror,
      syncPlan: { command: process.execPath, args: ["-e", selectSource + afterSelection] },
    });
  const paths = (capsule: CrabboxSourceCapsule) =>
    git(capsule.directory, "ls-tree", "-r", "--name-only", capsule.tree).split("\n");
  const expectColdEquivalent = (warm: CrabboxSourceCapsule) => {
    const cold = prepare(false);
    try {
      expect({ tree: warm.tree, carrier: warm.carrier, digest: warm.digest }).toEqual({
        tree: cold.tree,
        carrier: cold.carrier,
        digest: cold.digest,
      });
      expect(readFileSync(warm.bundlePath)).toEqual(readFileSync(cold.bundlePath));
    } finally {
      cold.cleanup();
    }
  };
  return { root, repository, home, env, syncRoot, git, prepare, paths, expectColdEquivalent };
}

function fileIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, size: stat.size };
}

function expectNoEmptyGitBatches() {
  for (const [command, args, options] of vi.mocked(execFileSync).mock.calls) {
    if (
      command === "git" &&
      ((args?.includes("update-index") && args.includes("--index-info")) ||
        (args?.includes("hash-object") &&
          (args.includes("--stdin") || args.includes("--stdin-paths"))))
    ) {
      expect(options?.input, args.join(" ")).not.toBe("");
    }
  }
}

describe.skipIf(process.platform === "win32")("persistent Crabbox source capsules", () => {
  it("keeps the ordinary sync delta small without changing the sealed source", () => {
    const f = fixture();
    const base = f.git(f.repository, "rev-parse", "HEAD");
    mkdirSync(join(f.repository, "committed"));
    for (let index = 0; index < 201; index++) {
      writeFileSync(join(f.repository, "committed", `${index}.txt`), `committed ${index}\n`);
    }
    f.git(f.repository, "add", "committed");
    f.git(f.repository, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "ahead");
    const source = f.git(f.repository, "rev-parse", "HEAD");
    writeFileSync(join(f.repository, "change.txt"), "dirty source\n");
    const prepare = (syncMainFromSource: boolean, reuseMirror: boolean) =>
      prepareCrabboxSourceCapsule({
        repoRoot: f.repository,
        syncRoot: f.syncRoot,
        base,
        reuseMirror,
        syncMainFromSource,
        syncPlan: { command: process.execPath, args: ["-e", selectSource] },
      });
    const original = prepare(false, true);
    const bundle = readFileSync(original.bundlePath);
    try {
      expect(f.git(original.directory, "rev-parse", "main")).toBe(base);
      expect(
        f.git(original.directory, "diff", "--name-only", "main").split("\n").length,
      ).toBeGreaterThan(200);
    } finally {
      original.cleanup();
    }
    for (const reuseMirror of [true, false]) {
      const capsule = prepare(true, reuseMirror);
      try {
        expect(f.git(capsule.directory, "rev-parse", "main")).toBe(source);
        expect(f.git(capsule.directory, "diff", "--name-only", "main").split("\n")).toEqual([
          ".openclaw-crabbox-changed-gate.bundle",
          "change.txt",
        ]);
        expect(capsule).toMatchObject({
          sourceSha: source,
          baseSha: base,
          tree: original.tree,
          carrier: original.carrier,
          digest: original.digest,
        });
        expect(readFileSync(capsule.bundlePath)).toEqual(bundle);
      } finally {
        capsule.cleanup();
      }
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("freezes empty source (mirror=%s, empty base=%s)", (mirror, emptyBase) => {
    const f = fixture();
    const deleted = f.git(f.repository, "ls-files").split("\n");
    f.git(f.repository, "rm", "-r", "--", ".");
    if (emptyBase) {
      f.git(f.repository, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "empty");
    }
    const capsule = f.prepare(mirror);
    try {
      expect(f.git(capsule.directory, "ls-tree", "-r", capsule.tree)).toBe("");
      expect(
        JSON.parse(f.git(capsule.directory, "show", "-s", "--format=%B", capsule.carrier)),
      ).toEqual({ deleted: emptyBase ? [] : deleted });
    } finally {
      capsule.cleanup();
    }
  });

  it.each([false, true])("observes cold source only while copying (mirror=%s)", (mirror) => {
    const f = fixture({ ".gitignore": "*.secret\n*.ignored\n.crabboxignore\n" });
    writeFileSync(join(f.repository, "new.txt"), "new source\n");
    writeFileSync(join(f.repository, ".crabboxignore"), "private.secret\n");
    writeFileSync(join(f.repository, "private.secret"), "synthetic private source\n");
    vi.mocked(lstatSync).mockClear();
    vi.mocked(execFileSync).mockClear();
    const capsule = f.prepare(mirror);
    try {
      expectNoEmptyGitBatches();
      for (const path of [
        "stable.txt",
        "new.txt",
        ".crabboxignore",
        ".crabbox.yaml",
        "crabbox.yaml",
      ]) {
        expect(
          vi.mocked(lstatSync).mock.calls.filter(([file]) => file === join(f.repository, path)),
          path,
        ).toHaveLength(1);
      }
      expect(
        vi
          .mocked(lstatSync)
          .mock.calls.filter(([file]) => file === join(f.repository, "private.secret")),
      ).toHaveLength(0);
      expect(readFileSync(join(capsule.directory, "new.txt"), "utf8")).toBe("new source\n");
      expect(f.paths(capsule)).not.toContain(".crabboxignore");
      expect(f.paths(capsule)).not.toContain("private.secret");
    } finally {
      capsule.cleanup();
    }
  });

  it("records fresh copied source after retention and skips newly ineligible paths", async () => {
    const f = fixture();
    writeFileSync(join(f.repository, "future.txt"), "initially eligible source\n");
    const first = f.prepare();
    first.cleanup();
    writeFileSync(join(f.repository, ".gitignore"), "*.secret\n*.ignored\nfuture.txt\n");
    writeFileSync(join(f.repository, "change.txt"), "retention observation\n");
    writeFileSync(join(f.repository, "new.txt"), "arriving source\n");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let replaced = false;
    vi.mocked(lstatSync).mockClear();
    vi.mocked(lstatSync).mockImplementation(((...args: Parameters<typeof lstatSync>) => {
      const result = fs.lstatSync(...args);
      if (args[0] === join(f.repository, "change.txt") && !replaced) {
        replaced = true;
        writeFileSync(join(f.repository, "change.txt"), "copy-consumed source\n");
      }
      return result;
    }) as typeof lstatSync);
    try {
      const warm = f.prepare();
      try {
        expect(replaced).toBe(true);
        for (const [path, calls] of [
          ["stable.txt", 1],
          ["change.txt", 2],
          ["new.txt", 1],
          ["future.txt", 0],
        ] as const) {
          expect(
            vi.mocked(lstatSync).mock.calls.filter(([file]) => file === join(f.repository, path)),
            path,
          ).toHaveLength(calls);
        }
        expect(readFileSync(join(warm.directory, "change.txt"), "utf8")).toBe(
          "copy-consumed source\n",
        );
        expect(f.paths(warm)).not.toContain("future.txt");
        f.expectColdEquivalent(warm);
      } finally {
        warm.cleanup();
      }
      const copied = fileIdentity(join(warm.directory, "change.txt"));
      vi.mocked(lstatSync).mockClear();
      const retained = f.prepare();
      try {
        expect(
          vi
            .mocked(lstatSync)
            .mock.calls.filter(([file]) => file === join(f.repository, "change.txt")),
        ).toHaveLength(1);
        expect(fileIdentity(join(retained.directory, "change.txt"))).toEqual(copied);
      } finally {
        retained.cleanup();
      }
    } finally {
      vi.mocked(lstatSync).mockReset();
    }
  });

  it.each(["initial allocation", "cold rebuild"])(
    "rejects an unrecorded mirror before freezing during %s",
    async (allocation) => {
      const f = fixture();
      if (allocation === "cold rebuild") {
        const first = f.prepare();
        first.cleanup();
        writeFileSync(join(first.directory, "stable.txt"), "corrupted cached bytes\n");
      }
      const actual = await vi.importActual<typeof import("../../scripts/crabbox-staging.mts")>(
        "../../scripts/crabbox-staging.mts",
      );
      let unrecordedRoot: string | undefined;
      const rejectRecording = (...args: Parameters<typeof createMirrorStaging>) => {
        const mirror = actual.createMirrorStaging(...args);
        if (!mirror) {
          throw new Error("fixture requires a mirror allocation");
        }
        mirror.staging.recorded = false;
        unrecordedRoot = mirror.staging.root;
        return mirror;
      };
      const allocate = vi.mocked(createMirrorStaging);
      if (allocation === "cold rebuild") {
        allocate.mockImplementationOnce(actual.createMirrorStaging);
      }
      allocate.mockImplementationOnce(rejectRecording);
      const selected = join(f.root, "selected");
      expect(() =>
        f.prepare(true, `require("node:fs").writeFileSync(${JSON.stringify(selected)}, "ran");`),
      ).toThrow("source mirror requires recorded staging");
      expect(unrecordedRoot).toBeDefined();
      expect(existsSync(unrecordedRoot!)).toBe(false);
      expect(existsSync(selected)).toBe(false);
    },
  );

  it("keeps unchanged files and a warm index while updating eligibility and raw source bytes", () => {
    const f = fixture({ "rename.txt": "renamed source\n" });
    writeFileSync(join(f.repository, "future.txt"), "initial untracked bytes\n");
    writeFileSync(join(f.repository, "promoted.ignored"), "initially ignored bytes\n");
    writeFileSync(join(f.repository, "staged.ignored"), "staged ignored bytes\r\n");
    writeFileSync(join(f.repository, "credentials.secret"), "synthetic secret\n");
    f.git(f.repository, "add", "--force", "staged.ignored");
    const first = f.prepare();
    const directory = first.directory;
    const initialPaths = f.paths(first);
    const before = new Map(initialPaths.map((path) => [path, fileIdentity(join(directory, path))]));
    expect(initialPaths).toContain("staged.ignored");
    expect(existsSync(join(directory, "credentials.secret"))).toBe(false);
    first.cleanup();

    const arrivingSecret = join(f.repository, "arriving.secret");
    vi.mocked(lstatSync).mockClear();
    vi.mocked(execFileSync).mockClear();
    const unchanged = f.prepare(
      true,
      `require("node:fs").writeFileSync(${JSON.stringify(arrivingSecret)},"synthetic secret");`,
    );
    try {
      expectNoEmptyGitBatches();
      // One pre-Git integrity check and one shared final seal per retained file.
      expect(
        vi.mocked(lstatSync).mock.calls.filter(([path]) => path === join(directory, "stable.txt")),
      ).toHaveLength(2);
      expect(unchanged.directory).toBe(directory);
      for (const [path, identity] of before) {
        expect(fileIdentity(join(directory, path)), path).toEqual(identity);
      }
      expect(existsSync(arrivingSecret)).toBe(true);
      expect(existsSync(join(directory, "arriving.secret"))).toBe(false);
      expect(f.git(directory, "diff", "--name-only", "-z")).toBe("");
      expect(f.git(directory, "ls-files", "--debug", "stable.txt")).toMatch(/size: [1-9]\d*/u);
    } finally {
      unchanged.cleanup();
    }

    writeFileSync(join(f.repository, "change.txt"), "updated raw bytes\r\n");
    writeFileSync(join(f.repository, ".gitignore"), "*.secret\n*.ignored\nfuture.txt\n");
    writeFileSync(join(f.repository, "new.txt"), "new untracked bytes\n");
    renameSync(join(f.repository, "rename.txt"), join(f.repository, "renamed.txt"));
    f.git(f.repository, "add", "--force", "promoted.ignored");
    rmSync(join(f.repository, "deleted.txt"));
    const warm = f.prepare();
    try {
      expect(warm.directory).toBe(directory);
      for (const path of ["stable.txt", "staged.ignored"]) {
        expect(fileIdentity(join(directory, path)), path).toEqual(before.get(path));
      }
      for (const path of [".gitignore", "change.txt"]) {
        expect(fileIdentity(join(directory, path)), path).not.toEqual(before.get(path));
      }
      expect(readFileSync(join(directory, "change.txt"), "utf8")).toBe("updated raw bytes\r\n");
      expect(f.paths(warm)).toEqual([
        ".gitignore",
        "change.txt",
        "new.txt",
        "promoted.ignored",
        "renamed.txt",
        "stable.txt",
        "staged.ignored",
      ]);
      for (const path of ["credentials.secret", "deleted.txt", "future.txt", "rename.txt"]) {
        expect(existsSync(join(directory, path)), path).toBe(false);
      }
      f.expectColdEquivalent(warm);
    } finally {
      warm.cleanup();
    }
  });

  it("stays warm after native sync writes the transport index tree", () => {
    const f = fixture();
    const first = f.prepare();
    // Crabbox's SSH sync records the checkout's index tree before rsync.
    f.git(first.directory, "write-tree");
    first.cleanup();
    writeFileSync(join(f.repository, "change.txt"), "edited bytes\n");
    const second = f.prepare();
    try {
      expect(second.directory).toBe(first.directory);
      expect(readFileSync(join(second.directory, "change.txt"), "utf8")).toBe("edited bytes\n");
    } finally {
      second.cleanup();
    }
  });

  it.each(["commit", "ref", "Git directory"] as const)(
    "updates the retained source %s with the required mirror identity",
    (identity) => {
      const f = fixture();
      const first = f.prepare();
      const stable = fileIdentity(join(first.directory, "stable.txt"));
      first.cleanup();
      if (identity === "commit") {
        writeFileSync(join(f.repository, "change.txt"), "committed newer bytes\r\n");
        f.git(f.repository, "add", "change.txt");
        f.git(f.repository, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "next head");
      } else if (identity === "ref") {
        f.git(f.repository, "branch", "-m", "another-ref");
      } else {
        const gitDir = join(f.root, "relocated-git");
        renameSync(join(f.repository, ".git"), gitDir);
        writeFileSync(join(f.repository, ".git"), `gitdir: ${gitDir}\n`);
      }
      const head = f.git(f.repository, "rev-parse", "HEAD");
      const next = f.prepare();
      try {
        if (identity === "commit") {
          expect(head).not.toBe(first.sourceSha);
          expect(next.directory).toBe(first.directory);
          expect(fileIdentity(join(next.directory, "stable.txt"))).toEqual(stable);
          expect(next.sourceSha).toBe(head);
          expect(readFileSync(join(next.directory, "change.txt"), "utf8")).toBe(
            "committed newer bytes\r\n",
          );
          const receipt: unknown = JSON.parse(
            readFileSync(join(next.staging.root, "staging.json"), "utf8"),
          );
          expect(receipt).toHaveProperty("witness", {
            gitDir: f.git(f.repository, "rev-parse", "--path-format=absolute", "--git-common-dir"),
            ref: "refs/heads/main",
            commit: head,
          });
        } else {
          expect(next.directory).not.toBe(first.directory);
          expect(next.sourceSha).toBe(first.sourceSha);
        }
        f.expectColdEquivalent(next);
      } finally {
        next.cleanup();
      }
    },
  );

  it("preserves symlink bytes, executable mode, and missing sparse entries across reuse", () => {
    const f = fixture({ "sparse.txt": "sparse source bytes\n" });
    symlinkSync("stable.txt", join(f.repository, "link"));
    f.git(f.repository, "add", "link");
    const first = f.prepare();
    first.cleanup();
    rmSync(join(f.repository, "link"));
    symlinkSync("change.txt", join(f.repository, "link"));
    chmodSync(join(f.repository, "change.txt"), 0o755);
    f.git(f.repository, "update-index", "--skip-worktree", "sparse.txt");
    rmSync(join(f.repository, "sparse.txt"));
    const warm = f.prepare();
    try {
      expect(warm.directory).toBe(first.directory);
      expect(readlinkSync(join(warm.directory, "link"))).toBe("change.txt");
      expect(lstatSync(join(warm.directory, "change.txt")).mode & 0o111).toBe(0o111);
      expect(readFileSync(join(warm.directory, "sparse.txt"), "utf8")).toBe(
        "sparse source bytes\n",
      );
      expect(f.git(warm.directory, "ls-tree", warm.tree, "link")).toMatch(/^120000 blob /u);
      expect(f.git(warm.directory, "ls-tree", warm.tree, "change.txt")).toMatch(/^100755 blob /u);
      f.expectColdEquivalent(warm);
    } finally {
      warm.cleanup();
    }
  });

  it.each(["ignored file", "file", "symlink"] as const)(
    "restores deleted source as a %s while retaining its original tracking",
    (kind) => {
      const ignored = kind === "ignored file";
      const f = fixture(ignored ? {} : { "ancestor/file.txt": "nested source\n" });
      const path = ignored ? "staged.ignored" : "ancestor";
      const removedPath = ignored ? path : "ancestor/file.txt";
      const source = join(f.repository, path);
      const bytes = ignored ? "restored ignored source\r\n" : "replacement source\n";
      if (ignored) {
        writeFileSync(source, "initial ignored source\n");
        f.git(f.repository, "add", "--force", path);
      }
      const first = f.prepare();
      first.cleanup();
      rmSync(source, { recursive: true });
      const deleted = f.prepare();
      try {
        expect(deleted.directory).toBe(first.directory);
        expect(f.paths(deleted)).not.toContain(removedPath);
      } finally {
        deleted.cleanup();
      }
      if (kind !== "symlink") {
        writeFileSync(source, bytes);
      } else {
        symlinkSync("stable.txt", source);
      }
      const replacement = f.prepare();
      try {
        expect(replacement.directory).toBe(first.directory);
        const mirrored = join(replacement.directory, path);
        if (kind !== "symlink") {
          expect(readFileSync(mirrored, "utf8")).toBe(bytes);
          expect(lstatSync(mirrored).isFile()).toBe(true);
        } else {
          expect(readlinkSync(mirrored)).toBe("stable.txt");
        }
        const paths = f.paths(replacement);
        expect(paths).toContain(path);
        if (!ignored) {
          expect(paths).not.toContain(removedPath);
        }
        f.expectColdEquivalent(replacement);
      } finally {
        replacement.cleanup();
      }
    },
  );

  it.each([
    "missing file",
    "corrupt file",
    "extra file",
    "corrupt Git config",
    "corrupt Git object",
    "corrupt metadata",
    "missing metadata",
    "hardlink metadata",
    "missing index",
    "hardlink index",
    ...(process.platform === "win32" ? [] : ["symlink index"]),
    "witness mismatch",
  ])("rebuilds an unusable mirror before returning any source: %s", (damage) => {
    const f = fixture();
    const first = f.prepare();
    first.cleanup();
    const victim = join(f.root, "unrelated-file");
    let victimBytes: string | Buffer = "unrelated victim bytes\n";
    if (damage === "missing file") {
      rmSync(join(first.directory, "stable.txt"));
    } else if (damage === "corrupt file") {
      writeFileSync(join(first.directory, "stable.txt"), "corrupted cached bytes\n");
    } else if (damage === "extra file") {
      writeFileSync(join(first.directory, "unexpected.txt"), "outside-owner bytes\n");
    } else if (damage === "corrupt Git config") {
      writeFileSync(join(first.directory, ".git", "config"), "invalid Git configuration\n");
    } else if (damage === "corrupt Git object") {
      const object = join(
        first.directory,
        ".git",
        "objects",
        first.carrier.slice(0, 2),
        first.carrier.slice(2),
      );
      const mode = lstatSync(object).mode & 0o777;
      chmodSync(object, 0o600);
      writeFileSync(object, "corrupted private Git object\n");
      chmodSync(object, mode);
    } else if (damage === "missing index") {
      rmSync(join(first.directory, ".git", "mirror-candidate-index"));
    } else if (damage === "symlink index" || damage === "hardlink index") {
      writeFileSync(victim, victimBytes);
      const index = join(first.directory, ".git", "index");
      rmSync(index);
      if (damage === "symlink index") {
        symlinkSync(victim, index);
      } else {
        linkSync(victim, index);
      }
    } else if (damage === "witness mismatch") {
      const receiptPath = join(first.staging.root, "staging.json");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        witness: { commit: string };
      };
      receipt.witness.commit = "0".repeat(40);
      writeFileSync(receiptPath, JSON.stringify(receipt));
    } else if (damage === "hardlink metadata") {
      const metadata = join(first.staging.root, "mirror.sqlite");
      // Preserve the sealed database bytes so only the shared-inode guard can
      // prevent SQLite from opening and updating the independent victim.
      victimBytes = readFileSync(metadata);
      writeFileSync(victim, victimBytes);
      rmSync(metadata);
      linkSync(victim, metadata);
    } else {
      const metadata = join(first.staging.root, "mirror.sqlite");
      if (damage === "missing metadata") {
        rmSync(metadata);
      } else {
        writeFileSync(metadata, "not a SQLite database\n");
      }
    }
    const rebuilt = f.prepare();
    try {
      expect(rebuilt.directory).not.toBe(first.directory);
      expect(readFileSync(join(rebuilt.directory, "stable.txt"), "utf8")).toBe("untouched bytes\n");
      expect(rebuilt.tree).toBe(first.tree);
      if (["symlink index", "hardlink index", "hardlink metadata"].includes(damage)) {
        expect(readFileSync(victim)).toEqual(Buffer.from(victimBytes));
      }
    } finally {
      rebuilt.cleanup();
    }
  });

  it("keeps an outstanding capsule immutable and visibly falls back through a worktree alias", () => {
    const f = fixture();
    const alias = join(f.root, "alias");
    symlinkSync(f.repository, alias, process.platform === "win32" ? "junction" : "dir");
    const first = f.prepare();
    let second: CrabboxSourceCapsule | undefined;
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(join(f.repository, "change.txt"), "concurrent newer source\n");
      second = f.prepare(true, "", alias);
      expect(second.directory).not.toBe(first.directory);
      expect(readFileSync(join(first.directory, "change.txt"), "utf8")).toBe("original bytes\n");
      expect(readFileSync(join(second.directory, "change.txt"), "utf8")).toBe(
        "concurrent newer source\n",
      );
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toMatch(
        /mirror.*(?:busy|in use|locked).*(?:cold|fresh) capsule/is,
      );
    } finally {
      second?.cleanup();
      first.cleanup();
    }
    const next = f.prepare();
    try {
      expect(next.directory).toBe(first.directory);
      expect(readFileSync(join(next.directory, "change.txt"), "utf8")).toBe(
        "concurrent newer source\n",
      );
    } finally {
      next.cleanup();
    }
  });

  it("rejects frozen mirror bytes changed outside their owner", () => {
    const f = fixture();
    const first = f.prepare();
    first.cleanup();
    expect(() =>
      f.prepare(true, 'require("node:fs").writeFileSync("stable.txt","raced edit\\n");'),
    ).toThrow(/changed while freezing/u);
    const next = f.prepare();
    try {
      expect(readFileSync(join(next.directory, "stable.txt"), "utf8")).toBe("untouched bytes\n");
      f.expectColdEquivalent(next);
    } finally {
      next.cleanup();
    }
  });

  it("suppresses configured Git callbacks while preserving a reusable mirror", () => {
    const f = fixture();
    const hooks = join(f.root, "hooks");
    mkdirSync(hooks);
    const hookMarker = join(f.root, "hook-marker");
    const globalMarker = join(f.root, "global-fsmonitor-marker");
    const sourceMarker = join(f.root, "source-fsmonitor-marker");
    const writeCallback = (path: string, marker: string, output = "") => {
      const quoted = `'${marker.replaceAll("'", "'\\''")}'`;
      writeFileSync(path, `#!/bin/sh\nprintf callback >> ${quoted}\n${output}`, { mode: 0o755 });
    };
    writeCallback(join(hooks, "reference-transaction"), hookMarker);
    const globalMonitor = join(f.root, "global-fsmonitor");
    const sourceMonitor = join(f.root, "source-fsmonitor");
    const monitorOutput = "printf 'token\\000/\\000'\n";
    writeCallback(globalMonitor, globalMarker, monitorOutput);
    writeCallback(sourceMonitor, sourceMarker, monitorOutput);
    const globalConfig = join(f.home, ".gitconfig");
    f.env.GIT_CONFIG_GLOBAL = globalConfig;
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    f.git(f.repository, "config", "--global", "core.hooksPath", hooks);
    f.git(f.repository, "config", "--global", "core.fsmonitor", globalMonitor);
    f.git(f.repository, "config", "core.fsmonitor", sourceMonitor);

    const first = f.prepare();
    first.cleanup();
    const warm = f.prepare();
    try {
      expect(warm.directory).toBe(first.directory);
      expect(warm.tree).toBe(first.tree);
      for (const marker of [hookMarker, globalMarker, sourceMarker]) {
        expect(existsSync(marker), marker).toBe(false);
      }
    } finally {
      warm.cleanup();
    }
    // These controls prove Git dispatches each fixture callback when its
    // ordinary configuration is used outside the mirror's protected boundary.
    f.git(f.repository, "update-ref", "refs/heads/hook-control", "HEAD");
    f.git(f.repository, "status", "--porcelain");
    f.git(f.repository, "-c", `core.fsmonitor=${globalMonitor}`, "status", "--porcelain");
    for (const marker of [hookMarker, globalMarker, sourceMarker]) {
      expect(readFileSync(marker, "utf8"), marker).toContain("callback");
    }
  });
});
