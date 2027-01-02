import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { hasNodeErrorCode } from "openclaw/plugin-sdk/path-existence-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureMirrorBaseline,
  containsMirrorHostOnlyPath,
  createMirrorShadowMatcher,
  DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
  isMirrorHostOnlyPath,
  isMirrorWorkdir,
  replaceDirectoryContents,
  stageDirectoryContents,
} from "./mirror.js";
import { expectFiles, writeFiles } from "./openshell-fs.test-support.js";

let fixtureRoot: string;
let source: string;
let target: string;
let outside: string;
beforeEach(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "oc-mir-"));
  source = path.join(fixtureRoot, "src");
  target = path.join(fixtureRoot, "dst");
  outside = path.join(fixtureRoot, "outside");
  await Promise.all([source, target, outside].map((dir) => fs.mkdir(dir)));
});
const replace = (excludeDirs?: readonly string[]) =>
  replaceDirectoryContents({ sourceDir: source, targetDir: target, excludeDirs });

async function expectPathMissing(targetPath: string): Promise<void> {
  const result = fs.lstat(targetPath);
  await expect(result).rejects.toBeInstanceOf(Error);
  await expect(result).rejects.toMatchObject({ code: "ENOENT" });
}

afterEach(async () => {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

describe("replaceDirectoryContents", () => {
  it.each([
    ["hookſ", "hooks"],
    ["git-hookſ", "git-hooks"],
    ["ｈooks", "hooks"],
    [".g\u200cit", ".git"],
    ["nested/.g\u200cit", "nested/.git"],
  ])("uses host filename equivalence for %j", async (spelling, protectedPath) => {
    await writeFiles(source, { [`${spelling}/file.txt`]: "sandbox", "allowed.txt": "allowed" });
    const entry = await fs.lstat(path.join(source, spelling));
    const protectedEntry = await fs
      .lstat(path.join(source, protectedPath))
      .catch((error: unknown) => {
        if (!hasNodeErrorCode(error, "ENOENT")) {
          throw error;
        }
        return undefined;
      });
    const aliases = entry.dev === protectedEntry?.dev && entry.ino === protectedEntry?.ino;

    await stageDirectoryContents({
      sourceDir: source,
      targetDir: outside,
      excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
    });
    const baseline = new Map<string, string>();
    await captureMirrorBaseline(target, { entries: baseline }, target);
    await replaceDirectoryContents({
      sourceDir: source,
      targetDir: target,
      excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
      merge: { baseline, recoveryRoot: fixtureRoot },
    });
    for (const destination of [outside, target]) {
      await expectFiles(destination, { "allowed.txt": "allowed" });
      if (aliases) {
        await expectPathMissing(path.join(destination, spelling));
      } else {
        await expectFiles(destination, { [`${spelling}/file.txt`]: "sandbox" });
      }
    }
    expect(await isMirrorWorkdir(source, spelling.split("/"), false)).toBe(!aliases);

    await writeFiles(target, { [`${protectedPath}/host.txt`]: "host" });
    await fs.rm(path.join(source, spelling), { recursive: true });
    await replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS);
    await expectFiles(target, { [`${protectedPath}/host.txt`]: "host" });
    if (!aliases) {
      await expectPathMissing(path.join(target, spelling));
    }
  });

  it("protects a physical shadow alias but publishes deletions of distinct siblings", async () => {
    const shadow = ".openclaw/sandbox-skills";
    const spelling = ".openclaw/ſandbox-skills";
    await writeFiles(target, { [spelling + "/note"]: "host" });
    await writeFiles(target, { [shadow + "/protected"]: "host" });
    const aliases = (await fs.readdir(path.join(target, ".openclaw"))).length === 1;
    await stageDirectoryContents({ sourceDir: target, targetDir: outside });
    const isShadow = await createMirrorShadowMatcher(target, [shadow]);
    const baseline = new Map<string, string>();
    await captureMirrorBaseline(outside, { entries: baseline, isShadow }, target);
    await replaceDirectoryContents({
      sourceDir: source,
      targetDir: target,
      isShadow,
      merge: { baseline, recoveryRoot: fixtureRoot },
    });
    await expectFiles(target, { [shadow + "/protected"]: "host" });
    if (aliases) {
      await expectFiles(target, { [spelling + "/note"]: "host" });
    } else {
      await expectPathMissing(path.join(target, spelling));
    }
    expect(baseline.has(spelling + "/note")).toBe(!aliases);
  });

  it("reports an inconclusive shadow lookup instead of silently skipping a new file", async () => {
    const relative = ".openclaw/résumé.txt";
    const parent = path.join(target, ".openclaw");
    await fs.mkdir(parent);
    await writeFiles(source, { [relative]: "sandbox save" });
    const mirror = {
      sourceDir: source,
      targetDir: target,
      isShadow: await createMirrorShadowMatcher(target, [".openclaw/sandbox-skills"]),
    };
    {
      const probeParent = fsSync.realpathSync.native(parent);
      const mkdir = fsSync.mkdirSync;
      using probe = vi.spyOn(fsSync, "mkdirSync");
      probe.mockImplementation((...args) => {
        if (path.dirname(String(args[0])) === probeParent) {
          throw Object.assign(new Error("probe directory is read-only"), { code: "EACCES" });
        }
        return mkdir(...args);
      });
      await expect(replaceDirectoryContents(mirror)).rejects.toThrow(
        `could not determine whether "${relative}" refers to the host-owned path ".openclaw/sandbox-skills"`,
      );
      await expectPathMissing(path.join(target, relative));
    }
    await replaceDirectoryContents(mirror);
    await expectFiles(target, { [relative]: "sandbox save" });
  });

  it("keeps an editor save during file publication and reports the complete sandbox copy", async () => {
    const targetFile = path.join(target, "report");
    await writeFiles(target, { report: "original" });
    const baseline = new Map<string, string>();
    await captureMirrorBaseline(target, { entries: baseline }, target);
    await writeFiles(source, { report: "sandbox edit" });
    const savedFile = path.join(outside, "editor-save");
    await fs.writeFile(savedFile, "host edit");
    const copyFile = fs.copyFile;
    using copy = vi.spyOn(fs, "copyFile");
    copy.mockImplementationOnce(async (...args) => {
      await copyFile(...args);
      await fs.rename(savedFile, targetFile);
    });
    const result = replaceDirectoryContents({
      sourceDir: source,
      targetDir: target,
      merge: { baseline, recoveryRoot: outside },
    });
    await expect(result).rejects.toThrow(/OpenShell mirror conflict at "report"/);
    const [recovery] = await fs.readdir(outside);
    await expect(result).rejects.toThrow(path.join(outside, `${recovery}/sandbox-version`));
    await expectFiles(outside, { [`${recovery}/sandbox-version`]: "sandbox edit" });
    await expectFiles(target, { report: "host edit" });
  });

  it.each<{
    change: string;
    file: string;
    save: "before" | "after";
    sandbox: Record<string, string>;
    recovered?: string;
  }>([
    {
      change: "replaces the file with a folder",
      file: "report",
      save: "before",
      sandbox: { "report/new.txt": "sandbox" },
      recovered: "sandbox-version/new.txt",
    },
    {
      change: "replaces the file with a folder",
      file: "report",
      save: "after",
      sandbox: { "report/new.txt": "sandbox" },
      recovered: "sandbox-version/new.txt",
    },
    { change: "deletes the file", file: "report", save: "before", sandbox: {} },
    { change: "deletes the file", file: "report", save: "after", sandbox: {} },
    { change: "deletes its folder", file: "dir/report", save: "before", sandbox: {} },
    {
      change: "replaces its folder with a file",
      file: "dir/report",
      save: "before",
      sandbox: { dir: "sandbox" },
      recovered: "sandbox-version",
    },
  ])(
    "keeps a host save just $save removal when the sandbox $change",
    async ({ file, save, sandbox, recovered }) => {
      const report = path.join(target, file);
      await writeFiles(target, { [file]: "original" });
      const baseline = new Map<string, string>();
      await captureMirrorBaseline(target, { entries: baseline }, target);
      await writeFiles(source, sandbox);
      const { rename, rm } = fs;
      const saveAround = async (removed: unknown, remove: () => Promise<void>) => {
        if (removed === report && save === "before") {
          await fs.writeFile(report, "host edit");
        }
        await remove();
        if (removed === report && save === "after") {
          await fs.writeFile(report, "host edit");
        }
      };
      using renameSpy = vi.spyOn(fs, "rename");
      renameSpy.mockImplementation((...args) => saveAround(args[0], () => rename(...args)));
      using rmSpy = vi.spyOn(fs, "rm");
      rmSpy.mockImplementation((...args) => saveAround(args[0], () => rm(...args)));

      await expect(
        replaceDirectoryContents({
          sourceDir: source,
          targetDir: target,
          merge: { baseline, recoveryRoot: outside },
        }),
      ).rejects.toThrow(`OpenShell mirror conflict at "${file}": kept the host version`);

      await expectFiles(target, { [file]: "host edit" });
      expect(await fs.readdir(path.dirname(report))).toEqual(["report"]);
      const [recovery] = await fs.readdir(outside);
      if (recovered) {
        await expectFiles(outside, { [`${recovery}/${recovered}`]: "sandbox" });
      } else {
        expect(recovery).toBeUndefined();
      }
    },
  );

  it.runIf(process.platform !== "win32").each(["symlink", "fifo"] as const)(
    "recovers a sandbox edit when the host replaces its uploaded file with a %s",
    async (kind) => {
      const report = path.join(target, "report");
      await writeFiles(target, { report: "original" });
      await writeFiles(source, { report: "original" });
      const baseline = new Map<string, string>();
      await captureMirrorBaseline(target, { entries: baseline }, target);
      await fs.unlink(report);
      const marker = path.join(outside, "marker");
      await fs.writeFile(marker, "untouched");
      if (kind === "symlink") {
        await fs.symlink(marker, report);
      } else {
        execFileSync("mkfifo", [report]);
      }
      const mirror = {
        sourceDir: source,
        targetDir: target,
        merge: { baseline, recoveryRoot: fixtureRoot },
      };
      await replaceDirectoryContents(mirror);
      await writeFiles(source, { report: "sandbox edit" });
      const result = replaceDirectoryContents(mirror);
      await expect(result).rejects.toThrow('OpenShell mirror conflict at "report"');
      const copies = (await fs.readdir(fixtureRoot)).filter((name) =>
        name.startsWith("openclaw-openshell-conflict-"),
      );
      expect(copies).toHaveLength(1);
      const saved = path.join(fixtureRoot, copies[0]!, "sandbox-version");
      await expect(result).rejects.toThrow(saved);
      await expect(fs.readFile(saved, "utf8")).resolves.toBe("sandbox edit");
      if (kind === "symlink") {
        await expect(fs.readlink(report)).resolves.toBe(marker);
      } else {
        expect((await fs.lstat(report)).isFIFO()).toBe(true);
      }
      await expectFiles(outside, { marker: "untouched" });
    },
  );

  it.each([true, false])(
    "keeps a host file replaced by a sandbox link (merge: %s)",
    async (merge) => {
      await writeFiles(target, { "config.json": "original", "deleted.txt": "obsolete" });
      const baseline = new Map<string, string>();
      await captureMirrorBaseline(target, { entries: baseline }, target);
      await fs.symlink("missing", path.join(source, "config.json"));
      await expect(
        replaceDirectoryContents({
          sourceDir: source,
          targetDir: target,
          merge: merge ? { baseline, recoveryRoot: outside } : undefined,
        }),
      ).rejects.toThrow('OpenShell mirror conflict at "config.json"');
      await expectFiles(target, { "config.json": "original" });
      await expectPathMissing(path.join(target, "deleted.txt"));
      expect(await fs.readdir(outside)).toEqual([]);
    },
  );

  it("unlinks target hardlinks before replacing host content", async () => {
    await fs.writeFile(path.join(outside, "original.txt"), "host-only");
    await fs.link(path.join(outside, "original.txt"), path.join(target, "a.txt"));
    await writeFiles(source, { "a.txt": "hello" });
    await writeFiles(target, { "old.txt": "stale" });

    await replace();

    await expectFiles(target, { "a.txt": "hello" });
    await expectFiles(outside, { "original.txt": "host-only" });
    await expectPathMissing(path.join(target, "old.txt"));
  });

  it("applies remote deletions and file-directory replacements without protected links", async () => {
    await writeFiles(target, {
      "deleted/nested/old.txt": "stale",
      "now-file/old.txt": "stale",
      "now-directory": "stale",
    });
    const files = { "now-file": "file", "now-directory/new.txt": "directory" };
    await writeFiles(source, files);
    await fs.mkdir(path.join(source, "empty-directory"));

    await replace();

    await expectPathMissing(path.join(target, "deleted"));
    await expectFiles(target, files);
    expect(await fs.readdir(path.join(target, "empty-directory"))).toEqual([]);
  });

  it("waits for in-flight copies before reporting a mirror failure", async () => {
    await writeFiles(source, { "nested/failed.txt": "failed", "nested/delayed.txt": "finished" });
    const failure = new Error("copy failed");
    const failedCopyStarted = createDeferred<void>();
    const delayedCopyStarted = createDeferred<void>();
    const releaseCopy = createDeferred<void>();
    const originalCopyFile = fs.copyFile;
    const copyFile = vi.spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
      if (from === path.join(source, "nested", "failed.txt")) {
        failedCopyStarted.resolve();
        throw failure;
      }
      delayedCopyStarted.resolve();
      await releaseCopy.promise;
      await originalCopyFile(from, to, mode);
    });
    let settled = false;
    const replacement = replace()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await Promise.all([failedCopyStarted.promise, delayedCopyStarted.promise]);
      await setImmediate();
      expect(settled).toBe(false);
      releaseCopy.resolve();
      expect(await replacement).toBe(failure);
      await expectFiles(target, { "nested/delayed.txt": "finished" });
    } finally {
      releaseCopy.resolve();
      await replacement;
      copyFile.mockRestore();
    }
  });

  it("preserves default excluded directories and metadata regardless of case", async () => {
    await writeFiles(source, {
      "Hooks/evil/handler.js": "// malicious",
      "git-hooks/pre-commit": "malicious",
      ".git/hooks/post-checkout": "malicious",
      "safe.txt": "ok",
    });
    const protectedFiles = {
      "hooks/trusted": "trusted",
      "git-hooks/trusted": "trusted",
      ".git/HEAD": "ref: refs/heads/main\n",
    };
    await writeFiles(target, protectedFiles);

    await replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS);

    expect(await fs.readdir(target)).not.toContain("Hooks");
    expect(await fs.readFile(path.join(target, "safe.txt"), "utf8")).toBe("ok");
    await expectFiles(target, protectedFiles);
    for (const file of Object.keys(protectedFiles)) {
      expect(await fs.readdir(path.join(target, path.dirname(file)))).toEqual([
        path.basename(file),
      ]);
    }
  });

  it.each(["replace", "stage"] as const)(
    "%s excludes nested repository metadata without reserving stage-shaped user names",
    async (mode) => {
      const ordinary = {
        ".openclaw-mirror-backup": "backup",
        "project/.openclaw-mirror-config/.gitignore": "*\n",
        "project/.openclaw-mirror-config/previous": "user data",
        "project/.OPENCLAW-MIRROR-report": "report",
        "project/.openclaw-mirror-output": "sandbox output",
        "src/.openclaw-mirror-notes.txt": "ordinary",
      };
      await writeFiles(source, {
        ...ordinary,
        "repo/.git/config": "sandbox",
        "fresh/.git": "gitdir: ../repo/.git\n",
        "src/hooks/use.ts": "ordinary source",
        "src/ .git /note.txt": "ordinary spaced name",
      });
      if (mode === "replace") {
        const protectedFiles = { "repo/.git/config": "host" };
        await writeFiles(target, protectedFiles);
        await replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS);
        await expectFiles(target, protectedFiles);
      } else {
        await stageDirectoryContents({
          sourceDir: source,
          targetDir: target,
          excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
        });
        await expectPathMissing(path.join(target, "repo/.git"));
      }
      await expectPathMissing(path.join(target, "fresh/.git"));
      await expectFiles(target, {
        ...ordinary,
        "src/hooks/use.ts": "ordinary source",
        "src/ .git /note.txt": "ordinary spaced name",
      });
    },
  );

  it("keeps a host recovery directory off the mirror without trusting downloaded markers", async () => {
    await writeFiles(target, { "nested/file": "host preimage" });
    await writeFiles(source, { "nested/file": "sandbox edit" });
    const initial = new Map<string, string>();
    await captureMirrorBaseline(target, { entries: initial }, target);
    const rm = fs.rm.bind(fs);
    const cleanup = vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (path.basename(String(file)) === "previous") {
        throw Object.assign(new Error("busy preimage"), { code: "EBUSY" });
      }
      await rm(file, options);
    });
    try {
      await expect(
        replaceDirectoryContents({
          sourceDir: source,
          targetDir: target,
          merge: { baseline: initial, recoveryRoot: outside },
        }),
      ).rejects.toThrow("busy preimage");
    } finally {
      cleanup.mockRestore();
    }
    const name = (await fs.readdir(path.join(target, "nested"))).find((entry) =>
      entry.startsWith(".openclaw-mirror-"),
    );
    expect(name).toBeDefined();
    const stage = "nested/" + name;
    const marker = ".openclaw-mirror-owner/.git";
    await stageDirectoryContents({
      sourceDir: target,
      targetDir: source,
      excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
    });
    await expectPathMissing(path.join(source, stage));
    const baseline = new Map<string, string>();
    await captureMirrorBaseline(source, { entries: baseline }, target);
    const lookalike = "nested/.openclaw-mirror-config";
    await writeFiles(source, {
      [lookalike + "/" + marker]: "",
      [lookalike + "/data"]: "sandbox output",
      [stage + "/previous"]: "replacement",
    });
    await replaceDirectoryContents({
      sourceDir: source,
      targetDir: target,
      excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
      merge: { baseline, recoveryRoot: outside },
    });
    await expectFiles(target, {
      [stage + "/previous"]: "host preimage",
      [lookalike + "/data"]: "sandbox output",
    });
    await expectPathMissing(path.join(target, lookalike, marker));
  });

  it("preserves nested host metadata when its remote parent is deleted", async () => {
    await writeFiles(target, { "repo/.git/config": "host", "repo/old.txt": "old" });
    await replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS);
    await expectFiles(target, { "repo/.git/config": "host" });
    await expectPathMissing(path.join(target, "repo/old.txt"));
  });

  it.each(["repo/.git/config", "repo/sub/.git/config"])(
    "reports a sandbox file that conflicts with preserved host metadata at %s",
    async (metadataFile) => {
      await writeFiles(target, { [metadataFile]: "host" });
      await writeFiles(source, { repo: "sandbox file" });

      await expect(replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS)).rejects.toThrow(
        /download the sandbox file directly with the OpenShell CLI before another mirrored command discards it/u,
      );
      await expectFiles(target, { [metadataFile]: "host" });
    },
  );

  it("reports every colliding sandbox file by its workspace path", async () => {
    await writeFiles(target, {
      "a/repo/.git/config": "host a",
      "b/repo/sub/.git/config": "host b",
    });
    await writeFiles(source, { "a/repo": "sandbox a", "b/repo": "sandbox b" });

    let failure: unknown;
    try {
      await replace(DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS);
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain('"a/repo"');
    expect(String(failure)).toContain('"b/repo"');
    await expectFiles(target, {
      "a/repo/.git/config": "host a",
      "b/repo/sub/.git/config": "host b",
    });
  });

  it.runIf(process.platform !== "win32")(
    "preserves target-only special files and their ancestor directories",
    async () => {
      const nested = path.join(target, "nested");
      const fifoPath = path.join(nested, "host.fifo");
      const socketPath = path.join(nested, "host.sock");
      await fs.mkdir(nested);
      execFileSync("mkfifo", [fifoPath]);
      const server = net.createServer().listen(socketPath);
      await once(server, "listening");

      try {
        await replace();

        expect((await fs.lstat(fifoPath)).isFIFO()).toBe(true);
        expect((await fs.lstat(socketPath)).isSocket()).toBe(true);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it.each(["directory", "symlink"] as const)(
    "preserves trusted host symlinks when their remote ancestor is %s",
    async (remoteAncestor) => {
      await fs.writeFile(path.join(outside, "canary.txt"), "host-only");
      const linkTargets = {
        "file-link": path.join(outside, "canary.txt"),
        "directory-link": outside,
        "dangling-link": "missing-relative-target",
      };
      const nested = path.join(target, "nested", "deeper");
      await fs.mkdir(nested, { recursive: true });
      for (const [name, destination] of Object.entries(linkTargets)) {
        await fs.symlink(destination, path.join(nested, name));
      }
      await fs.writeFile(path.join(nested, "deleted.txt"), "stale");
      await fs.symlink(outside, path.join(target, "linked-entry"));
      await stageDirectoryContents({ sourceDir: target, targetDir: source });

      await writeFiles(source, { "safe.txt": "ok", "linked-entry": "remote-plain-file" });
      await fs.rm(path.join(source, "nested"), { recursive: true });
      if (remoteAncestor === "directory") {
        await writeFiles(path.join(source, "nested/deeper"), {
          "file-link": "remote",
          "directory-link/new.txt": "remote",
        });
        await fs.symlink(outside, path.join(source, "nested", "deeper", "dangling-link"));
      } else if (remoteAncestor === "symlink") {
        await fs.symlink(outside, path.join(source, "nested"));
      }

      await replace();

      expect(await fs.readFile(path.join(target, "safe.txt"), "utf8")).toBe("ok");
      expect(await fs.readlink(path.join(target, "linked-entry"))).toBe(outside);
      for (const [name, destination] of Object.entries(linkTargets)) {
        expect(await fs.readlink(path.join(nested, name))).toBe(destination);
      }
      await expectPathMissing(path.join(nested, "deleted.txt"));
      expect(await fs.readFile(path.join(outside, "canary.txt"), "utf8")).toBe("host-only");
      expect(await fs.readdir(outside)).toEqual(["canary.txt"]);
    },
  );
});

it.each([
  ["replace", replaceDirectoryContents],
  ["stage", stageDirectoryContents],
] as const)("%s copies content without symbolic links", async (_mode, copy) => {
  const files = { "safe.txt": "ok", "nested/file.txt": "nested" };
  await writeFiles(source, files);
  await fs.symlink("/tmp/host-secret", path.join(source, "escaped-link"));
  await fs.symlink("/tmp/host-secret-dir", path.join(source, "nested", "escaped-dir"));

  await copy({ sourceDir: source, targetDir: target });

  await expectFiles(target, files);
  await expectPathMissing(path.join(target, "escaped-link"));
  await expectPathMissing(path.join(target, "nested", "escaped-dir"));
});

describe("mirror path exclusions", () => {
  it("matches root hooks, root git-hooks and .git at any depth", async () => {
    await writeFiles(source, {
      ".git/config": "host",
      "nested-repo/.git/config": "host",
      "hooks/pre-commit": "host",
      "git-hooks/pre-commit": "host",
      "nested/hooks/allowed.txt": "allowed",
      "nested/git-hooks/allowed.txt": "allowed",
      "allowed.txt": "allowed",
    });
    await expect(isMirrorHostOnlyPath(source, [".git", "config"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["nested-repo", ".git", "config"])).resolves.toBe(
      true,
    );
    await expect(isMirrorHostOnlyPath(source, ["hooks"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["git-hooks", "pre-commit"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["nested", "hooks", "allowed.txt"])).resolves.toBe(
      false,
    );
    await expect(
      isMirrorHostOnlyPath(source, ["nested", "git-hooks", "allowed.txt"]),
    ).resolves.toBe(false);
    await expect(isMirrorHostOnlyPath(source, ["allowed.txt"])).resolves.toBe(false);
    await expect(isMirrorHostOnlyPath(source, ["..", "allowed.txt"])).resolves.toBe(true);
  });

  it("detects excluded descendants for recursive mutation checks", async () => {
    await writeFiles(source, {
      "repo/src/file.txt": "ok",
      "repo/sub/.git/config": "host",
    });
    await expect(containsMirrorHostOnlyPath(source, ["repo"])).resolves.toBe(true);
    await expect(containsMirrorHostOnlyPath(source, ["repo", "src"])).resolves.toBe(false);
    await expect(containsMirrorHostOnlyPath(source, ["missing"])).resolves.toBe(false);
    await expect(containsMirrorHostOnlyPath(source, [])).resolves.toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "keeps literal POSIX filename components in exclusion checks",
    async () => {
      await writeFiles(source, { "hooks\\notes.txt": "literal" });
      await expect(isMirrorHostOnlyPath(source, ["hooks\\notes.txt"])).resolves.toBe(false);
      await expect(containsMirrorHostOnlyPath(source, ["hooks\\notes.txt"])).resolves.toBe(false);
    },
  );

  it("observes host filename aliases without filesystem probing", async () => {
    await writeFiles(source, {
      "hooks/trusted.txt": "trusted",
      "hookſ/alternate.txt": "alternate",
    });
    const [protectedStats, alternateStats] = await Promise.all([
      fs.lstat(path.join(source, "hooks")),
      fs.lstat(path.join(source, "hookſ")),
    ]);
    const aliases =
      protectedStats.dev === alternateStats.dev && protectedStats.ino === alternateStats.ino;
    await expect(isMirrorHostOnlyPath(source, ["hookſ"])).resolves.toBe(aliases);
  });

  it.runIf(process.platform !== "win32")(
    "treats multiply linked files as ambiguous rather than protected aliases",
    async () => {
      await writeFiles(source, { hooks: "host" });
      await fs.link(path.join(source, "hooks"), path.join(source, "report.txt"));
      await expect(isMirrorHostOnlyPath(source, ["hooks"])).resolves.toBe(true);
      await expect(isMirrorHostOnlyPath(source, ["report.txt"])).resolves.toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps separately listed hardlinked entries when the protected spelling differs",
    async () => {
      await writeFiles(source, { HOOKS: "host" });
      await fs.link(path.join(source, "HOOKS"), path.join(source, "report.txt"));
      const canonicalSource = await fs.realpath(source);
      const originalLstat = fs.lstat.bind(fs);
      using lstat = vi.spyOn(fs, "lstat");
      lstat.mockImplementation(async (file, options) => {
        if (String(file) === path.join(canonicalSource, "hooks")) {
          return originalLstat(path.join(canonicalSource, "HOOKS"), options);
        }
        return originalLstat(file, options);
      });
      await expect(isMirrorHostOnlyPath(source, ["report.txt"])).resolves.toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires a separate listed entry before allowing a same-inode alias",
    async () => {
      await writeFiles(source, { hookſ: "host" });
      const canonicalSource = await fs.realpath(source);
      const originalLstat = fs.lstat.bind(fs);
      using lstat = vi.spyOn(fs, "lstat");
      lstat.mockImplementation(async (file, options) => {
        if (String(file) === path.join(canonicalSource, "hooks")) {
          return originalLstat(path.join(canonicalSource, "hookſ"), options);
        }
        return originalLstat(file, options);
      });
      await expect(isMirrorHostOnlyPath(source, ["hookſ"])).resolves.toBe(true);
    },
  );

  it.runIf(process.platform !== "win32")(
    "stops exclusion lookups at a symlink ancestor before inspecting its target",
    async () => {
      await writeFiles(outside, { "hooks/host.txt": "host" });
      await fs.symlink(outside, path.join(source, "alias"));
      await expect(isMirrorHostOnlyPath(source, ["alias", "hooks", "host.txt"])).resolves.toBe(
        false,
      );
      await expect(containsMirrorHostOnlyPath(source, ["alias", "hooks"])).resolves.toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "applies exclusions through an admitted symlinked workspace root",
    async () => {
      await writeFiles(source, { "hooks/host.txt": "host", "allowed.txt": "allowed" });
      const linkedRoot = path.join(fixtureRoot, "linked-root");
      await fs.symlink(source, linkedRoot);
      await expect(isMirrorHostOnlyPath(linkedRoot, ["hooks", "host.txt"])).resolves.toBe(true);
      await expect(isMirrorHostOnlyPath(linkedRoot, ["allowed.txt"])).resolves.toBe(false);
      await expect(containsMirrorHostOnlyPath(linkedRoot, [])).resolves.toBe(true);
    },
  );

  it("classifies literal protected suffixes through a regular-file parent", async () => {
    await writeFiles(source, { "README.md": "readme" });
    await expect(isMirrorHostOnlyPath(source, ["README.md", ".git"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["README.md", "child"])).resolves.toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "refuses missing alias-like names without destination-local evidence",
    async () => {
      await writeFiles(source, { "visible.txt": "visible" });
      await expect(isMirrorHostOnlyPath(source, ["hookſ"], 0, true)).rejects.toThrow(
        /creation alias lookup was inconclusive/u,
      );
      await expectPathMissing(path.join(source, "hookſ"));
    },
  );

  it.runIf(process.platform === "linux")(
    "reports ambiguity when an empty destination has no case sample",
    async () => {
      await expect(isMirrorHostOnlyPath(source, ["hookſ"], 0, true)).rejects.toThrow(
        /creation alias lookup was inconclusive/u,
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "reports ambiguity for an alias-like name below a missing parent",
    async () => {
      await expect(
        isMirrorHostOnlyPath(source, ["new-project", ".g\u200cit"], 0, true),
      ).rejects.toThrow(/creation alias lookup was inconclusive/u);
      await expectPathMissing(path.join(source, "new-project"));
    },
  );

  it.runIf(process.platform === "linux")(
    "refuses missing alias-like names alongside non-ASCII siblings",
    async () => {
      await writeFiles(source, { é: "non-ascii" });
      await expect(isMirrorHostOnlyPath(source, ["hookſ"], 0, true)).rejects.toThrow(
        /creation alias lookup was inconclusive/u,
      );
    },
  );

  it("uses bulk mirror whitespace rules at the root but literal nested names", async () => {
    await writeFiles(source, {
      " hooks /note.txt": "host",
      "nested/ .git /note.txt": "ordinary",
    });
    await expect(isMirrorHostOnlyPath(source, [" hooks "])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["nested", " .git "])).resolves.toBe(false);
  });

  it("treats marked mirror recovery directories as host-only but keeps similar names visible", async () => {
    await writeFiles(source, {
      "recovered/.openclaw-mirror-owner/.git": "",
      "recovered/payload.txt": "only-copy",
      "ordinary-recovery-copy/notes.txt": "visible",
    });
    await expect(isMirrorHostOnlyPath(source, ["recovered"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["recovered", "payload.txt"])).resolves.toBe(true);
    await expect(isMirrorHostOnlyPath(source, ["ordinary-recovery-copy"])).resolves.toBe(false);
    await expect(
      isMirrorHostOnlyPath(source, ["ordinary-recovery-copy", "notes.txt"]),
    ).resolves.toBe(false);
    await expect(containsMirrorHostOnlyPath(source, [])).resolves.toBe(true);
    await expect(containsMirrorHostOnlyPath(source, ["ordinary-recovery-copy"])).resolves.toBe(
      false,
    );
  });
});
