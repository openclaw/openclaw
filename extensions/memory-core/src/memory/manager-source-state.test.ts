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
import { afterEach, expect, it } from "vitest";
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
