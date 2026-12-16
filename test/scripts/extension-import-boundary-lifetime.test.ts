import { writeFileSync } from "node:fs";
import path from "node:path";
import type { CreateSnapshotParams } from "typescript/sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExtensionImportBoundaryChecker } from "../../scripts/lib/extension-import-boundary-checker.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const stats = vi.hoisted(() => ({
  snapshots: 0,
  created: 0,
  disposed: 0,
  live: 0,
  peak: 0,
  closed: 0,
}));
vi.mock("typescript/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("typescript/sync")>();
  return {
    ...actual,
    API: class {
      private native: InstanceType<typeof actual.API>;
      constructor(options: ConstructorParameters<typeof actual.API>[0]) {
        this.native = new actual.API(options);
      }
      createSnapshot(options: CreateSnapshotParams) {
        stats.snapshots++;
        return this.native.createSnapshot(options);
      }
      createSourceFile(fileName: string, content: string) {
        const source = this.native.createSourceFile(fileName, content);
        stats.created++;
        stats.live++;
        stats.peak = Math.max(stats.peak, stats.live);
        return {
          sourceFile: source.sourceFile,
          [Symbol.dispose]() {
            source[Symbol.dispose]();
            stats.disposed++;
            stats.live--;
          },
        };
      }
      close() {
        this.native.close();
        stats.closed++;
      }
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  Object.assign(stats, { snapshots: 0, created: 0, disposed: 0, live: 0, peak: 0, closed: 0 });
});

it("keeps ordered boundary diagnostics without compiler projects or retained syntax files", async () => {
  const root = tempDirs.make("openclaw-boundary-lifetime-");
  writeFileSync(
    path.join(root, "b.tsx"),
    'import "./extensions/second/private.js"; const view = <div />;',
  );
  writeFileSync(path.join(root, "a.ts"), 'import "./extensions/first/private.js";');
  const checker = createExtensionImportBoundaryChecker({ repoRoot: root, roots: ["."] });

  expect(await checker.collectInventory()).toEqual([
    expect.objectContaining({ file: "a.ts", line: 1, resolvedPath: "extensions/first/private.js" }),
    expect.objectContaining({
      file: "b.tsx",
      line: 1,
      resolvedPath: "extensions/second/private.js",
    }),
  ]);
  expect(stats).toEqual({ snapshots: 0, created: 2, disposed: 2, live: 0, peak: 1, closed: 1 });
});

it("releases syntax and compiler when a boundary collector throws", async () => {
  const root = tempDirs.make("openclaw-boundary-lifetime-");
  writeFileSync(path.join(root, "source.ts"), 'import "./extensions/private.js";');
  const checker = createExtensionImportBoundaryChecker({
    repoRoot: root,
    roots: ["."],
    collectEntries() {
      throw new Error("collector failed");
    },
  });

  await expect(checker.collectInventory()).rejects.toThrow("collector failed");
  expect(stats).toEqual({ snapshots: 0, created: 1, disposed: 1, live: 0, peak: 1, closed: 1 });
});
