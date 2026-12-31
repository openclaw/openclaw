import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DirectoryEntry } from "../../infra/directory-entries.js";
import { MAX_SEARCH_ENTRIES, searchWorkspaceEntries } from "./workspace-file-search.js";
import type { WorkspaceRoot } from "./workspace-fs.js";

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-search-starvation-"));
  roots.push(root);
  return root;
}

function writeFile(root: string, relativePath: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "x\n");
}

function createRemoteWorkspaceRoot(params: {
  rootReal: string;
  readDirectory: (params: { filePath: string }) => Promise<DirectoryEntry[]>;
  stat: (params: { filePath: string }) => Promise<{
    type: "file" | "directory" | "other";
    size: number;
    mtimeMs: number;
  } | null>;
}): WorkspaceRoot {
  const unsupported = async (): Promise<never> => {
    throw new Error("unexpected bridge call in search test");
  };
  return {
    rootReal: params.rootReal,
    access: {
      bridge: {
        readDirectory: params.readDirectory,
        stat: params.stat,
        readFile: unsupported,
        readFileWithSource: unsupported,
        writeFile: unsupported,
        createFileExclusive: unsupported,
      },
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("searchWorkspaceEntries budget fairness", () => {
  it("finds shallow and deep matches before the walk cap even after another search caps", async () => {
    const root = makeRoot();
    for (let dir = 0; dir < 51; dir += 1) {
      const dirName = `aaa-wide/${String(dir).padStart(2, "0")}`;
      for (let file = 0; file < 100; file += 1) {
        const name = dir === 29 && file === 0 ? "depth-target.txt" : `nested-${file}.txt`;
        writeFile(root, `${dirName}/${name}`);
      }
    }
    writeFile(root, "zzz-target.txt");
    writeFile(root, "zzz-late-dir/inside.txt");

    const [broad, ...sparse] = await searchWorkspaceEntries(root, [
      "nested-",
      "zzz-target.txt",
      "inside.txt",
      "depth-target.txt",
    ]);

    expect(broad?.entries).toHaveLength(500);
    expect(broad?.truncated).toBe(true);
    expect(
      sparse.map(({ entries, truncated }) => ({
        paths: entries.map((entry) => entry.path),
        truncated,
      })),
    ).toEqual([
      { paths: ["zzz-target.txt"], truncated: true },
      { paths: ["zzz-late-dir/inside.txt"], truncated: true },
      { paths: ["aaa-wide/29/depth-target.txt"], truncated: true },
    ]);
  });

  it("completes both searches when they fold to the same query", async () => {
    const root = makeRoot();
    for (let dir = 0; dir < 30; dir += 1) {
      const dirName = `fff-${String(dir).padStart(2, "0")}`;
      for (let file = 0; file < 100; file += 1) {
        const name = dir === 29 && file === 0 ? "ZZZ.md" : `aaa-${file}.txt`;
        writeFile(root, `${dirName}/${name}`);
      }
    }

    const results = await searchWorkspaceEntries(root, ["ZZZ.md", "zzz.md"]);

    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.entries.map((entry) => entry.path)).toEqual(["fff-29/ZZZ.md"]);
      expect(result.truncated).toBe(false);
    }
  });

  it("skips VCS metadata directories without marking the search incomplete", async () => {
    const root = makeRoot();
    writeFile(root, ".git/objects/deadbeef.txt");
    writeFile(root, ".hg/store/deadbeef.txt");
    writeFile(root, "visible.txt");

    expect(await searchWorkspaceEntries(root, ["deadbeef.txt"])).toEqual([
      { entries: [], truncated: false },
    ]);
  });

  it("hydrates remote stats only for matching search entries", async () => {
    const remoteRootReal = path.resolve(os.tmpdir(), "openclaw-remote-ws");
    const alphaDir = path.join(remoteRootReal, "alpha");
    const betaDir = path.join(remoteRootReal, "beta");
    const needlePath = path.join(betaDir, "needle-file.ts");
    const statPaths: string[] = [];
    const readDirPaths: string[] = [];
    const dirs = new Map<string, DirectoryEntry[]>([
      [
        remoteRootReal,
        [
          { name: "alpha", isDirectory: true },
          { name: "beta", isDirectory: true },
        ],
      ],
      [
        alphaDir,
        Array.from({ length: 40 }, (_, i) => ({
          name: `noise-${i}.ts`,
          isDirectory: false,
          isFile: true,
        })),
      ],
      [
        betaDir,
        [
          ...Array.from({ length: 39 }, (_, i) => ({
            name: `other-${i}.ts`,
            isDirectory: false,
            isFile: true,
          })),
          { name: "needle-file.ts", isDirectory: false, isFile: true },
        ],
      ],
    ]);

    const remoteRoot = createRemoteWorkspaceRoot({
      rootReal: remoteRootReal,
      readDirectory: async ({ filePath }) => {
        readDirPaths.push(filePath);
        return dirs.get(filePath) ?? [];
      },
      stat: async ({ filePath }) => {
        statPaths.push(filePath);
        return { type: "file", size: 42, mtimeMs: 1_700_000_000_123 };
      },
    });

    const [res] = await searchWorkspaceEntries(remoteRoot, ["needle-file"]);
    expect(res?.truncated).toBe(false);
    expect(res?.entries).toEqual([
      {
        path: "beta/needle-file.ts",
        name: "needle-file.ts",
        kind: "file",
        size: 42,
        updatedAtMs: 1_700_000_000_123,
      },
    ]);
    expect(readDirPaths.toSorted()).toEqual([remoteRootReal, alphaDir, betaDir].toSorted());
    expect(statPaths).toEqual([needlePath]);
  });

  it("counts only surviving validated entries toward the 500-result cap and defers speculative directory errors", async () => {
    const remoteRootReal = path.resolve(os.tmpdir(), "openclaw-remote-cap");
    const dirA = path.join(remoteRootReal, "a-matches");
    const dirB = path.join(remoteRootReal, "b-broken");
    const skippedSymlink = path.join(dirA, "item-000-symlink.ts");
    const entriesA: DirectoryEntry[] = [
      { name: "item-000-symlink.ts", isDirectory: false },
      ...Array.from({ length: MAX_SEARCH_ENTRIES + 2 }, (_, i) => ({
        name: `item-${String(i + 1).padStart(3, "0")}.ts`,
        isDirectory: false,
      })),
    ];
    let statCount = 0;

    const remoteRoot = createRemoteWorkspaceRoot({
      rootReal: remoteRootReal,
      readDirectory: async ({ filePath }) => {
        if (filePath === remoteRootReal) {
          return [
            { name: "a-matches", isDirectory: true },
            { name: "b-broken", isDirectory: true },
          ];
        }
        if (filePath === dirA) {
          return entriesA;
        }
        if (filePath === dirB) {
          throw new Error("corrupt directory listing");
        }
        return [];
      },
      stat: async ({ filePath }) => {
        statCount += 1;
        if (filePath === skippedSymlink) {
          const error = Object.assign(new Error("symlink rejected"), { code: "SYMLINK_REDIRECT" });
          throw error;
        }
        return { type: "file", size: 10, mtimeMs: 1_700_000_000_000 };
      },
    });

    const [res] = await searchWorkspaceEntries(remoteRoot, ["item-"]);
    expect(res?.truncated).toBe(true);
    expect(res?.entries).toHaveLength(MAX_SEARCH_ENTRIES);
    expect(res?.entries[0]?.path).toBe("a-matches/item-001.ts");
    expect(res?.entries.at(-1)?.path).toBe(
      `a-matches/item-${String(MAX_SEARCH_ENTRIES).padStart(3, "0")}.ts`,
    );
    expect(statCount).toBe(MAX_SEARCH_ENTRIES + 1);
  });

  it("ignores symlinked files and directories during local search while preserving directory relevance", async () => {
    const root = makeRoot();
    const outside = makeRoot();
    writeFile(outside, "escaped-target.txt");
    writeFile(root, "pkg/nested/target-match.ts");
    writeFile(root, "pkg/nested/other.ts");
    fs.symlinkSync(path.join(outside, "escaped-target.txt"), path.join(root, "target-link.txt"));
    fs.symlinkSync(outside, path.join(root, "linked-dir"));

    const relevance = new Map<string, "read" | "written" | "mixed">([
      ["pkg/nested/target-match.ts", "read"],
      ["pkg/nested/other.ts", "written"],
    ]);

    const [fileRes, dirRes] = await searchWorkspaceEntries(root, ["target", "nested"], relevance);
    expect(
      fileRes?.entries.map((entry) => ({ path: entry.path, sessionKind: entry.sessionKind })),
    ).toEqual([{ path: "pkg/nested/target-match.ts", sessionKind: "read" }]);
    expect(
      dirRes?.entries.map((entry) => ({
        path: entry.path,
        kind: entry.kind,
        sessionKind: entry.sessionKind,
      })),
    ).toEqual([
      { path: "pkg/nested", kind: "directory", sessionKind: "mixed" },
      { path: "pkg/nested/other.ts", kind: "file", sessionKind: "written" },
      { path: "pkg/nested/target-match.ts", kind: "file", sessionKind: "read" },
    ]);
  });
});
