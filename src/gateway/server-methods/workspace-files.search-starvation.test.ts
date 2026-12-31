import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchWorkspaceEntries } from "./workspace-file-search.js";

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
    const statPaths: string[] = [];
    const readDirPaths: string[] = [];
    const dirs = new Map<string, Array<{ name: string; isDirectory: boolean; isFile?: boolean }>>([
      [
        "/remote",
        [
          { name: "alpha", isDirectory: true },
          { name: "beta", isDirectory: true },
        ],
      ],
      [
        "/remote/alpha",
        Array.from({ length: 40 }, (_, i) => ({
          name: `noise-${i}.ts`,
          isDirectory: false,
          isFile: true,
        })),
      ],
      [
        "/remote/beta",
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

    const remoteRoot = {
      rootReal: "/remote",
      access: {
        memoryResource: "remote",
        bridge: {
          readDirectory: async ({ filePath }: { filePath: string }) => {
            readDirPaths.push(filePath);
            return dirs.get(filePath) ?? [];
          },
          stat: async ({ filePath }: { filePath: string }) => {
            statPaths.push(filePath);
            return { type: "file" as const, size: 42, mtimeMs: 1_700_000_000_123 };
          },
        },
      },
    };

    const [res] = await searchWorkspaceEntries(remoteRoot as never, ["needle-file"]);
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
    expect(readDirPaths.toSorted()).toEqual(["/remote", "/remote/alpha", "/remote/beta"]);
    expect(statPaths).toEqual(["/remote/beta/needle-file.ts"]);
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
