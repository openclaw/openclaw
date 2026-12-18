import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { useSqliteTempDirs } from "./sqlite-shard-lifecycle.test-support.js";
import { withSqliteSnapshotReuse } from "./sqlite-snapshot-reuse.js";
import {
  getArtifactPreservingSqliteRead,
  prepareArtifactPreservingSqliteRead,
  prepareSqliteReadOnlyLocationAwaited,
  prepareSqliteReadOnlyLocationSync,
} from "./sqlite-snapshot-source.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

const worker = vi.hoisted(() => ({ copies: 0, retainedChildren: 0 }));

vi.mock("./sqlite-readonly-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sqlite-readonly-worker.js")>()),
  createScopedSqliteReadOnlyWorker: () => {
    worker.retainedChildren += 1;
    throw new Error("a scoped reader must not retain a child");
  },
  runSqliteReadOnlyWorker: async (source: string, options: { stagingRoot: string }) => {
    worker.copies += 1;
    const location = path.join(options.stagingRoot, "database.sqlite");
    fs.copyFileSync(source, location);
    return location;
  },
  runSqliteReadOnlyWorkerSync: (source: string, stagingRoot: string) => {
    worker.copies += 1;
    const location = path.join(stagingRoot, "database.sqlite");
    fs.copyFileSync(source, location);
    return location;
  },
}));

const directories = useSqliteTempDirs();

it.each(["canonical", "symlink"] as const)(
  "shares the %s source image, rejects replacement and cleans up on failure",
  async (layout) => {
    const source = settledSource();
    const linkedDir = path.join(directories.make("sqlite-source-alias-"), "linked");
    if (layout === "symlink") {
      fs.symlinkSync(
        path.dirname(source),
        linkedDir,
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    const locator = layout === "symlink" ? path.join(linkedDir, path.basename(source)) : source;
    let image: string | undefined;
    await expect(
      withArtifactPreservingStateReads(
        async () => {
          await prepareArtifactPreservingSqliteRead(locator);
          image = getArtifactPreservingSqliteRead(source)!.canonicalPath;
          await prepareArtifactPreservingSqliteRead(source);
          expect(getArtifactPreservingSqliteRead(source)?.canonicalPath).toBe(image);
          expect(getArtifactPreservingSqliteRead(locator)?.canonicalPath).toBe(image);
          expect(fs.readFileSync(image, "utf8")).toBe("main");
          expect(worker.copies).toBe(1);
          fs.renameSync(source, `${source}.original`);
          fs.writeFileSync(source, "replacement");
          expect(() => getArtifactPreservingSqliteRead(locator)).toThrow(/identity changed/);
          throw new Error("inspection failed");
        },
        { agentDatabases: true },
      ),
    ).rejects.toThrow("inspection failed");
    expect(fs.existsSync(image!)).toBe(false);
    expect(fs.readFileSync(source, "utf8")).toBe("replacement");
  },
);

it("rejects a captured source replaced before preparation", async () => {
  const source = settledSource();
  const identity = readDatabasePathIdentitySync(source);
  await withArtifactPreservingStateReads(
    async () => {
      fs.renameSync(source, `${source}.original`);
      fs.writeFileSync(source, "replacement");
      await expect(
        prepareArtifactPreservingSqliteRead(source, undefined, identity),
      ).rejects.toThrow(/identity changed/);
      expect(() => getArtifactPreservingSqliteRead(source, identity)).toThrow(/identity changed/);
    },
    { agentDatabases: true },
  );
  expect(worker.copies).toBe(0);
});

function settledSource() {
  const source = path.join(directories.make("sqlite-source-reuse-"), "source.sqlite");
  fs.writeFileSync(source, "main");
  const aged = new Date(Date.now() - 60_000);
  fs.utimesSync(source, aged, aged);
  return source;
}

beforeEach(() => {
  worker.copies = 0;
  worker.retainedChildren = 0;
});

it("copies an unchanged source once across a scope's read-only requests", () =>
  withSqliteSnapshotReuse(async () => {
    const source = settledSource();
    const first = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
    const second = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
    expect(second.location).toBe(first.location);
    first.cleanup();
    second.cleanup();
    const third = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
    expect(fs.readFileSync(third.location, "utf8")).toBe("main");
    third.cleanup();
    expect(worker.copies).toBe(1);
  }));

it("copies again after a commit, and never lends to a caller that did not opt in", () =>
  withSqliteSnapshotReuse(async () => {
    const source = settledSource();
    const image = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
    const exclusive = prepareSqliteReadOnlyLocationSync(source);
    expect(exclusive.location).not.toBe(image.location);
    expect(worker.copies).toBe(2);
    exclusive.cleanup();
    fs.writeFileSync(`${source}-wal`, "frame");
    const fresh = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
    expect(fresh.location).not.toBe(image.location);
    expect(worker.copies).toBe(3);
    image.cleanup();
    fresh.cleanup();
  }));

it("copies per request outside a reuse scope", () => {
  const source = settledSource();
  const first = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
  const second = prepareSqliteReadOnlyLocationSync(source, undefined, { reuse: true });
  expect(second.location).not.toBe(first.location);
  expect(worker.copies).toBe(2);
  first.cleanup();
  second.cleanup();
});

it("seeds a scope's image for awaited readers without retaining a child", () =>
  withSqliteSnapshotReuse(async () => {
    const source = settledSource();
    const request = {
      signal: new AbortController().signal,
      expectedSourceIdentity: readDatabasePathIdentitySync(source),
      reuse: true,
    } as const;
    const first = await prepareSqliteReadOnlyLocationAwaited(source, request);
    await first.cleanupAsync();
    const second = await prepareSqliteReadOnlyLocationAwaited(source, request);
    expect(second.location).toBe(first.location);
    await second.cleanupAsync();
    expect(worker).toEqual({ copies: 1, retainedChildren: 0 });
  }));

it("keeps the retained child for awaited readers outside a scope", async () => {
  const source = settledSource();
  await expect(
    prepareSqliteReadOnlyLocationAwaited(source, {
      signal: new AbortController().signal,
      expectedSourceIdentity: readDatabasePathIdentitySync(source),
      reuse: true,
    }),
  ).rejects.toThrow("must not retain a child");
  expect(worker.retainedChildren).toBe(1);
});
