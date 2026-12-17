import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { localWorkspaceDigestBytes } from "./local-workspace-cas.js";
import { checkLocalWorkspaceExpiry } from "./local-workspace-expiry.js";
import {
  createLocalWorkspaceManifestTree,
  localWorkspaceManifestRootReference,
} from "./local-workspace-manifest-tree.js";
import { withWorkspaceHashMemo } from "./workspace-hash-memo.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects changed sizes before hashing retired files and still checks equal sizes", async () => {
  const root = await fs.realpath(dirs.make("workspace-expiry-"));
  const base = "a".repeat(40);
  const files = ["first.txt", "last.txt"];
  const records = createLocalWorkspaceManifestTree(
    files.map((file) => ({
      path: file,
      type: "file" as const,
      mode: 0o644,
      size: 3,
      sha256: createHash("sha256").update("old").digest("hex"),
    })),
  );
  const row = {
    revision: 0,
    projection_path: root,
    base_commit: base,
    baseline_ref: localWorkspaceManifestRootReference(records, base),
    baseline_json: null,
    pending_ref: null,
    source_paths_json: "[]",
    tree_root_digest: localWorkspaceDigestBytes(records.get("")!.treeRef),
  };
  const expire = () =>
    checkLocalWorkspaceExpiry(
      row,
      {
        kind: "expire",
        worktree: { path: root, repoRoot: root, removedAt: 1 },
        checkReceipt: false,
      },
      records,
    );
  const changed = path.join(root, "last.txt");
  await fs.writeFile(path.join(root, "first.txt"), "old");
  await fs.writeFile(changed, "longer edit");
  const metrics = { contentHashCount: 0, memoHitCount: 0 };
  const check = () => withWorkspaceHashMemo(new Map(), expire, metrics);
  await expect(check()).rejects.toThrow("unaccepted edits");
  expect(metrics.contentHashCount).toBe(0);
  await fs.writeFile(changed, "new");
  await expect(check()).rejects.toThrow("unaccepted edits");
  expect(metrics.contentHashCount).toBe(2);
  expect(await fs.readFile(changed, "utf8")).toBe("new");
  await fs.writeFile(changed, "old");
  await expect(expire()).resolves.toEqual({ kind: "expire" });
});
