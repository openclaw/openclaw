import { createHash } from "node:crypto";
import fsSync, { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { inflateRawSync, zstdDecompressSync } from "node:zlib";
import { afterEach, assert, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import * as gitOwner from "../../agents/worktrees/git.js";
import { extractSqliteTableSchema } from "../../infra/sqlite-schema-sql.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../state/openclaw-state-schema.js";
import {
  decodeLocalWorkspaceTree,
  localWorkspaceDigestBytes,
  prepareLocalWorkspaceTreePacks,
  type LocalWorkspacePreparation,
} from "./local-workspace-cas.js";
import {
  beginLocalWorkspaceSweepInDatabase,
  deleteLocalWorkspaceSweepBatchInDatabase,
  prepareLocalWorkspaceContentInDatabase,
  readLocalWorkspaceSweepCandidates,
  readLocalWorkspaceTree,
} from "./local-workspace-cas.kernel.js";
import * as inventory from "./local-workspace-inventory.js";
import {
  executeLocalWorkspaceManifestRead,
  readLocalWorkspaceManifestRows,
  type LocalWorkspaceScanReuse,
} from "./local-workspace-manifest-scan.js";
import {
  createLocalWorkspaceManifestTree,
  localWorkspaceManifestRootReference,
} from "./local-workspace-manifest-tree.js";
import { mutateLocalWorkspaceProjection } from "./local-workspace-store.kernel.js";
import { localWorkspaceProjectionFixture } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceMutation } from "./local-workspace-store.types.js";
import * as workspaceHashes from "./workspace-hash-memo.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";
import { workspacePathAncestors } from "./workspace-path-ancestors.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const oldDigest = hash("old");
const oldFile = (entryPath: string) => ({
  path: entryPath,
  type: "file" as const,
  mode: 0o644,
  size: 3,
  sha256: oldDigest,
});

it("reads only the scanned side's fingerprints during checkpoint prehash", () => {
  using db = new DatabaseSync(":memory:");
  const canonicalRoot = dirs.make("workspace-prehash-");
  const row = {
    ...localWorkspaceProjectionFixture("prehash", canonicalRoot),
    canonical_fingerprints: Buffer.from([1]),
    projection_fingerprints: Buffer.from([2]),
  };
  mutateLocalWorkspaceProjection(db, row.worktree_id, { kind: "create", row });
  const read = (target: "canonical" | "projection", prehash?: true) =>
    readLocalWorkspaceManifestRows(db, {
      id: row.worktree_id,
      revision: 0,
      action: { kind: "scan", target, canonicalRoot, prehash },
    }).row;
  const toCanonical = read("canonical", true);
  expect(toCanonical.canonical_fingerprints).toBeNull();
  expect(toCanonical.projection_fingerprints?.[0]).toBe(2);
  const toProjection = read("projection", true);
  expect(toProjection.canonical_fingerprints?.[0]).toBe(1);
  expect(toProjection.projection_fingerprints).toBeNull();
  const ordinary = read("canonical");
  expect(ordinary.canonical_fingerprints?.[0]).toBe(1);
  expect(ordinary.projection_fingerprints?.[0]).toBe(2);
});

it("scans selected paths to the same result in any order", async () => {
  using db = new DatabaseSync(":memory:");
  const root = dirs.make("workspace-scan-order-");
  const directories = ["a", "a/b", "a/b/c", "d", "e"];
  const files = [...directories, ""].flatMap((directory) =>
    ["x", "y", "z"].map((name) => (directory ? `${directory}/${name}.txt` : `${name}.txt`)),
  );
  const nodes = [
    ...directories.map((entryPath) => ({ path: entryPath, type: "directory" as const })),
    ...files.map(oldFile),
  ];
  for (const directory of directories) {
    await fs.mkdir(path.join(root, directory), { recursive: true });
  }
  await Promise.all(files.map((file) => fs.writeFile(path.join(root, file), "old")));
  await requireGit(root, ["init", "--quiet"]);
  await requireGit(root, ["add", "."]);
  const baseline = createLocalWorkspaceManifestTree(nodes);
  const row = {
    ...localWorkspaceProjectionFixture("scan-order", root),
    tree_root_digest: localWorkspaceDigestBytes(baseline.get("")!.treeRef),
    baseline_ref: localWorkspaceManifestRootReference(baseline, "a".repeat(40)),
  };
  mutateLocalWorkspaceProjection(db, row.worktree_id, { kind: "create", row });
  for (const batch of prepareLocalWorkspaceTreePacks(baseline)) {
    prepareLocalWorkspaceContentInDatabase(
      db,
      deserialize(inflateRawSync(batch)) as LocalWorkspacePreparation,
    );
  }
  for (const file of ["a/b/c/x.txt", "a/y.txt", "d/z.txt", "x.txt"]) {
    await fs.writeFile(path.join(root, file), "new");
  }
  await fs.rm(path.join(root, "e/y.txt"));
  const select = inventory.selectLocalWorkspaceCanonicalPaths;
  const ignoreDiscovery = vi.spyOn(inventory, "readLocalWorkspaceGitExclusions");
  let order: (paths: string[]) => string[] = (paths) => paths.toSorted();
  vi.spyOn(inventory, "selectLocalWorkspaceCanonicalPaths").mockImplementation(
    async (...args) => new Set(order([...(await select(...args))])),
  );
  const scan = async () => {
    const input = {
      id: row.worktree_id,
      revision: 0,
      action: { kind: "scan" as const, target: "projection" as const, canonicalRoot: root },
    };
    const result = await executeLocalWorkspaceManifestRead(
      readLocalWorkspaceManifestRows(db, input),
      input.action,
    );
    assert(result.kind === "scan");
    const { treeRoot, resultingRoot, preparations, baseManifestRaw, currentManifestRaw } = result;
    return { treeRoot, resultingRoot, preparations, baseManifestRaw, currentManifestRaw };
  };
  const expected = await scan();
  expect(expected.resultingRoot).not.toBe(row.baseline_ref);
  let seed = 7;
  order = (paths) =>
    paths
      .map((entryPath) => ({ entryPath, key: (seed = (seed * 48_271) % 2_147_483_647) }))
      .toSorted((left, right) => left.key - right.key)
      .map(({ entryPath }) => entryPath);
  for (let round = 0; round < 8; round++) {
    expect(await scan()).toEqual(expected);
  }
  expect(ignoreDiscovery).not.toHaveBeenCalled();

  await fs.mkdir(path.join(root, "dist"));
  await fs.writeFile(path.join(root, "dist", "checked-in.txt"), "tracked");
  await requireGit(root, ["add", "-f", "dist/checked-in.txt"]);
  expect((await scan()).currentManifestRaw).toContain("dist/checked-in.txt");
  expect(ignoreDiscovery).toHaveBeenCalledTimes(1);
});

it("queries Git ignores only when a guest scan reaches a build output", async () => {
  using db = new DatabaseSync(":memory:");
  const canonicalRoot = dirs.make("workspace-guest-canonical-");
  const row = localWorkspaceProjectionFixture("guest", dirs.make("workspace-guest-scan-"));
  await fs.mkdir(row.projection_path, { recursive: true });
  await requireGit(canonicalRoot, ["init", "--quiet"]);
  await fs.writeFile(
    path.join(row.projection_path, ".gitignore"),
    "/dist/\n/.cache/openclaw-bun/\n",
  );
  await fs.writeFile(path.join(row.projection_path, "edit.txt"), "include\n");
  mutateLocalWorkspaceProjection(db, row.worktree_id, { kind: "create", row });
  const ignoreDiscovery = vi.spyOn(inventory, "readLocalWorkspaceGitExclusions");
  const scan = async () => {
    const action = { kind: "scan", target: "canonical", canonicalRoot } as const;
    const result = await executeLocalWorkspaceManifestRead(
      readLocalWorkspaceManifestRows(db, { id: row.worktree_id, revision: 0, action }),
      action,
    );
    assert(result.kind === "scan");
    return result.currentManifestRaw;
  };
  expect(await scan()).toContain("edit.txt");
  expect(ignoreDiscovery).not.toHaveBeenCalled();

  await fs.mkdir(path.join(row.projection_path, "dist"));
  await fs.mkdir(path.join(row.projection_path, ".cache/openclaw-bun"), { recursive: true });
  await fs.writeFile(path.join(row.projection_path, "dist/new.txt"), "generated\n");
  await fs.writeFile(path.join(row.projection_path, ".cache/openclaw-bun/new.txt"), "generated\n");
  await fs.writeFile(path.join(row.projection_path, "dist/retained.txt"), "tracked\n");
  await fs.mkdir(path.join(canonicalRoot, "dist"));
  await fs.writeFile(path.join(canonicalRoot, "dist/retained.txt"), "tracked\n");
  await requireGit(canonicalRoot, ["add", "--", "dist/retained.txt"]);

  const manifest = await scan();
  expect(manifest).toContain("dist/retained.txt");
  expect(manifest).not.toContain("new.txt");
  expect(ignoreDiscovery).toHaveBeenCalledTimes(1);
});

it.each(["edit", "delete one-child root", "delete two-sided root"])(
  "keeps a complete incremental pack graph through acceptance and GC after %s",
  async (operation) => {
    using db = new DatabaseSync(":memory:");
    const root = dirs.make("workspace-incremental-scan-");
    const files = Array.from(
      { length: operation === "delete one-child root" ? 2 : 64 },
      (_, index) => oldFile(`edited/deep/file-${String(index).padStart(4, "0")}.txt`),
    );
    const siblings = Array.from({ length: 64 }, (_, index) => `sibling-${index}`);
    const directories = ["edited", "edited/deep", "untouched", ...siblings];
    const nodes = [
      ...directories.map((entryPath) => ({ path: entryPath, type: "directory" as const })),
      ...files,
      ...siblings.map((directory) => oldFile(`${directory}/kept.txt`)),
      oldFile("untouched/a.txt"),
      oldFile("untouched/b.txt"),
    ];
    await Promise.all(
      directories.map((entryPath) => fs.mkdir(path.join(root, entryPath), { recursive: true })),
    );
    await Promise.all(
      nodes
        .filter((node) => node.type === "file")
        .map((node) => fs.writeFile(path.join(root, node.path), "old")),
    );
    await requireGit(root, ["init", "--quiet"]);
    await requireGit(root, ["add", "."]);
    const baseline = createLocalWorkspaceManifestTree(nodes);
    const treeRoot = localWorkspaceDigestBytes(baseline.get("")!.treeRef);
    const row = {
      ...localWorkspaceProjectionFixture("incremental", root),
      tree_root_digest: treeRoot,
      baseline_ref: localWorkspaceManifestRootReference(baseline, "a".repeat(40)),
    };
    mutateLocalWorkspaceProjection(db, row.worktree_id, { kind: "create", row });
    const prepare = (batches: readonly Uint8Array[]) => {
      for (const batch of batches) {
        const preparation = deserialize(inflateRawSync(batch)) as LocalWorkspacePreparation;
        prepareLocalWorkspaceContentInDatabase(db, preparation);
      }
    };
    prepare(prepareLocalWorkspaceTreePacks(baseline));
    const directoryRoot = baseline.get(baseline.get("edited/deep")!.children!)!;
    const changedPath = operation === "edit" ? files[32]!.path : directoryRoot.node.path;
    if (operation === "edit") {
      await fs.writeFile(path.join(root, changedPath), "new");
    } else {
      expect(
        [directoryRoot.left, directoryRoot.right].filter((child) => child !== null),
      ).toHaveLength(operation === "delete one-child root" ? 1 : 2);
      await fs.unlink(path.join(root, changedPath));
    }
    const expected = createLocalWorkspaceManifestTree(
      nodes.flatMap((node) =>
        node.path !== changedPath
          ? [node]
          : operation === "edit"
            ? [{ ...files[32]!, sha256: hash("new") }]
            : [],
      ),
    );
    const promoted = expected.get(expected.get("edited/deep")!.children!)!;
    expect(
      db
        .prepare("SELECT 1 FROM local_workspace_tree_packs WHERE tree_digest = ?")
        .get(localWorkspaceDigestBytes(promoted.treeRef)),
    ).toBeUndefined();
    const input = {
      id: row.worktree_id,
      revision: 0,
      action: { kind: "scan" as const, target: "projection" as const, canonicalRoot: root },
    };
    const result = await executeLocalWorkspaceManifestRead(
      readLocalWorkspaceManifestRows(db, input),
      input.action,
    );
    if (result.kind !== "scan") {
      throw new Error("Missing incremental scan");
    }
    const counter = trackSqliteStatementExecutions(db, ["preparationReads"], (sql) =>
      /^select\b.*"sweep_epoch".*"local_workspace_tree_packs"/i.test(sql)
        ? "preparationReads"
        : null,
    );
    try {
      prepare(result.preparations!);
      expect(counter.counts.preparationReads).toBe(1);
    } finally {
      counter.restore();
    }
    for (const batch of prepareLocalWorkspaceTreePacks(expected)) {
      const full = deserialize(inflateRawSync(batch)) as LocalWorkspacePreparation;
      for (const pack of full.packs!) {
        expect(
          db
            .prepare(
              "SELECT records_json, children_json FROM local_workspace_tree_packs WHERE tree_digest = ?",
            )
            .get(localWorkspaceDigestBytes(pack.treeRef)),
        ).toEqual({
          records_json: JSON.stringify(pack.records),
          children_json: JSON.stringify(pack.children),
        });
      }
    }
    const nextRoot = localWorkspaceDigestBytes(result.treeRoot!);
    const { preparations: _preparations, observation: _observation, ...checkpoint } = result;
    let revision = 0;
    if (operation === "edit") {
      mutateLocalWorkspaceProjection(db, row.worktree_id, {
        kind: "update",
        revision: 0,
        patch: { checkpoint_json: JSON.stringify(checkpoint) },
      });
      db.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "config_machine_state"));
      beginLocalWorkspaceSweepInDatabase(db);
      const pendingEpoch = beginLocalWorkspaceSweepInDatabase(db);
      assert(pendingEpoch !== null);
      expect(readLocalWorkspaceSweepCandidates(db, pendingEpoch).packs).toEqual([]);
      expect(decodeLocalWorkspaceTree(readLocalWorkspaceTree(db, treeRoot))).toEqual(baseline);
      expect(decodeLocalWorkspaceTree(readLocalWorkspaceTree(db, nextRoot))).toEqual(expected);
      revision = 1;
    }
    mutateLocalWorkspaceProjection(db, row.worktree_id, {
      kind: "update",
      revision,
      patch: { checkpoint_json: null },
      manifest: checkpoint,
    });
    const accepted = readLocalWorkspaceManifestRows(db, { ...input, revision: revision + 1 });
    assert(accepted.records, "A fresh reader must receive the accepted baseline records");
    expect(decodeLocalWorkspaceTree(accepted.records)).toEqual(expected);
    expect(result.preparations).toHaveLength(1);
    expect(result.preparations![0]!.byteLength).toBeLessThan(6000);
    const packs = result.preparations!.flatMap(
      (batch) => (deserialize(inflateRawSync(batch)) as LocalWorkspacePreparation).packs!,
    );
    expect(packs).toHaveLength(4);
    expect(result.resultingRoot).toBe(
      localWorkspaceManifestRootReference(expected, row.base_commit),
    );
    if (operation !== "edit") {
      db.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "config_machine_state"));
      beginLocalWorkspaceSweepInDatabase(db);
      beginLocalWorkspaceSweepInDatabase(db);
    }
    const acceptedEpoch = beginLocalWorkspaceSweepInDatabase(db);
    assert(acceptedEpoch !== null);
    const garbage = readLocalWorkspaceSweepCandidates(db, acceptedEpoch);
    expect(garbage.packs.length).toBeGreaterThan(0);
    deleteLocalWorkspaceSweepBatchInDatabase(db, acceptedEpoch, garbage);
    expect(decodeLocalWorkspaceTree(readLocalWorkspaceTree(db, nextRoot))).toEqual(expected);
  },
);

async function repairFixture(
  historicalPaths: readonly string[] = [],
  disposablePaths: readonly string[] = [],
) {
  const root = dirs.make("workspace-baseline-repair-");
  const projection = path.join(root, "projection");
  const canonical = path.join(root, "canonical");
  const files = ["nested/file.txt", ...historicalPaths];
  const baselineFile = { type: "file" as const, mode: 0o644, size: 8, sha256: hash("baseline") };
  const directories = new Set(files.flatMap((file) => [...workspacePathAncestors(file)]));
  const diskFiles = new Set([...files, ...disposablePaths]);
  for (const directory of [projection, canonical]) {
    for (const file of diskFiles) {
      await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
      await fs.writeFile(path.join(directory, file), "baseline");
    }
    if (historicalPaths.length) {
      await fs.mkdir(path.join(directory, "node_modules"));
      await fs.writeFile(path.join(directory, "node_modules/installed.js"), "local dependency");
    }
  }
  await requireGit(canonical, ["init", "--quiet"]);
  await requireGit(canonical, ["add", "nested/file.txt"]);
  const records = createLocalWorkspaceManifestTree([
    ...[...directories].map((entryPath) => ({ path: entryPath, type: "directory" as const })),
    ...files.map((entryPath) => Object.assign({ path: entryPath }, baselineFile)),
  ]);
  const treeRoot = localWorkspaceDigestBytes(records.get("")!.treeRef);
  const snapshot = {
    row: {
      revision: 7,
      projection_path: projection,
      base_commit: "a".repeat(40),
      source_paths_json: '["nested/file.txt"]',
      baseline_json: null,
      baseline_ref: localWorkspaceManifestRootReference(records, "a".repeat(40)),
      tree_root_digest: treeRoot,
      source_paths_digest: null,
      canonical_fingerprints: null,
      projection_fingerprints: null,
      pending_ref: "refs/openclaw/results/preserved",
      checkpoint_json: null as string | null,
    },
    records: [] as string[],
  };
  return { projection, canonical, snapshot, treeRoot, records };
}

it("shares one cached Git inventory across paired unchanged workspace probes", async () => {
  const { canonical, snapshot, records } = await repairFixture();
  const reuse: LocalWorkspaceScanReuse = { hashes: new Map() };
  const listed = vi.spyOn(gitOwner, "requireGitBuffer");
  for (const target of ["canonical", "projection"] as const) {
    const result = await executeLocalWorkspaceManifestRead(
      snapshot,
      { kind: "probe", target, canonicalRoot: canonical },
      records,
      reuse,
    );
    expect(result).toMatchObject({ kind: "scan", resultingRoot: snapshot.row.baseline_ref });
  }
  expect(
    listed.mock.calls.filter(([, args]) => args[0] === "ls-files" && args.includes("--cached")),
  ).toHaveLength(1);
});

it.each(["canonical", "projection"] as const)(
  "carries validated probe hashes into the %s reconciliation scan",
  async (target) => {
    const { projection, canonical, snapshot, records } = await repairFixture();
    const filename = path.join(target === "canonical" ? projection : canonical, "nested/file.txt");
    await fs.writeFile(filename, "changed!");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const reuse: LocalWorkspaceScanReuse = { hashes: new Map() };
    const listed = vi.spyOn(gitOwner, "requireGitBuffer");
    const opened = vi.spyOn(fs, "open");
    const action = { kind: "probe", target, canonicalRoot: canonical } as const;
    expect(await executeLocalWorkspaceManifestRead(snapshot, action, records, reuse)).toMatchObject(
      {
        kind: "rescan",
      },
    );
    expect(opened.mock.calls.filter(([file]) => file === filename)).toHaveLength(1);
    opened.mockClear();
    const result = await executeLocalWorkspaceManifestRead(
      snapshot,
      { ...action, kind: "scan" },
      records,
      reuse,
    );
    assert(result.kind === "scan");
    expect(result.currentManifestRaw).toContain(hash("changed!"));
    expect(result.currentManifestRaw).not.toContain(hash("baseline"));
    expect(opened.mock.calls.filter(([file]) => file === filename)).toHaveLength(0);
    expect(
      listed.mock.calls.filter(([, args]) => args[0] === "ls-files" && args.includes("--cached")),
    ).toHaveLength(1);
  },
);

it.each(["same-size edit", "deletion", "symlink", "new file"] as const)(
  "does not replay probe observations after a concurrent %s",
  async (change) => {
    const { projection, canonical, snapshot, records } = await repairFixture();
    const source = change === "new file" ? projection : canonical;
    const filename = path.join(source, "nested/file.txt");
    await fs.writeFile(filename, "observed");
    const before = await fs.stat(filename);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const reuse: LocalWorkspaceScanReuse = { hashes: new Map() };
    const action = {
      kind: "probe",
      target: change === "new file" ? "canonical" : "projection",
      canonicalRoot: canonical,
    } as const;
    expect(await executeLocalWorkspaceManifestRead(snapshot, action, records, reuse)).toMatchObject(
      {
        kind: "rescan",
      },
    );
    if (change === "same-size edit") {
      await fs.writeFile(filename, "new edit");
      await fs.utimes(filename, before.atime, before.mtime);
    } else if (change === "new file") {
      await fs.writeFile(path.join(source, "nested/after-probe.txt"), "created after probe");
    } else {
      await fs.unlink(filename);
      if (change === "symlink") {
        await fs.symlink("../kept.txt", filename);
      }
    }
    const result = await executeLocalWorkspaceManifestRead(
      snapshot,
      { ...action, kind: "scan" },
      records,
      reuse,
    );
    assert(result.kind === "scan");
    const { entries } = parseWorkerWorkspaceManifest(
      result.currentManifestRaw,
      result.currentManifestRef,
    );
    if (change === "same-size edit") {
      expect(entries).toContainEqual(
        expect.objectContaining({
          path: "nested/file.txt",
          type: "file",
          sha256: hash("new edit"),
        }),
      );
    } else if (change === "deletion") {
      expect(entries).not.toContainEqual(expect.objectContaining({ path: "nested/file.txt" }));
    } else if (change === "new file") {
      expect(entries).toContainEqual(
        expect.objectContaining({
          path: "nested/after-probe.txt",
          type: "file",
          sha256: hash("created after probe"),
        }),
      );
      expect(entries).toContainEqual(
        expect.objectContaining({ path: "nested/file.txt", sha256: hash("observed") }),
      );
    } else {
      expect(entries).toContainEqual(
        expect.objectContaining({
          path: "nested/file.txt",
          type: "symlink",
          target: "../kept.txt",
        }),
      );
    }
    if (change !== "new file") {
      expect(result.currentManifestRaw).not.toContain(hash("observed"));
    }
  },
);

it("refreshes shared admission after an index change without importing ignored neighbors", async () => {
  const { canonical, snapshot, records } = await repairFixture();
  await fs.writeFile(path.join(canonical, ".gitignore"), "/dist/\n");
  await fs.mkdir(path.join(canonical, "dist"));
  await fs.writeFile(path.join(canonical, "dist/admitted.txt"), "admitted");
  await fs.writeFile(path.join(canonical, "dist/ignored.txt"), "private ignored neighbor");
  const reuse: LocalWorkspaceScanReuse = { hashes: new Map() };
  const listed = vi.spyOn(gitOwner, "requireGitBuffer");
  expect(
    await executeLocalWorkspaceManifestRead(
      snapshot,
      { kind: "probe", target: "canonical", canonicalRoot: canonical },
      records,
      reuse,
    ),
  ).toMatchObject({ kind: "scan", resultingRoot: snapshot.row.baseline_ref });
  await requireGit(canonical, ["add", "--force", "--", "dist/admitted.txt"]);
  const result = await executeLocalWorkspaceManifestRead(
    snapshot,
    { kind: "scan", target: "projection", canonicalRoot: canonical },
    records,
    reuse,
  );
  assert(result.kind === "scan");
  expect(result.currentManifestRaw).toContain("dist/admitted.txt");
  expect(result.currentManifestRaw).toContain(hash("admitted"));
  expect(result.currentManifestRaw).not.toContain("dist/ignored.txt");
  expect(
    listed.mock.calls.filter(([, args]) => args[0] === "ls-files" && args.includes("--cached")),
  ).toHaveLength(2);
});

it.skipIf(process.platform === "win32")(
  "reports the inventory limit when a reused file fills it before a nested edit",
  async () => {
    const { projection, canonical, snapshot } = await repairFixture(["baseline.bin"]);
    const filename = path.join(projection, "baseline.bin");
    const entry = {
      path: "baseline.bin",
      type: "file" as const,
      mode: 0o644,
      size: 4 * 1024 ** 3,
      // "baseline" padded with zeros to the inventory limit.
      sha256: "91b7ab9b21ac22118fcdf48544e2234ce6eb1eef882bb10d5c7bef3b26bd06f5",
    };
    await fs.truncate(filename, entry.size);
    const identity = workspaceHashes.workspaceStatIdentity(
      "gateway",
      await fs.stat(filename, { bigint: true }),
    );
    await fs.symlink("../baseline.bin", path.join(projection, "nested/alias"));
    await fs.mkdir(path.join(projection, "nested/child"));
    const edit = path.join(projection, "nested/child/edit.bin");
    await fs.writeFile(edit, "");
    await fs.truncate(edit, 65 * 1024 ** 2);
    const records = createLocalWorkspaceManifestTree([entry]);
    snapshot.row.tree_root_digest = localWorkspaceDigestBytes(records.get("")!.treeRef);
    snapshot.row.baseline_ref = localWorkspaceManifestRootReference(
      records,
      snapshot.row.base_commit,
    );
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await expect(
      executeLocalWorkspaceManifestRead(
        { ...snapshot, records: [JSON.stringify([...records.values()])] },
        {
          kind: "scan",
          target: "canonical",
          canonicalRoot: canonical,
          preparedEntries: [{ entry, identity }],
        },
      ),
    ).rejects.toMatchObject({ code: "WORKSPACE_INVENTORY_BYTE_LIMIT" });
  },
);

it.skipIf(process.platform === "win32").each(["canonical", "projection"] as const)(
  "labels known mode changes separately from files the inventory could not hash toward %s",
  async (target) => {
    const { projection, canonical, snapshot } = await repairFixture();
    const file = "nested/file.txt";
    const source = target === "canonical" ? projection : canonical;
    const filename = path.join(source, file);
    const size = 4 * 1024 ** 3;
    await fs.truncate(filename, size);
    await fs.symlink(file, path.join(source, "alias"));
    snapshot.row.source_paths_json = JSON.stringify([file, "alias"]);
    const records = createLocalWorkspaceManifestTree([
      { path: "nested", type: "directory" },
      {
        path: file,
        type: "file",
        mode: 0o644,
        size,
        // "baseline" padded with zeros to the inventory limit.
        sha256: "91b7ab9b21ac22118fcdf48544e2234ce6eb1eef882bb10d5c7bef3b26bd06f5",
      },
    ]);
    snapshot.row.tree_root_digest = localWorkspaceDigestBytes(records.get("")!.treeRef);
    snapshot.row.baseline_ref = localWorkspaceManifestRootReference(
      records,
      snapshot.row.base_commit,
    );
    const scan = () =>
      executeLocalWorkspaceManifestRead(
        { ...snapshot, records: [JSON.stringify([...records.values()])] },
        { kind: "scan", target, canonicalRoot: canonical },
      );

    await fs.chmod(filename, 0o600);
    const unchanged = scan();
    await expect(unchanged).rejects.toThrow("manifest exceeds its eligible byte limit");
    await expect(unchanged).rejects.toMatchObject({ code: "WORKSPACE_INVENTORY_BYTE_LIMIT" });
    const handle = await fs.open(filename, "r+");
    try {
      await handle.write(Buffer.from("B"), 0, 1, 0);
    } finally {
      await handle.close();
    }
    await expect(scan()).rejects.toMatchObject({ code: "WORKSPACE_INVENTORY_BYTE_LIMIT" });
    await fs.writeFile(filename, "baseline");
    await fs.truncate(filename, size);
    await fs.chmod(filename, 0o700);
    await expect(scan()).rejects.toMatchObject({ code: "OVERSIZED_WORKSPACE_FILE" });
  },
);

it("does not age a racy prehash identity into permission to reuse stale bytes", async () => {
  const { projection, canonical, snapshot, records } = await repairFixture();
  const filename = path.join(projection, "nested/file.txt");
  let now = Date.now();
  const timestamp = BigInt(now) * 1_000_000n;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const coarse = <T extends object>(stats: T) => {
    Reflect.set(stats, "ctimeNs", timestamp);
    Reflect.set(stats, "mtimeNs", timestamp);
    return stats;
  };
  const lstatSync = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stats = lstatSync(...args);
    if (args[0] === filename && stats) {
      coarse(stats);
    }
    return stats;
  });
  const fstatSync = fsSync.fstatSync.bind(fsSync);
  vi.spyOn(fsSync, "fstatSync").mockImplementation((...args) => coarse(fstatSync(...args)));
  syncBuiltinESMExports();
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const stats = await lstat(...args);
    if (args[0] === filename) {
      coarse(stats);
    }
    return stats;
  });
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === filename) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation(async (...options) =>
        coarse(await stat(...options)),
      );
    }
    return handle;
  });
  const rows = [JSON.stringify([...records.values()])];
  const action = { kind: "scan" as const, target: "canonical" as const, canonicalRoot: canonical };
  await fs.writeFile(filename, "first!!!");
  const prepared = await executeLocalWorkspaceManifestRead(
    { ...snapshot, records: rows },
    { ...action, prehash: true },
  );
  assert(prepared.kind === "scan" && prepared.preparedEntries);
  await fs.writeFile(filename, "second!!");
  now += 3_000;
  const captured = await executeLocalWorkspaceManifestRead(
    { ...snapshot, records: rows },
    { ...action, preparedEntries: prepared.preparedEntries },
  );
  assert(captured.kind === "scan");
  expect(captured.currentManifestRaw).toContain(hash("second!!"));
  expect(captured.currentManifestRaw).not.toContain(hash("first!!!"));
});

it.each(["probe", "scan"] as const)(
  "avoids redundant path validation for accepted baseline fingerprints (%s)",
  async (kind) => {
    const { projection, canonical, snapshot, records } = await repairFixture();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const rows = [JSON.stringify([...records.values()])];
    const action = {
      kind: "scan" as const,
      target: "canonical" as const,
      canonicalRoot: canonical,
    };
    const first = await executeLocalWorkspaceManifestRead({ ...snapshot, records: rows }, action);
    assert(first.kind === "scan" && first.fingerprints, "Expected a real fingerprint observation");
    const resolved = vi.spyOn(realpathSync, "native");
    const opened = vi.spyOn(fs, "open");
    const serializedIdentity = vi.spyOn(workspaceHashes, "workspaceStatIdentity");
    const second = await executeLocalWorkspaceManifestRead(
      {
        ...snapshot,
        row: {
          ...snapshot.row,
          projection_fingerprints: Buffer.from(first.fingerprints.blob, "base64"),
        },
        records: rows,
      },
      { ...action, kind },
    );
    expect(second).toMatchObject({ kind: "scan", resultingRoot: snapshot.row.baseline_ref });
    const target = path.join(projection, "nested/file.txt");
    expect(resolved.mock.calls.filter(([file]) => file === target)).toHaveLength(0);
    expect(opened.mock.calls.filter(([file]) => file === target)).toHaveLength(0);
    expect(serializedIdentity).not.toHaveBeenCalled();
  },
);

const agpPaths = ["intermediates", "outputs/apk", "outputs/bundle"].map((p) => `m/build/${p}/x`);
const dotnetPaths = ["bin/Debug", "bin/Release", "obj/Debug", "obj/Release"].map((p) => `m/${p}/x`);
const pnpmPaths = [".openclaw/.pnpm-store/cache"];
it.each([
  ...["projection", "canonical", "checkpoint"].map((matching) => [matching, []] as const),
  ...["projection", "checkpoint"].map((matching) => [matching, pnpmPaths] as const),
  ...["projection", "canonical", "checkpoint"].map((matching) => [matching, agpPaths] as const),
  ...["projection", "canonical", "checkpoint"].map((matching) => [matching, dotnetPaths] as const),
  ["projection", dotnetPaths, [...pnpmPaths, ...agpPaths]],
  ["projection", agpPaths, pnpmPaths],
  ["projection", pnpmPaths, agpPaths],
  ["projection", [...pnpmPaths, ...agpPaths]],
] as const)(
  "repairs the verified %s baseline (historical: %s, disposable: %s)",
  async (matching, historicalPaths, disposablePaths = []) => {
    const { projection, canonical, snapshot, treeRoot, records } = await repairFixture(
      historicalPaths,
      disposablePaths,
    );
    if (matching === "checkpoint") {
      await fs.writeFile(path.join(canonical, "nested/file.txt"), "pending edit");
      const scan = await executeLocalWorkspaceManifestRead(
        { ...snapshot, records: [JSON.stringify([...records.values()])] },
        {
          kind: "scan",
          target: "projection",
          canonicalRoot: canonical,
        },
      );
      snapshot.row.checkpoint_json = JSON.stringify(scan);
    }
    if (matching === "canonical" && !historicalPaths.length) {
      await fs.writeFile(path.join(projection, "unaccepted.txt"), "guest addition");
      await fs.writeFile(path.join(canonical, "unaccepted.txt"), "host-only bytes");
    }
    const divergent = matching === "projection" ? canonical : projection;
    await fs.writeFile(path.join(divergent, "nested/file.txt"), "preserved live edit");
    const result = await executeLocalWorkspaceManifestRead(snapshot, {
      kind: "repair",
      canonicalRoot: canonical,
    });
    assert(result.kind === "replace", "Missing prepared repair");
    const mutation = deserialize(
      zstdDecompressSync(result.update.mutation),
    ) as LocalWorkspaceMutation;
    expect(mutation).toEqual({
      kind: "update",
      revision: 7,
      patch: {
        tree_root_digest: treeRoot,
        canonical_fingerprints: null,
        projection_fingerprints: null,
      },
    });
    const nodes = result.update.preparations!.flatMap((batch) => {
      const preparation = deserialize(inflateRawSync(batch)) as LocalWorkspacePreparation;
      return preparation.packs!.flatMap((pack) => pack.records);
    });
    expect(nodes.find(({ node }) => node.path === "nested/file.txt")!.node).toMatchObject({
      sha256: hash("baseline"),
      size: 8,
    });
    expect(nodes.find(({ node }) => node.path === "")!.treeRef).toBe(
      `sha256:${Buffer.from(treeRoot).toString("hex")}`,
    );
    expect(await fs.readFile(path.join(divergent, "nested/file.txt"), "utf8")).toBe(
      "preserved live edit",
    );
  },
);

it.each(["different", "identical"] as const)(
  "preserves %s later edits when neither filesystem matches the exact missing baseline",
  async (edits) => {
    const { projection, canonical, snapshot } = await repairFixture(pnpmPaths);
    await fs.writeFile(path.join(projection, "nested/file.txt"), "guest edit");
    const hostEdit = edits === "identical" ? "guest edit" : "host edit";
    await fs.writeFile(path.join(canonical, "nested/file.txt"), hostEdit);
    await expect(
      executeLocalWorkspaceManifestRead(snapshot, {
        kind: "repair",
        canonicalRoot: canonical,
      }),
    ).rejects.toThrow("neither workspace matches the saved baseline");
    expect(await fs.readFile(path.join(projection, "nested/file.txt"), "utf8")).toBe("guest edit");
    expect(await fs.readFile(path.join(canonical, "nested/file.txt"), "utf8")).toBe(hostEdit);
  },
);
