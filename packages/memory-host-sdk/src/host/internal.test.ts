import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { estimateStringChars } from "@openclaw/normalization-core/cjk-chars";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as concurrency from "./concurrency.js";
import * as fsUtils from "./fs-utils.js";
import {
  buildFileEntry,
  buildMultimodalChunkForIndexing,
  chunkMarkdown,
  ensureDir,
  isMemoryPath,
  listMemoryFiles,
  normalizeExtraMemoryPathEntries,
  normalizeExtraMemoryPaths,
  remapChunkLines,
  runWithConcurrency,
  shouldSkipMemorySearchPath,
  stripMemoryAnnotationCarriers,
} from "./internal.js";
import { normalizeMemoryMultimodalSettings, type MemoryMultimodalSettings } from "./multimodal.js";
import { readMemoryFile } from "./read-file.js";

let sharedTempRoot = "";
let sharedTempId = 0;

beforeAll(() => {
  sharedTempRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), "memory-host-sdk-package-tests-"));
});

afterAll(() => {
  if (sharedTempRoot) {
    fsSync.rmSync(sharedTempRoot, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setupTempDirLifecycle(prefix: string): () => string {
  let tmpDir = "";
  beforeEach(() => {
    tmpDir = path.join(sharedTempRoot, `${prefix}${sharedTempId++}`);
    fsSync.mkdirSync(tmpDir, { recursive: true });
  });
  return () => tmpDir;
}

function tryCreateSymlink(target: string, linkPath: string, type?: "dir"): boolean {
  try {
    fsSync.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    throw err;
  }
}

const multimodal: MemoryMultimodalSettings = normalizeMemoryMultimodalSettings({ enabled: true });

describe("memory host SDK package internals", () => {
  const getTmpDir = setupTempDirLifecycle("memory-package-");

  it.skipIf(process.platform === "win32")(
    "rejects an uppercase explicit extra file on case-sensitive hosts",
    async () => {
      const tmpDir = getTmpDir();
      const workspaceDir = path.join(tmpDir, "workspace");
      const upperPath = path.join(tmpDir, "NOTES.MD");
      await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
      await fs.writeFile(upperPath, "not lowercase Markdown", "utf8");

      await expect(listMemoryFiles(workspaceDir, [upperPath])).resolves.toEqual([]);
      await expect(
        readMemoryFile({ workspaceDir, extraPaths: [upperPath], relPath: upperPath }),
      ).rejects.toThrow("path is not an allowed Markdown memory file");
    },
  );

  it("lists a directory larger than the function argument limit in path order", async () => {
    const workspaceDir = getTmpDir();
    const memoryDir = path.join(workspaceDir, "memory");
    await fs.mkdir(memoryDir);
    await fs.writeFile(path.join(memoryDir, "sample.md"), "");
    const scan = await fsUtils.walkDirectory(memoryDir);
    const sample = expectDefined(scan.entries[0], "sample file");
    const count = 1_100_000;
    const first = { ...sample, path: path.join(memoryDir, "first.md") };
    const entries = Array<(typeof scan.entries)[number]>(count).fill(sample);
    entries[entries.length - 1] = first;
    vi.spyOn(fsUtils, "walkDirectory").mockResolvedValue({
      ...scan,
      entries,
      scannedEntryCount: count,
    });
    const canonical = Array<string>(count).fill(sample.path);
    canonical[0] = first.path;
    vi.spyOn(concurrency, "runWithConcurrency").mockResolvedValue(canonical);

    await expect(listMemoryFiles(workspaceDir)).resolves.toEqual([first.path, sample.path]);
  });

  it("bounds canonical reads and preserves discovery order when aliases settle out of order", async () => {
    const workspaceDir = getTmpDir();
    const memoryDir = path.join(workspaceDir, "memory");
    await fs.mkdir(memoryDir);
    const files = Array.from({ length: 6 }, (_, index) => path.join(memoryDir, `${index}.md`));
    await Promise.all(files.map((file) => fs.writeFile(file, "memory")));
    const gates = files.map(() => Promise.withResolvers<string>());
    const originalRealpath = fs.realpath.bind(fs);
    const started: number[] = [];
    let active = 0;
    let maximum = 0;
    vi.spyOn(fs, "realpath").mockImplementation(async (file, options) => {
      const index = files.indexOf(String(file));
      if (index < 0) {
        return originalRealpath(file, options);
      }
      started.push(index);
      maximum = Math.max(maximum, ++active);
      try {
        return await gates[index]!.promise;
      } finally {
        active--;
      }
    });
    const listing = listMemoryFiles(workspaceDir);
    try {
      await vi.waitFor(() => expect(started).toHaveLength(4));
      expect(maximum).toBe(4);
      gates[1]!.resolve(files[0]!);
      gates[3]!.reject(new Error("file disappeared"));
      await vi.waitFor(() => expect(started).toHaveLength(6));
      gates[5]!.resolve(files[5]!);
      gates[4]!.resolve(files[4]!);
      gates[2]!.resolve(files[2]!);
      gates[0]!.resolve(files[0]!);
      await expect(listing).resolves.toEqual(files.filter((_, index) => index !== 1));
      expect(maximum).toBe(4);
    } finally {
      gates.forEach((gate, index) => gate.resolve(files[index]!));
      await listing;
    }
  });

  it("drains in-flight work before propagating a concurrency failure", async () => {
    const failure = new Error("embedding failed");
    const release = createDeferred();
    const started: number[] = [];
    const completed: number[] = [];
    const run = runWithConcurrency(
      [
        async () => {
          started.push(0);
          await release.promise;
          completed.push(0);
          return 0;
        },
        async () => {
          started.push(1);
          throw failure;
        },
        async () => {
          started.push(2);
          return 2;
        },
      ],
      2,
    );

    await vi.waitFor(() => expect(started).toEqual([0, 1]));
    const onSettled = vi.fn();
    void run.then(onSettled, onSettled);
    await Promise.resolve();
    expect(onSettled).not.toHaveBeenCalled();

    release.resolve();
    await expect(run).rejects.toBe(failure);
    expect(completed).toEqual([0]);
    expect(started).toEqual([0, 1]);
  });

  it("propagates directory creation failures", () => {
    const mkdirError = new Error("disk full");
    const targetDir = path.join(getTmpDir(), "blocked");
    vi.spyOn(fsSync, "mkdirSync").mockImplementation(() => {
      throw mkdirError;
    });

    expect(() => ensureDir(targetDir)).toThrow(mkdirError);
  });

  it("normalizes additional memory paths", () => {
    const workspaceDir = path.join(os.tmpdir(), "memory-test-workspace");
    const absPath = path.resolve(path.sep, "shared-notes");
    expect(
      normalizeExtraMemoryPaths(workspaceDir, [
        " notes ",
        "./notes",
        absPath,
        absPath,
        "~/shared-notes",
        "~",
        "",
      ]),
    ).toEqual([
      path.resolve(workspaceDir, "notes"),
      absPath,
      path.join(os.homedir(), "shared-notes"),
      os.homedir(),
    ]);
    expect(
      normalizeExtraMemoryPathEntries(workspaceDir, [
        { path: " notes ", pattern: " runbooks/**/*.md " },
        { path: "notes", pattern: "runbooks/**/*.md" },
        { path: "notes", pattern: "archive/**/*.md" },
        { path: "reference", evergreen: true },
      ]),
    ).toEqual([
      { path: path.resolve(workspaceDir, "notes"), pattern: "runbooks/**/*.md" },
      { path: path.resolve(workspaceDir, "notes"), pattern: "archive/**/*.md" },
      { path: path.resolve(workspaceDir, "reference"), evergreen: true },
    ]);
  });

  it("lists canonical markdown and enabled multimodal files", async () => {
    const tmpDir = getTmpDir();
    fsSync.writeFileSync(path.join(tmpDir, "MEMORY.md"), "# Default memory");
    fsSync.writeFileSync(path.join(tmpDir, "USER.md"), "# User profile");
    fsSync.writeFileSync(path.join(tmpDir, "memory.md"), "# Legacy memory");
    const defaultMemoryDir = path.join(tmpDir, "memory");
    fsSync.mkdirSync(defaultMemoryDir, { recursive: true });
    fsSync.writeFileSync(path.join(defaultMemoryDir, "default-diagram.png"), Buffer.from("png"));
    const extraDir = path.join(tmpDir, "extra");
    fsSync.mkdirSync(extraDir, { recursive: true });
    fsSync.writeFileSync(path.join(extraDir, "note.md"), "# Note");
    fsSync.writeFileSync(path.join(extraDir, "diagram.png"), Buffer.from("png"));
    fsSync.writeFileSync(path.join(extraDir, "recording.m2a"), Buffer.from("audio"));
    fsSync.writeFileSync(path.join(extraDir, "ignore.txt"), "ignored");

    const files = await listMemoryFiles(
      tmpDir,
      [path.join(tmpDir, "memory.md"), extraDir],
      multimodal,
    );

    expect(files.map((file) => path.relative(tmpDir, file)).toSorted()).toEqual([
      "MEMORY.md",
      "USER.md",
      path.join("extra", "diagram.png"),
      path.join("extra", "note.md"),
      path.join("extra", "recording.m2a"),
    ]);
  });

  it("keeps generated dreaming reports out of default and overlapping extra paths", async () => {
    const workspaceDir = getTmpDir();
    const memoryDir = path.join(workspaceDir, "memory");
    const dreamingDir = path.join(memoryDir, "dreaming", "light");
    await fs.mkdir(dreamingDir, { recursive: true });
    await fs.writeFile(path.join(memoryDir, "current.md"), "Current truth");
    await fs.writeFile(path.join(dreamingDir, "report.md"), "Generated report");
    for (const extraPaths of [undefined, [memoryDir], [dreamingDir]]) {
      const files = await listMemoryFiles(workspaceDir, extraPaths);
      expect(files.map((file) => path.relative(workspaceDir, file))).toEqual([
        path.join("memory", "current.md"),
      ]);
    }
  });

  it("applies configured exclusion globs with the same semantics on Node and Bun", async () => {
    const workspaceDir = getTmpDir();
    const archiveDir = path.join(workspaceDir, "memory", "archive", "2025");
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "memory", "current.md"), "Current truth");
    await fs.writeFile(path.join(archiveDir, "old.md"), "Old note");
    await fs.writeFile(path.join(archiveDir, "pinned.keep.md"), "Kept note");
    const kept = await listMemoryFiles(workspaceDir, undefined, undefined, undefined, [
      "memory/archive/**/!(*.keep).md",
    ]);
    expect(kept.map((file) => path.relative(workspaceDir, file)).toSorted()).toEqual([
      path.join("memory", "archive", "2025", "pinned.keep.md"),
      path.join("memory", "current.md"),
    ]);
  });

  it("matches exclusion globs against workspace-relative paths only", () => {
    const workspaceDir = path.resolve("/test/workspace");
    const skipped = (relative: string, excludePaths = ["memory/archive/**", "memory/.notes/**"]) =>
      shouldSkipMemorySearchPath({
        workspaceDir,
        absPath: path.resolve(workspaceDir, relative),
        excludePaths,
      });
    expect(skipped("memory/archive")).toBe(true);
    expect(skipped("memory/archive/2025/old.md")).toBe(true);
    expect(skipped("memory/.notes/report.md")).toBe(true);
    expect(skipped("memory/archive-notes.md")).toBe(false);
    expect(skipped("memory/current.md")).toBe(false);
    expect(skipped("../other/memory/archive/old.md")).toBe(false);
    expect(skipped("..notes/report.md", ["..notes/**"])).toBe(true);
    expect(skipped("memory/archive/2025/old.md", [])).toBe(false);
    expect(skipped("memory/dreaming", [])).toBe(true);
    expect(skipped("memory/dreaming/light/report.md", [])).toBe(true);
    expect(skipped("memory/dreaming-notes.md", [])).toBe(false);
    expect(skipped("../other/memory/dreaming/report.md", [])).toBe(false);
  });

  it.each([
    {
      label: "primary memory file",
      target: (workspaceDir: string) => path.join(workspaceDir, "USER.md"),
      extraPaths: (_workspaceDir: string) => undefined,
    },
    {
      label: "workspace memory directory",
      target: (workspaceDir: string) => path.join(workspaceDir, "memory"),
      extraPaths: (_workspaceDir: string) => undefined,
    },
    {
      label: "configured extra path",
      target: (workspaceDir: string) => path.join(workspaceDir, "extra"),
      extraPaths: (workspaceDir: string) => [path.join(workspaceDir, "extra")],
    },
  ])("propagates operational scan failures for $label", async ({ target, extraPaths }) => {
    const workspaceDir = getTmpDir();
    const failedPath = target(workspaceDir);
    const scanError = Object.assign(new Error(`I/O failure: ${failedPath}`), { code: "EIO" });
    const realLstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(
      async (...args: Parameters<typeof fs.lstat>): ReturnType<typeof fs.lstat> => {
        if (path.resolve(String(args[0])) === failedPath) {
          throw scanError;
        }
        return await realLstat(...args);
      },
    );

    await expect(listMemoryFiles(workspaceDir, extraPaths(workspaceDir))).rejects.toMatchObject({
      name: "MemorySourceScanError",
      path: failedPath,
      code: "EIO",
      cause: scanError,
      message: `memory source scan failed at ${failedPath} (EIO): I/O failure: ${failedPath}`,
    });
  });

  it.each([
    ["workspace", "", "EIO", "I/O failure"],
    ["memory", "memory", "EIO", "I/O failure"],
    ["nested", "memory/nested", "EACCES", "permission denied"],
  ])("names the %s directory that blocks a memory scan", async (_, relativePath, code, message) => {
    const workspaceDir = getTmpDir();
    const failedPath = path.join(workspaceDir, relativePath);
    await fs.mkdir(path.join(workspaceDir, "memory", "nested"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "memory", "ok.md"), "# ok\n");
    const scanError = Object.assign(new Error(message), { code });
    const realReaddir = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (path.resolve(String(args[0])) === failedPath) {
        throw scanError;
      }
      return await realReaddir(...args);
    });

    await expect(listMemoryFiles(workspaceDir)).rejects.toMatchObject({
      name: "MemorySourceScanError",
      path: failedPath,
      code,
      cause: scanError,
      message: `memory source scan failed at ${failedPath} (${code}): ${message}`,
    });
  });

  it.each([
    { directory: "notes", rootFile: "root.md" },
    { directory: "..notes", rootFile: "..root.md" },
    { directory: "...notes", rootFile: "...root.md" },
  ])(
    "filters $directory by glob while preserving symlink skips",
    async ({ directory, rootFile }) => {
      const tmpDir = getTmpDir();
      const extraDir = path.join(tmpDir, "extra");
      const outsideDir = path.join(tmpDir, "outside");
      fsSync.mkdirSync(path.join(extraDir, directory, "nested"), { recursive: true });
      fsSync.mkdirSync(path.join(extraDir, "drafts"), { recursive: true });
      fsSync.mkdirSync(outsideDir, { recursive: true });
      fsSync.writeFileSync(path.join(extraDir, rootFile), "root");
      fsSync.writeFileSync(path.join(extraDir, directory, "keep.md"), "keep");
      fsSync.writeFileSync(path.join(extraDir, directory, "nested", "keep.md"), "nested");
      fsSync.writeFileSync(path.join(extraDir, "drafts", "skip.md"), "skip");
      fsSync.writeFileSync(path.join(extraDir, directory, "ignore.txt"), "ignore");
      fsSync.writeFileSync(path.join(outsideDir, "linked.md"), "linked");
      tryCreateSymlink(
        path.join(outsideDir, "linked.md"),
        path.join(extraDir, directory, "linked.md"),
      );
      tryCreateSymlink(outsideDir, path.join(extraDir, directory, "linked-dir"), "dir");

      const files = await listMemoryFiles(tmpDir, [
        { path: extraDir, pattern: rootFile },
        { path: extraDir, pattern: `${directory}/**/*.md` },
      ]);

      expect(files.map((file) => path.relative(extraDir, file)).toSorted()).toEqual(
        [
          path.join(directory, "keep.md"),
          path.join(directory, "nested", "keep.md"),
          rootFile,
        ].toSorted(),
      );
    },
  );

  it.each([
    {
      label: "a union of root, wildcard, and trailing-globstar patterns",
      patterns: ["*.md", "notes/*/*.md", "logs.cache/**"],
      expectedFiles: ["root.md", "notes/team/keep.md", "logs.cache/deep/keep.md"],
      expectedDirectories: ["", "notes", "notes/team", "logs.cache", "logs.cache/deep"],
    },
    {
      label: "a bare globstar",
      patterns: ["**"],
      expectedFiles: [
        "root.md",
        "notes/team/keep.md",
        "notes/team/deeper/keep.md",
        "logs.cache/deep/keep.md",
        "archive/deep/keep.md",
        "scratch/deep/keep.md",
      ],
      expectedDirectories: undefined,
    },
    {
      label: "brace alternatives containing separators and extglobs",
      patterns: ["{notes,archive/deep}/**/*.md", "@(logs.cache|scratch)/**/*.md"],
      expectedFiles: [
        "notes/team/keep.md",
        "notes/team/deeper/keep.md",
        "logs.cache/deep/keep.md",
        "archive/deep/keep.md",
        "scratch/deep/keep.md",
      ],
      expectedDirectories: undefined,
    },
    {
      label: "a globstar prefix without entering hidden directories",
      patterns: ["**/team/*.md"],
      expectedFiles: ["notes/team/keep.md"],
      expectedDirectories: [
        "",
        "notes",
        "notes/team",
        "notes/team/deeper",
        "logs.cache",
        "logs.cache/deep",
        "archive",
        "archive/deep",
        "scratch",
        "scratch/deep",
      ],
    },
    {
      label: "an explicit hidden directory",
      patterns: [".hidden/**/*.md"],
      expectedFiles: [".hidden/deep/keep.md"],
      expectedDirectories: ["", ".hidden", ".hidden/deep"],
    },
    {
      label: "an explicit hidden file",
      patterns: [".*.md"],
      expectedFiles: [".secret.md"],
      expectedDirectories: [""],
    },
    {
      label: "an invalid pattern alongside a valid pattern",
      patterns: ["x".repeat(65_537), "notes/team/*.md"],
      expectedFiles: ["notes/team/keep.md"],
      expectedDirectories: ["", "notes", "notes/team"],
    },
    {
      label: "an unrestricted entry alongside a narrow pattern",
      patterns: ["notes/team/*.md", undefined],
      expectedFiles: [
        "root.md",
        ".secret.md",
        "notes/team/keep.md",
        "notes/team/deeper/keep.md",
        "logs.cache/deep/keep.md",
        "archive/deep/keep.md",
        ".hidden/deep/keep.md",
        "scratch/deep/keep.md",
      ],
      expectedDirectories: undefined,
    },
  ])(
    "scans a shared extra root once for $label without losing matching files",
    async ({ patterns, expectedFiles, expectedDirectories }) => {
      const workspaceDir = getTmpDir();
      const extraDir = path.join(workspaceDir, "extra");
      const fixtureFiles = [
        "root.md",
        ".secret.md",
        "notes/team/keep.md",
        "notes/team/deeper/keep.md",
        "logs.cache/deep/keep.md",
        "archive/deep/keep.md",
        ".hidden/deep/keep.md",
        "scratch/deep/keep.md",
      ];
      for (const relativeFile of fixtureFiles) {
        const file = path.join(extraDir, relativeFile);
        fsSync.mkdirSync(path.dirname(file), { recursive: true });
        fsSync.writeFileSync(file, "# Memory\n");
      }
      const readdir = vi.spyOn(fs, "readdir");

      const files = await listMemoryFiles(
        workspaceDir,
        patterns.map((pattern) => ({ path: extraDir, pattern })),
      );

      expect(
        files.map((file) => path.relative(extraDir, file).replaceAll(path.sep, "/")).toSorted(),
      ).toEqual(expectedFiles.toSorted());
      const scannedDirectories = readdir.mock.calls
        .map(([dir]) => path.resolve(String(dir)))
        .filter((dir) => dir === extraDir || dir.startsWith(`${extraDir}${path.sep}`));
      if (expectedDirectories) {
        expect(scannedDirectories.toSorted()).toEqual(
          expectedDirectories.map((dir) => path.join(extraDir, dir)).toSorted(),
        );
      } else {
        expect(scannedDirectories.filter((dir) => dir === extraDir)).toHaveLength(1);
      }
    },
  );

  it("requires an explicit dot pattern to authorize hidden extra memory files", async () => {
    const workspaceDir = getTmpDir();
    const extraDir = path.join(workspaceDir, "extra");
    const hiddenFile = path.join(extraDir, ".secret.md");
    await fs.mkdir(extraDir);
    await fs.writeFile(hiddenFile, "private note");

    await expect(
      readMemoryFile({
        workspaceDir,
        extraPaths: [{ path: extraDir, pattern: "*.md" }],
        relPath: hiddenFile,
      }),
    ).rejects.toMatchObject({ code: "MEMORY_PATH_NOT_ALLOWED" });
    await expect(
      readMemoryFile({
        workspaceDir,
        extraPaths: [{ path: extraDir, pattern: ".*.md" }],
        relPath: hiddenFile,
      }),
    ).resolves.toMatchObject({ text: "private note" });
  });

  it.skipIf(process.platform === "win32")(
    "skips a symlinked workspace root file instead of aborting enumeration",
    async () => {
      const tmpDir = getTmpDir();
      const outsideDir = path.join(tmpDir, "outside");
      fsSync.mkdirSync(outsideDir, { recursive: true });
      fsSync.writeFileSync(path.join(outsideDir, "shared-user.md"), "# Outside user profile");
      expect(
        tryCreateSymlink(path.join(outsideDir, "shared-user.md"), path.join(tmpDir, "USER.md")),
      ).toBe(true);
      const memoryDir = path.join(tmpDir, "memory");
      fsSync.mkdirSync(memoryDir, { recursive: true });
      fsSync.writeFileSync(path.join(memoryDir, "notes.md"), "# Notes");

      const files = await listMemoryFiles(tmpDir);

      expect(files.map((file) => path.relative(tmpDir, file))).toEqual([
        path.join("memory", "notes.md"),
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "skips a symlink when building a file entry",
    async () => {
      const tmpDir = getTmpDir();
      const outsideDir = path.join(tmpDir, "outside");
      fsSync.mkdirSync(outsideDir, { recursive: true });
      const realPath = path.join(outsideDir, "kept.md");
      fsSync.writeFileSync(realPath, "# Kept");
      const linkedPath = path.join(tmpDir, "linked.md");
      expect(tryCreateSymlink(realPath, linkedPath)).toBe(true);

      await expect(buildFileEntry(linkedPath, tmpDir)).resolves.toBeNull();
      const entry = expectDefined(await buildFileEntry(realPath, tmpDir), "file entry");
      expect(entry.path).toBe(path.relative(tmpDir, realPath));
    },
  );

  it("allows user notes but excludes retired diaries", () => {
    expect(isMemoryPath("USER.md")).toBe(true);
    expect(isMemoryPath("DREAMS.md")).toBe(false);
  });

  it("builds markdown and multimodal file entries", async () => {
    const tmpDir = getTmpDir();
    const notePath = path.join(tmpDir, "note.md");
    const imagePath = path.join(tmpDir, "diagram.png");
    fsSync.writeFileSync(notePath, "hello", "utf-8");
    fsSync.writeFileSync(imagePath, Buffer.from("png"));

    const note = await buildFileEntry(notePath, tmpDir);
    const image = await buildFileEntry(imagePath, tmpDir, multimodal);

    const noteEntry = expectDefined(note, "note entry");
    expect(noteEntry.path).toBe("note.md");
    expect(noteEntry.kind).toBe("markdown");
    const imageEntry = expectDefined(image, "image entry");
    expect(imageEntry.path).toBe("diagram.png");
    expect(imageEntry.kind).toBe("multimodal");
    expect(imageEntry.modality).toBe("image");
    expect(imageEntry.mimeType).toBe("image/png");
    expect(imageEntry.contentText).toBe("Image file: diagram.png");
  });

  it.each([
    { name: "valid UTF-8 with BOM", bytes: Buffer.from("\uFEFFcafé 🦊"), text: "\uFEFFcafé 🦊" },
    { name: "invalid UTF-8", bytes: Buffer.from([0xe2, 0x82, 0x61, 0xff]), text: "\uFFFDa\uFFFD" },
  ])("preserves the decoded Markdown digest for $name", async ({ bytes, text }) => {
    const workspace = getTmpDir();
    const file = path.join(workspace, "note.md");
    await fs.writeFile(file, bytes);
    const entry = await buildFileEntry(file, workspace);
    expect(entry?.hash).toBe(sha256Hex(text));
  });

  it("retries transient markdown reads while building file entries", async () => {
    const tmpDir = getTmpDir();
    const notePath = path.join(tmpDir, "note.md");
    fsSync.writeFileSync(notePath, "hello", "utf-8");

    const realOpen = fs.open;
    let attempts = 0;
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (...args: Parameters<typeof realOpen>) => {
        const [target, flags, mode] = args;
        if (typeof target === "string" && path.resolve(target) === notePath && attempts++ === 0) {
          const err = new Error(
            "Unknown system error -11: Unknown system error -11, open",
          ) as NodeJS.ErrnoException;
          err.code = "UNKNOWN";
          err.errno = -11;
          throw err;
        }
        return await realOpen(target, flags, mode);
      });

    try {
      const entry = expectDefined(await buildFileEntry(notePath, tmpDir), "note entry");
      expect(entry.path).toBe("note.md");
      expect(entry.kind).toBe("markdown");
      expect(attempts).toBe(2);
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each(["EACCES", "EPERM", "EIO", "path-mismatch"])(
    "only skips permission errors when the indexing caller opts in (%s)",
    async (code) => {
      const workspace = getTmpDir();
      const file = path.join(workspace, "note.md");
      await fs.writeFile(file, "note");
      const failure = Object.assign(new Error("read failed"), { code });
      vi.spyOn(fsUtils, "readRegularFile").mockRejectedValue(failure);
      await expect(buildFileEntry(file, workspace)).rejects.toBe(failure);
      const unreadable = vi.fn();
      const read = buildFileEntry(file, workspace, undefined, unreadable);
      if (code === "EACCES" || code === "EPERM") {
        await expect(read).resolves.toBeNull();
        expect(unreadable.mock.calls).toEqual([["note.md", code]]);
      } else {
        await expect(read).rejects.toBe(failure);
        expect(unreadable).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { kind: "markdown", mutation: "deletion" },
    { kind: "multimodal", mutation: "deletion" },
    { kind: "markdown", mutation: "replacement" },
  ] as const)("handles $mutation during the guarded $kind read", async ({ kind, mutation }) => {
    const workspace = getTmpDir();
    const filePath = path.join(workspace, kind === "markdown" ? "note.md" : "diagram.png");
    await fs.writeFile(filePath, kind === "markdown" ? "hello" : "png");
    const entry = expectDefined(
      await buildFileEntry(filePath, workspace, multimodal),
      "file entry",
    );
    const read =
      kind === "markdown"
        ? () => buildFileEntry(filePath, workspace)
        : () => buildMultimodalChunkForIndexing(entry);
    const realOpen = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (args[0] === filePath) {
        await fs.unlink(filePath);
        if (mutation === "replacement") {
          await fs.writeFile(filePath, "replacement");
        }
      }
      return handle;
    });

    if (mutation === "deletion") {
      await expect(read()).resolves.toBeNull();
    } else {
      await expect(read()).rejects.toMatchObject({ code: "path-mismatch" });
    }
  });

  it("builds multimodal chunks lazily and rejects changed files", async () => {
    const tmpDir = getTmpDir();
    const imagePath = path.join(tmpDir, "diagram.png");
    fsSync.writeFileSync(imagePath, Buffer.from("png"));

    const entry = expectDefined(await buildFileEntry(imagePath, tmpDir, multimodal), "image entry");
    const built = expectDefined(await buildMultimodalChunkForIndexing(entry), "multimodal chunk");
    const parts = expectDefined(built.chunk.embeddingInput, "embedding input").parts ?? [];
    expect(parts[0]).toEqual({ type: "text", text: "Image file: diagram.png" });
    const inlinePart = parts[1];
    if (inlinePart?.type !== "inline-data") {
      throw new Error("Expected multimodal inline-data embedding part");
    }
    expect(inlinePart.mimeType).toBe("image/png");

    fsSync.writeFileSync(imagePath, Buffer.alloc(entry.size + 32, 1));
    await expect(buildMultimodalChunkForIndexing(entry)).resolves.toBeNull();
  });

  it("chunks mixed text", () => {
    const mixed = Array.from(
      { length: 30 },
      (_, index) => `Line ${index}: 这是中英文混合的测试内容 with English`,
    ).join("\n");
    const mixedChunks = chunkMarkdown(mixed, { tokens: 50, overlap: 0 });
    expect(mixedChunks.length).toBeGreaterThan(1);
    expect(mixedChunks.map((chunk) => chunk.text).join("\n")).toBe(mixed);
  });

  it("preserves a surrogate pair at the coarse split boundary", () => {
    const text = `${"a".repeat(39)}🌸${"b".repeat(39)}`;

    const chunks = chunkMarkdown(text, { tokens: 10, overlap: 0 });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    for (const chunk of chunks) {
      expect(() => encodeURIComponent(chunk.text)).not.toThrow();
    }
  });

  it("keeps chunks within budget when overlap carries a long segment", () => {
    const chunks = chunkMarkdown("a".repeat(3000), { tokens: 400, overlap: 80 });

    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1600);
    }
    expect(chunks.map((chunk) => chunk.text).join("")).toContain("a".repeat(100));
  });

  it("keeps split pieces of one line contiguous in the overlap", () => {
    const content = ["intro", `${"note ".repeat(319)}Silverbrook was chosen.`, "outro"].join("\n");

    const chunks = chunkMarkdown(content, { tokens: 400, overlap: 80 });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(content).toContain(chunk.text);
    }
    expect(chunks.some((chunk) => chunk.text.includes("Silverbrook"))).toBe(true);
  });

  it.each([
    `${"note ".repeat(319)}Silverbrook was chosen for the next workshop.${" more".repeat(350)}`,
    `${"note ".repeat(320)}中 ${"note ".repeat(254)}ok Silverbrook${" more".repeat(260)}`,
    `${"note ".repeat(573)}yes Silverbrookz${" more".repeat(100)}`,
    `${"note ".repeat(511)}project${"x".repeat(323)}${" more".repeat(100)}`,
    `${"note ".repeat(320)}${"tag,".repeat(240)}project${"x".repeat(323)}${" more".repeat(100)}`,
    `${"note ".repeat(512)}𐐀Silverbrook ${"x ".repeat(1500)}`,
  ])("keeps every word whole where a long line is cut into chunks (case %#)", (line) => {
    const chunks = chunkMarkdown(line, { tokens: 400, overlap: 80 });
    const split = (text: string) => text.split(/[^\p{L}\p{N}\p{M}_]+/u).filter(Boolean);
    const words = new Set(split(line));
    const chunkWords = chunks.map((chunk) => split(chunk.text));

    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1600);
      expect(line).toContain(chunk.text);
    }
    for (const word of chunkWords.flat()) {
      expect(words).toContain(word);
    }
    for (const word of words) {
      expect(chunkWords.some((list) => list.includes(word))).toBe(true);
    }
  });

  it("keeps chunks within budget for mixed short and long lines", () => {
    const content = ["intro line", "b".repeat(3000), "outro line"].join("\n");

    const chunks = chunkMarkdown(content, { tokens: 400, overlap: 80 });

    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1600);
    }
    expect(chunks.map((chunk) => chunk.text).join("\n")).toContain("intro line");
    expect(chunks.map((chunk) => chunk.text).join("\n")).toContain("outro line");
  });

  it("subtracts already retained entries from the carry window", () => {
    const content = ["a".repeat(900), "b".repeat(100), "c".repeat(1450)].join("\n");

    const chunks = chunkMarkdown(content, { tokens: 400, overlap: 80 });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      `${"a".repeat(900)}\n${"b".repeat(100)}`,
      `${"b".repeat(100)}\n${"c".repeat(1450)}`,
    ]);
  });

  it.each([
    { label: "common CJK", character: "中", count: 60, retained: 24 },
    { label: "rare BMP CJK", character: "\u3400", count: 60, retained: 8 },
    { label: "supplementary CJK", character: "\u{20000}", count: 60, retained: 6 },
    { label: "emoji", character: "🌸", count: 60, retained: 49 },
    { label: "lone high surrogates", character: "\ud800", count: 120, retained: 99 },
    { label: "lone low surrogates", character: "\udc00", count: 120, retained: 99 },
  ])("preserves the weighted overlap tail for $label", ({ character, count, retained }) => {
    const firstLine = `${"a".repeat(600)}${character.repeat(count)}`;
    const nextLine = "x".repeat(1499);
    const content = [firstLine, nextLine].join("\n");

    const chunks = chunkMarkdown(content, { tokens: 400, overlap: 80 });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      firstLine,
      `${character.repeat(retained)}\n${nextLine}`,
    ]);
    for (const chunk of chunks) {
      expect(estimateStringChars(chunk.text)).toBeLessThanOrEqual(1600);
    }
  });

  it("chunks top-level curated entries without carrying neighboring bullets", () => {
    const text = [
      "# Curated memory",
      "",
      "- Alpha entry",
      "  alpha continuation",
      "- Beta entry",
      "  beta continuation",
      "- Global entry",
    ].join("\n");

    const chunks = chunkMarkdown(text, { tokens: 400, overlap: 40, perEntry: true });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "# Curated memory\n",
      "- Alpha entry\n  alpha continuation",
      "- Beta entry\n  beta continuation",
      "- Global entry",
    ]);
    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine])).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 7],
    ]);
    expect(chunks.map((chunk) => [chunk.entryStartLine, chunk.entryEndLine])).toEqual([
      [undefined, undefined],
      [3, 4],
      [5, 6],
      [7, 7],
    ]);
  });

  it("strips recall annotation carriers while preserving source line positions", () => {
    const text = [
      "- Keep the gateway local. <!-- trigger: gateway setup --> <!-- importance: 9 -->",
      "  <!-- project: github.com/openclaw/openclaw -->",
      "  Keep this ordinary <!-- note: visible --> comment.",
    ].join("\n");

    const stripped = stripMemoryAnnotationCarriers(text);

    expect(stripped).toBe(
      [
        "- Keep the gateway local.",
        "",
        "  Keep this ordinary <!-- note: visible --> comment.",
      ].join("\n"),
    );
    expect(stripped.split("\n")).toHaveLength(text.split("\n").length);
  });

  it("keeps promotion headings and markers out of neighboring entries", () => {
    const text = [
      "- Alpha entry <!-- project: github.com/acme/alpha -->",
      "### Project: github.com/acme/beta",
      "",
      "<!-- openclaw-memory-promotion:memory:beta -->",
      "- Beta entry <!-- project: github.com/acme/beta -->",
    ].join("\n");

    const chunks = chunkMarkdown(text, { tokens: 400, overlap: 40, perEntry: true });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "- Alpha entry <!-- project: github.com/acme/alpha -->",
      "### Project: github.com/acme/beta\n\n<!-- openclaw-memory-promotion:memory:beta -->",
      "- Beta entry <!-- project: github.com/acme/beta -->",
    ]);
    expect(chunks.map((chunk) => [chunk.entryStartLine, chunk.entryEndLine])).toEqual([
      [1, 1],
      [undefined, undefined],
      [5, 5],
    ]);
  });

  it("remaps chunk lines using JSONL source line maps", () => {
    const lineMap = [4, 6, 7, 10, 13];
    const chunks = chunkMarkdown(
      "User: Hello\nAssistant: Hi\nUser: Question\nAssistant: Answer\nUser: Thanks",
      { tokens: 400, overlap: 0 },
    );

    remapChunkLines(chunks, lineMap);

    expect(expectDefined(chunks[0], "chunks[0] test invariant").startLine).toBe(4);
    expect(
      expectDefined(chunks[chunks.length - 1], "chunks[chunks.length - 1] test invariant").endLine,
    ).toBe(13);
  });
});
