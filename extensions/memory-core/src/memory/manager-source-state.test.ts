import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  buildFileEntry,
  ensureMemoryIndexSchema,
  listMemoryFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import {
  inspectMemorySourceState,
  loadMemorySourceFileState,
  resolveMemorySourceFileEntries,
} from "./manager-source-state.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const inspect = (workspaceDir: string, extraPaths: { path: string; pattern?: string }[]) =>
  inspectMemorySourceState({
    readIndexedRows: async () => [],
    workspaceDir,
    settings: { extraPaths, multimodal: { enabled: false, modalities: [], maxFileBytes: 0 } },
    concurrency: 2,
  });
async function fixture(canonicalMemory = true) {
  const workspaceDir = tempDirs.make("openclaw-memory-source-");
  const vaultDir = tempDirs.make("openclaw-memory-vault-");
  await fs.mkdir(path.join(workspaceDir, "memory"));
  if (canonicalMemory) {
    await fs.writeFile(path.join(workspaceDir, "memory", "notes.md"), "# Canonical\n");
  }
  await fs.writeFile(path.join(vaultDir, "vault-note.md"), "# Vault\n");
  return { workspaceDir, vaultDir };
}

it("skips unsupported paths before inspection and validates supported files after reading", async () => {
  const { workspaceDir } = await fixture(false);
  const jpeg = path.join(workspaceDir, "photo.jpg");
  const webp = path.join(workspaceDir, "blocked.WEBP");
  const disguised = path.join(workspaceDir, "disguised.jpg");
  await fs.writeFile(jpeg, Buffer.from("ffd8ffe000104a4649460001", "hex"));
  await fs.writeFile(disguised, Buffer.from("524946460c000000574542505650382000000000", "hex"));
  const unreadable = new Error("unreadable file");
  const scan = (deny: string) =>
    resolveMemorySourceFileEntries({
      workspaceDir,
      settings: {
        extraPaths: [],
        mediaMimeTypes: ["image/jpeg"],
        multimodal: { enabled: true, modalities: ["image"], maxFileBytes: 1024 },
      },
      concurrency: 1,
      files: {
        listFiles: async () => [webp, jpeg, disguised],
        inspectFile: async (file, ...args) => {
          if (file === deny) {
            throw unreadable;
          }
          return buildFileEntry(file, ...args);
        },
      },
    });
  const result = await scan(webp);
  expect(result.entries.map((entry) => entry.path)).toEqual(["photo.jpg"]);
  expect(result.skippedMedia).toEqual([
    "Skipped blocked.WEBP (unsupported media format: image/webp).",
    "Skipped disguised.jpg (unsupported media format: image/webp).",
  ]);
  await expect(scan(jpeg)).rejects.toBe(unreadable);
});

it("skips an explicitly selected unsupported dotfile without reading it", async () => {
  const { workspaceDir } = await fixture(false);
  const dir = path.join(workspaceDir, "media");
  await fs.mkdir(dir);
  const webp = path.join(dir, ".webp");
  const jpeg = path.join(dir, ".jpg");
  await fs.writeFile(webp, "");
  await fs.writeFile(jpeg, Buffer.from("ffd8ffe000104a4649460001", "hex"));
  const result = await resolveMemorySourceFileEntries({
    workspaceDir,
    settings: {
      extraPaths: [{ path: webp }, { path: jpeg }],
      mediaMimeTypes: ["image/jpeg"],
      multimodal: { enabled: true, modalities: ["image"], maxFileBytes: 1024 },
    },
    concurrency: 1,
    files: {
      listFiles: listMemoryFiles,
      inspectFile: async (file, ...args) => {
        if (file === webp) {
          throw new Error("unsupported dotfile opened");
        }
        return buildFileEntry(file, ...args);
      },
    },
  });
  expect(result.entries.map((entry) => entry.path)).toEqual(["media/.jpg"]);
  expect(result.skippedMedia).toEqual([
    "Skipped media/.webp (unsupported media format: image/webp).",
  ]);
});

it.each([
  { preflight: undefined, label: "runtime-only" },
  { preflight: ["image/jpeg", "image/webp"], label: "narrower runtime" },
  { preflight: ["image/webp"], label: "replacement runtime" },
])(
  "distinguishes unverified media from offline source drift with $label formats",
  async ({ preflight }) => {
    const { workspaceDir } = await fixture();
    const media = path.join(workspaceDir, "media");
    await fs.mkdir(media);
    const photo = path.join(media, "photo.jpg");
    await fs.writeFile(photo, Buffer.from("ffd8ffe000104a4649460001", "hex"));
    await fs.writeFile(
      path.join(media, "other.webp"),
      Buffer.from("524946460c000000574542505650382000000000", "hex"),
    );
    const scan = {
      workspaceDir,
      settings: {
        extraPaths: [{ path: media }],
        mediaMimeTypes: preflight,
        multimodal: { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 },
      },
      concurrency: 1,
    };
    const runtime = ["image/jpeg"];
    const { entries } = await resolveMemorySourceFileEntries({ ...scan, mediaMimeTypes: runtime });
    expect(entries.map((entry) => entry.path).toSorted()).toEqual([
      "media/photo.jpg",
      "memory/notes.md",
    ]);
    const status = (mediaMimeTypes?: string[]) =>
      inspectMemorySourceState({ ...scan, mediaMimeTypes, readIndexedRows: async () => entries });

    await expect(status()).resolves.toMatchObject({
      dirty: false,
      eligible: null,
      issues: [expect.stringContaining("--deep")],
    });
    await expect(status(runtime)).resolves.toMatchObject({
      dirty: false,
      eligible: 2,
      issues: ["Skipped media/other.webp (unsupported media format: image/webp)."],
    });
    await expect(status(["image/jpeg", "image/webp"])).resolves.toMatchObject({
      dirty: true,
      eligible: 3,
    });
    await expect(status([])).resolves.toMatchObject({ dirty: true, eligible: 1 });

    const added = path.join(media, "added.jpeg");
    await fs.copyFile(photo, added);
    await expect(status()).resolves.toMatchObject({
      dirty: preflight === undefined || preflight.includes("image/jpeg"),
      eligible: null,
      issues: [expect.stringContaining("--deep")],
    });
    await expect(status(runtime)).resolves.toMatchObject({ dirty: true, eligible: 3 });
    await fs.unlink(added);
    await fs.appendFile(photo, "changed");
    await expect(status()).resolves.toMatchObject({ dirty: true });
    await fs.unlink(photo);
    await expect(status()).resolves.toMatchObject({ dirty: true });
  },
);

it("defers the managed count without opening a preflight-excluded file until runtime verification", async () => {
  const { workspaceDir } = await fixture(false);
  const photo = path.join(workspaceDir, "photo.jpg");
  const blocked = path.join(workspaceDir, "blocked.webp");
  await fs.writeFile(photo, Buffer.from("ffd8ffe000104a4649460001", "hex"));
  await fs.writeFile(blocked, "webp", { mode: 0 });
  const imageTypes = ["image/jpeg", "image/png", "image/gif"];
  const scan = {
    workspaceDir,
    settings: {
      extraPaths: [{ path: photo }, { path: blocked }],
      mediaMimeTypes: imageTypes,
      multimodal: { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 },
    },
    concurrency: 1,
  };
  const { entries } = await resolveMemorySourceFileEntries({ ...scan, mediaMimeTypes: imageTypes });
  const status = (mediaMimeTypes?: string[]) =>
    inspectMemorySourceState({ ...scan, mediaMimeTypes, readIndexedRows: async () => entries });
  const provisional = { eligible: null, issues: [expect.stringContaining("--deep")] };
  await expect(status()).resolves.toMatchObject({ ...provisional, dirty: false });
  await expect(status(imageTypes)).resolves.toMatchObject({
    dirty: false,
    eligible: 1,
    issues: ["Skipped blocked.webp (unsupported media format: image/webp)."],
  });
  await fs.writeFile(path.join(workspaceDir, "memory", "added.md"), "New note");
  await expect(status()).resolves.toMatchObject({ ...provisional, dirty: true });
  await expect(status(imageTypes)).resolves.toMatchObject({ dirty: true, eligible: 2 });
});

it.each([
  { label: "without an indexed WebP", indexed: false },
  { label: "with an indexed WebP sibling", indexed: true },
])("keeps cold preflight exclusions provisional $label", async ({ indexed }) => {
  const workspaceDir = tempDirs.make("openclaw-memory-preflight-");
  const photo = path.join(workspaceDir, "photo.webp");
  const saved = path.join(workspaceDir, "saved.webp");
  const webp = Buffer.from("524946460c000000574542505650382000000000", "hex");
  const runtime = ["image/jpeg", "image/webp"];
  const scan = {
    workspaceDir,
    settings: {
      extraPaths: [{ path: photo }, { path: saved }],
      mediaMimeTypes: ["image/jpeg"],
      multimodal: { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 },
    },
    concurrency: 1,
  };
  if (indexed) {
    await fs.writeFile(saved, webp);
  }
  const { entries } = await resolveMemorySourceFileEntries({ ...scan, mediaMimeTypes: runtime });
  await fs.writeFile(photo, webp);
  const inspectFile = vi.fn(buildFileEntry);
  const status = (mediaMimeTypes?: string[]) =>
    inspectMemorySourceState({
      ...scan,
      mediaMimeTypes,
      readIndexedRows: async () => entries,
      files: { listFiles: listMemoryFiles, inspectFile },
    });
  await expect(status()).resolves.toMatchObject({
    dirty: false,
    eligible: null,
    issues: [expect.stringContaining("--deep")],
  });
  expect(inspectFile.mock.calls.map(([file]) => file)).toEqual(indexed ? [saved] : []);
  await expect(status(runtime)).resolves.toMatchObject({
    dirty: true,
    eligible: indexed ? 2 : 1,
    issues: [],
  });
  inspectFile.mockClear();
  await expect(status([])).resolves.toMatchObject({
    dirty: indexed,
    eligible: 0,
    issues: expect.arrayContaining(["Skipped photo.webp (unsupported media format: image/webp)."]),
  });
  expect(inspectFile).not.toHaveBeenCalled();
});

it("stops dispatching file inspections after discovery is cancelled", async () => {
  const controller = new AbortController();
  const cancelled = new Error("Discovery cancelled");
  const started = createDeferred();
  const release = createDeferred();
  const inspected: string[] = [];
  const discovery = resolveMemorySourceFileEntries({
    workspaceDir: tempDirs.make("openclaw-cancel-discovery-"),
    settings: { extraPaths: [], multimodal: { enabled: false, modalities: [], maxFileBytes: 0 } },
    concurrency: 1,
    signal: controller.signal,
    files: {
      listFiles: async () => ["first.md", "second.md"],
      inspectFile: async (file) => {
        inspected.push(file);
        started.resolve();
        await release.promise;
        return null;
      },
    },
  });
  try {
    await Promise.race([started.promise, discovery]);
    controller.abort(cancelled);
    release.resolve();
    await expect(discovery).rejects.toBe(cancelled);
    expect(inspected).toEqual(["first.md"]);
  } finally {
    release.resolve();
    await Promise.allSettled([discovery]);
  }
});

const first = { path: "memory/one.md", hash: "hash-1", mtime: 100.25, size: 10 };
const second = { path: "memory/two.md", hash: "hash-2", mtime: 200.5, size: 20 };
it.each([
  [undefined, [first, second]],
  [[], []],
  [["memory/one.md", "memory/one.md", "missing' OR 1=1 --"], [first]],
  [[...Array.from({ length: 33_000 }, (_, i) => `missing-${i}`), "memory/one.md"], [first]],
] as const)("loads complete source snapshots with path filters", (paths, expected) => {
  using db = new DatabaseSync(":memory:");
  ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
  const insert = db.prepare(
    "INSERT INTO memory_index_sources(path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run("memory/one.md", "memory", "hash-1", 100.25, 10);
  insert.run("memory/two.md", "memory", "hash-2", 200.5, 20);
  insert.run("memory/one.md", "sessions", "session-hash", 300.75, 30);
  const load = () => loadMemorySourceFileState({ db, source: "memory", paths });
  expect(load()).toEqual(expected);
  if (paths === undefined) {
    db.prepare("DELETE FROM memory_index_sources WHERE source = ?").run("memory");
    expect(load()).toEqual([]);
  }
});
it.skipIf(process.platform === "win32").each(["canonical", "empty", "nested"])(
  "diagnoses symlink roots and nested links with %s memory",
  async (mode) => {
    const canonicalMemory = mode !== "empty";
    const { workspaceDir, vaultDir } = await fixture(canonicalMemory);
    if (mode === "nested") {
      const nestedTarget = tempDirs.make("openclaw-memory-nested-");
      await fs.writeFile(path.join(nestedTarget, "excluded.md"), "# Excluded\n");
      await fs.symlink(nestedTarget, path.join(vaultDir, "nested"), "dir");
      await expect(inspect(workspaceDir, [{ path: vaultDir }])).resolves.toMatchObject({
        eligible: 2,
        issues: [],
      });
      return;
    }
    const linkedRoot = path.join(workspaceDir, "obsidian");
    await fs.symlink(vaultDir, linkedRoot, "dir");
    await fs.mkdir(path.join(workspaceDir, ".openclaw-repair"));
    await fs.symlink(vaultDir, path.join(workspaceDir, ".openclaw-repair", "root-memory"), "dir");

    const inspection = await inspect(workspaceDir, [
      { path: "obsidian" },
      { path: "./obsidian", pattern: "*.md" },
      { path: ".openclaw-repair/root-memory" },
      { path: "missing" },
    ]);

    expect(inspection).toMatchObject({
      eligible: canonicalMemory ? 1 : 0,
      issues: [
        ...(canonicalMemory ? [] : ["no eligible memory files found"]),
        expect.stringContaining('extra path "' + linkedRoot + '" is a symlink root'),
      ],
    });
    expect(inspection.issues.at(-1)).toContain("configure its resolved absolute directory");
  },
);
