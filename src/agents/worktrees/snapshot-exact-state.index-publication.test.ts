import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
import { restoreExactStateMetadata, type ExactStateSnapshot } from "./snapshot-exact-state.js";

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
  it("does not write index bytes through links planted in the Git directory", async () => {
    await withTempDir("openclaw-exact-index-", async (root) => {
      const f = await fixture(root);
      const outside = path.join(root, "outside.txt");
      await fs.writeFile(outside, "outside bytes\n");
      // The receipt that names the staging root is published as a Git ref.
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
              // Keep Git itself working through the link so only the publication guard can refuse.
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
