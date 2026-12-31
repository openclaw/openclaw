import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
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

  const file = (name: string): DirectoryEntry => ({
    name,
    isDirectory: false,
    isFile: true,
    size: 1,
    mtimeMs: 1,
  });
  const directory = (name: string): DirectoryEntry => ({
    ...file(name),
    isDirectory: true,
    isFile: false,
  });
  function remoteRoot(
    readDirectory: (relativePath: string, signal?: AbortSignal) => Promise<DirectoryEntry[]>,
    stat: () => Promise<{ type: "file"; size: number; mtimeMs: number }> = async () => {
      throw new Error("unexpected stat");
    },
  ): WorkspaceRoot {
    const rootReal = path.resolve(os.tmpdir(), "remote-search");
    const unsupported = async (): Promise<never> => {
      throw new Error("unexpected bridge call");
    };
    return {
      rootReal,
      access: {
        bridge: {
          readDirectory: ({ filePath, signal }) =>
            readDirectory(path.relative(rootReal, filePath).split(path.sep).join("/"), signal),
          stat,
          readFile: unsupported,
          readFileWithSource: unsupported,
          writeFile: unsupported,
          createFileExclusive: unsupported,
        },
      },
    };
  }

  it("lists remote directories ahead while keeping breadth-first result order", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `d${String(index).padStart(2, "0")}`);
    let active = 0;
    let peak = 0;
    const root = remoteRoot(async (dir) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setTimeout(resolve, dir ? 20 - Number(dir.slice(1, 3)) : 0);
      });
      active -= 1;
      if (!dir) {
        return names.map(directory);
      }
      return dir.includes("/") ? [file("needle.txt")] : [directory("nested"), file("needle.txt")];
    });

    const [result] = await searchWorkspaceEntries(root, ["needle"]);

    expect(peak).toBe(8);
    expect(result).toMatchObject({ truncated: false });
    expect(result?.entries.map((entry) => entry.path)).toEqual([
      ...names.map((name) => `${name}/needle.txt`),
      ...names.map((name) => `${name}/nested/needle.txt`),
    ]);
  });

  it("reports a directory failure only when the walk reaches it", async () => {
    const matches = Array.from({ length: MAX_SEARCH_ENTRIES }, (_, index) =>
      file(`match-${index}`),
    );
    const listing = (first: DirectoryEntry[]) =>
      remoteRoot(async (dir) => {
        if (dir === "broken") {
          throw new Error("listing failed");
        }
        return dir ? first : [directory("a"), directory("broken")];
      });

    await expect(searchWorkspaceEntries(listing(matches), ["match"])).resolves.toMatchObject([
      { truncated: true },
    ]);
    await expect(searchWorkspaceEntries(listing([file("other")]), ["match"])).rejects.toThrow(
      "listing failed",
    );
  });

  it("stops reading ahead once the search has its answer", async () => {
    const matches = Array.from({ length: MAX_SEARCH_ENTRIES }, (_, index) =>
      file(`match-${index}`),
    );
    const releases: Array<() => void> = [];
    let stats = 0;
    const root = remoteRoot(
      async (dir) =>
        dir === "a"
          ? matches
          : dir
            ? Array.from({ length: 50 }, (_, index) => ({
                name: `old-${index}`,
                isDirectory: false,
              }))
            : [directory("a"), directory("old-node")],
      async () => {
        stats += 1;
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { type: "file", size: 1, mtimeMs: 1 };
      },
    );

    await searchWorkspaceEntries(root, ["match"]);
    const finishedAt = stats;
    releases.forEach((release) => release());
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });

    expect(stats).toBe(finishedAt);
  });

  it("cancels an unused directory listing when the search ends", async () => {
    const matches = Array.from({ length: MAX_SEARCH_ENTRIES }, (_, index) =>
      file(`match-${index}`),
    );
    let unused: AbortSignal | undefined;
    const root = remoteRoot(async (dir, signal) => {
      if (dir === "unused") {
        unused = signal;
        await new Promise(() => {});
      }
      return dir ? matches : [directory("a"), directory("unused")];
    });

    await searchWorkspaceEntries(root, ["match"]);

    expect(unused?.aborted).toBe(true);
  });

  it("stops before using listings read ahead when access ends", async () => {
    let current = true;
    const nextListed = createDeferred();
    const root = remoteRoot(async (dir) => {
      if (dir === "a") {
        await nextListed.promise;
        current = false;
      }
      if (dir === "b") {
        nextListed.resolve();
      }
      return dir ? [file("needle.txt")] : [directory("a"), directory("b")];
    });

    await expect(
      searchWorkspaceEntries(root, ["needle"], undefined, () => {
        if (!current) {
          throw new Error("access ended");
        }
      }),
    ).rejects.toThrow("access ended");
  });
});
