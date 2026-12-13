import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256File } from "../../infra/directory-durability.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { sampleTrackedWorkerMemory } from "../../infra/worker-cpu.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
import {
  readExactStateSnapshot,
  restoreExactStateMetadata,
  type ExactStateSnapshot,
} from "./snapshot-exact-state.js";

const sharedName = `sharedindex.${"0".repeat(40)}`;

async function fixture(root: string) {
  const repo = await initializeGitFixture(root, "repo", "README.md", "base\n");
  const head = await git(repo, "rev-parse", "HEAD");
  const checkout = path.join(root, "state", "restored");
  await git(repo, "worktree", "add", "--detach", "--no-checkout", checkout, head);
  const gitDirectory = path.dirname(
    path.resolve(checkout, await git(checkout, "rev-parse", "--git-path", "index")),
  );
  const blob = async (name: string, text: string) => {
    const file = path.join(root, name);
    await fs.writeFile(file, text);
    return { bytes: Buffer.from(text), oid: await git(repo, "hash-object", "-w", file) };
  };
  const index = await blob("captured-index", "captured index bytes\n");
  const shared = await blob("captured-shared-index", "captured shared index bytes\n");
  const stat = await fs.stat(checkout);
  const metadata: ExactStateSnapshot = {
    version: 1,
    sourceIdentity: { device: stat.dev.toString(), inode: stat.ino.toString() },
    retirementName: `.openclaw-retiring-${"0".repeat(36)}`,
    head,
    branch: "openclaw/restored",
    branchHead: head,
    indexSha256: createHash("sha256").update(index.bytes).digest("hex"),
    index: { blob: index.oid, mode: 0o444, mtimeMs: 1_700_000_000_000 },
    sharedIndex: { name: sharedName, blob: shared.oid },
    files: [],
  };
  const temporaryRoot = path.join(
    checkout,
    ".openclaw-restore-00000000-0000-4000-8000-000000000000",
  );
  return { repo, checkout, gitDirectory, index, shared, metadata, temporaryRoot };
}

describe.skipIf(process.platform === "win32")("exact-state index publication", () => {
  it("captures and restores a large blob with bounded Gateway buffers", async () => {
    await withTempDir("openclaw-exact-large-", async (root) => {
      const repo = await initializeGitFixture(root, "repo", "README.md", "base\n");
      const checkout = path.join(root, "restored");
      const head = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "--detach", head);
      const fileName = process.platform === "linux" ? Buffer.from([0xfe]) : Buffer.from("binary");
      const file = (dir: string) => Buffer.concat([Buffer.from(`${dir}/`), fileName]);
      const fileSize = 72 * 1024 * 1024;
      {
        await using handle = await fs.open(file(repo), "wx", 0o751);
        await handle.write(Buffer.from([0, 255, 13, 10]), 0, 4, fileSize - 4);
      }
      await fs.chmod(file(repo), 0o751);
      await fs.symlink(fileName, path.join(repo, "link"));
      const indexSha256 = createHash("sha256")
        .update(await fs.readFile(path.join(repo, ".git", "index")))
        .digest("hex");
      const initial = process.memoryUsage().arrayBuffers;
      let hostPeak = initial;
      let workerPeak: number | undefined;
      const timer = setInterval(() => {
        hostPeak = Math.max(hostPeak, process.memoryUsage().arrayBuffers);
        for (const worker of sampleTrackedWorkerMemory().workerHeaps) {
          if (worker.script === "git-operation.worker.js" && worker.arrayBuffers !== undefined) {
            workerPeak = Math.max(workerPeak ?? 0, worker.arrayBuffers);
          }
        }
      }, 5);
      try {
        const { snapshotRef } = await runGitWorkerOperation(
          {
            type: "worktree.snapshot",
            input: {
              worktreeId: "large",
              checkoutPath: repo,
              repoRoot: repo,
              reason: "test",
              provisionedPaths: [],
              exactState: {
                branch: "main",
                expected: {
                  ownerKind: "manual",
                  createdAt: 0,
                  lastActiveAt: 0,
                  head,
                  branchHead: head,
                  indexSha256,
                },
                retirementName: ".openclaw-retiring-00000000-0000-4000-8000-000000000000",
              },
            },
          },
          { onEffect: () => undefined },
        );
        const metadata = await readExactStateSnapshot(repo, snapshotRef, snapshotRef, {});
        expect(metadata).toBeDefined();
        await git(repo, "worktree", "add", "--detach", "--no-checkout", checkout, head);
        const temporaryRoot = path.join(checkout, ".restore");
        const restore = {
          checkoutPath: checkout,
          metadata: metadata!,
          assertCurrent: () => {},
          temporaryRoot,
        };
        await restoreExactStateMetadata({ ...restore, options: {} });
        expect(workerPeak).toBeDefined();
        expect(workerPeak).toBeLessThan(48 * 1024 * 1024);
        expect(hostPeak - initial).toBeLessThan(48 * 1024 * 1024);
        clearInterval(timer);
        await fs.unlink(file(checkout));
        const cancelled = new AbortController();
        const temporaryFiles = path.join(temporaryRoot, "files");
        await expect(
          restoreExactStateMetadata({
            ...restore,
            options: {
              signal: cancelled.signal,
              beforeRun: () => {
                if (fsSync.readdirSync(temporaryFiles).length) {
                  cancelled.abort(new Error("restore cancelled"));
                  cancelled.signal.throwIfAborted();
                }
              },
            },
          }),
        ).rejects.toThrow("restore cancelled");
        expect(await fs.readdir(temporaryFiles)).toEqual([]);
        await expect(fs.stat(file(checkout))).rejects.toMatchObject({ code: "ENOENT" });
        await restoreExactStateMetadata({ ...restore, options: {} });
        await restoreExactStateMetadata({
          ...restore,
          options: { beforeRun: () => expect(fsSync.readdirSync(temporaryFiles)).toEqual([]) },
        });
      } finally {
        clearInterval(timer);
        await drainGlobalSingletonLifecycleState();
      }
      await using original = await fs.open(file(repo), "r");
      await using restored = await fs.open(file(checkout), "r");
      expect(await sha256File(restored)).toEqual(await sha256File(original));
      expect((await restored.stat()).mode & 0o777).toBe(0o751);
      expect(await fs.readlink(path.join(checkout, "link"), { encoding: "buffer" })).toEqual(
        fileName,
      );
    });
  }, 30_000);

  it("does not write index bytes through links planted in the Git directory", async () => {
    await withTempDir("openclaw-exact-index-", async (root) => {
      const f = await fixture(root);
      const outside = path.join(root, "outside.txt");
      await fs.writeFile(outside, "outside bytes\n");
      const planted = ["index", sharedName].map((name) =>
        path.join(f.gitDirectory, `${name}.openclaw-${path.basename(f.temporaryRoot)}`),
      );
      for (const link of planted) {
        await fs.symlink(outside, link);
      }
      await restoreExactStateMetadata({
        checkoutPath: f.checkout,
        metadata: f.metadata,
        options: {},
        assertCurrent: () => {},
        temporaryRoot: f.temporaryRoot,
      });
      expect(await fs.readFile(outside, "utf8")).toBe("outside bytes\n");
      const restored = await fs.stat(path.join(f.gitDirectory, "index"));
      expect(await fs.readFile(path.join(f.gitDirectory, "index"))).toEqual(f.index.bytes);
      expect(restored.mode & 0o7777).toBe(0o444);
      expect(restored.mtimeMs).toBe(1_700_000_000_000);
      expect(await fs.readFile(path.join(f.gitDirectory, sharedName))).toEqual(f.shared.bytes);
      expect(
        (await fs.readdir(f.gitDirectory)).filter((name) => name.includes(".openclaw-")).toSorted(),
      ).toEqual(planted.map((link) => path.basename(link)).toSorted());
    });
  });

  it("refuses a Git directory replaced while index files are published", async () => {
    await withTempDir("openclaw-exact-index-", async (root) => {
      const f = await fixture(root);
      const outside = path.join(root, "outside");
      let replaced = false;
      await expect(
        restoreExactStateMetadata({
          checkoutPath: f.checkout,
          metadata: f.metadata,
          options: {
            beforeRun: () => {
              if (replaced) {
                return;
              }
              replaced = true;
              fsSync.cpSync(f.gitDirectory, outside, { recursive: true });
              fsSync.writeFileSync(
                path.join(outside, "commondir"),
                `${path.join(f.repo, ".git")}\n`,
              );
              fsSync.renameSync(f.gitDirectory, `${f.gitDirectory}.moved`);
              fsSync.symlinkSync(outside, f.gitDirectory);
            },
          },
          assertCurrent: () => {},
          temporaryRoot: f.temporaryRoot,
        }),
      ).rejects.toThrow();
      expect(replaced).toBe(true);
      expect(
        (await fs.readdir(outside)).filter(
          (name) =>
            name === "index" || name.startsWith("sharedindex.") || name.includes(".openclaw-"),
        ),
      ).toEqual([]);
    });
  });
});
