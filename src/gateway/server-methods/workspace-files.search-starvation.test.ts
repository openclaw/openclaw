import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchWorkspaceEntries } from "./workspace-files.js";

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

// The Control UI can only trust a bare filename match when the search is complete.
describe("searchWorkspaceEntries budget fairness", () => {
  it("finds shallow and deep matches before the walk cap even after another search caps", async () => {
    const root = makeRoot();
    // This early subtree exceeds the walk budget by itself. Put the sparse deep
    // match about 3,000 entries in, well after the broad query's 500-match cap.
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
    // The target is beyond half the walk budget but the whole tree fits in one walk.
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
});
