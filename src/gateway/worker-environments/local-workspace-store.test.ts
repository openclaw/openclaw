import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../../test/helpers/file-snapshots.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { acquireSandboxGatewayOwner } from "../../agents/sandbox/registry.test-support.js";
import { captureSandboxStateOwner } from "../../agents/sandbox/state-owner.js";
import {
  WORKTREE_CREATE_LEASE_SCOPE,
  WORKTREE_MUTATION_LEASE_SCOPE,
} from "../../agents/worktrees/capacity-contract.js";
import { requireGit } from "../../agents/worktrees/git.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  type SqliteWorkerReply,
  SQLITE_WORKER_MAX_MESSAGE_BYTES,
} from "../../infra/sqlite-worker-contract.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { holdForeignWriter } from "../../infra/sqlite-worker-shared-state-admission.test-support.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import * as stateDatabase from "../../state/openclaw-state-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withOpenClawStateLeaseAsync } from "../../state/openclaw-state-lease.js";
import type { OpenClawStateLeaseIdentity } from "../../state/openclaw-state-lease.types.js";
import * as stateRead from "../../state/openclaw-state-read-operation.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  decodeLocalWorkspaceTree,
  prepareLocalWorkspaceSourcePathSet,
} from "./local-workspace-cas.js";
import {
  readLocalWorkspaceSweepCandidates,
  readLocalWorkspaceTree,
} from "./local-workspace-cas.kernel.js";
import { sweepLocalWorkspaceManifests } from "./local-workspace-gc.js";
import {
  createLocalWorkspaceManifestTree,
  localWorkspaceManifestRootReference,
  updateLocalWorkspaceManifestTree,
} from "./local-workspace-manifest-tree.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import {
  mutateLocalWorkspaceProjection as mutateProjection,
  readLocalWorkspaceProjectionInDatabase as readProjectionInDatabase,
} from "./local-workspace-store.kernel.js";
import {
  localWorkspaceProjectionFixture,
  readLocalWorkspaceProjection,
} from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceManifestCheckpoint } from "./local-workspace-store.types.js";
import { localWorkspaceOperations } from "./local-workspace-store.worker.js";
import { serializeWorkerWorkspaceManifest } from "./workspace-manifest.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
let root: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  root = dirs.make("openclaw-local-workspace-worker-");
  env = { ...process.env, OPENCLAW_STATE_DIR: root };
});
afterEach(() => vi.restoreAllMocks());

async function createConvertedWorkspace(worktreeId: string, fixtureEnv: NodeJS.ProcessEnv) {
  const rawManifest = serializeWorkerWorkspaceManifest({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: [{ path: "keep.txt", type: "file", mode: 0o644, size: 1, sha256: "b".repeat(64) }],
  });
  return withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, async (store) => {
    const row = await store.create(localWorkspaceProjectionFixture(worktreeId, root));
    return store.update(row, {}, undefined, {
      rawManifest,
      manifestRef: `sha256:${createHash("sha256").update(rawManifest).digest("hex")}`,
      buildCacheInputs: [],
    });
  });
}

it("prunes interrupted conversion leftovers once without rewriting a clean workspace", async () => {
  const worktreeId = randomUUID();
  const converted = await createConvertedWorkspace(worktreeId, env);
  const { db } = openOpenClawStateDatabase({ env });
  const manifest = readManifestRows(db, worktreeId);
  const node = manifest.find((entry) => entry.path === "keep.txt");
  assert.ok(node);
  db.prepare(
    "INSERT INTO local_workspace_manifest_nodes (worktree_id, path, node_json) VALUES (?, ?, ?)",
  ).run(worktreeId, node.path, node.node_json);
  let prunes = 0;
  probe.command(stateWorker, (command, options, scope) => {
    if (command.type === "localWorkspace.pruneLegacy") {
      prunes++;
    }
    return scope.execute(command, options);
  });
  const reopen = () => withLocalWorkspaceStore({ worktreeId, env }, async (store) => store.get());
  expect(await reopen()).toEqual(converted);
  expect(prunes).toBe(1);
  expect(
    db
      .prepare("SELECT path FROM local_workspace_manifest_nodes WHERE worktree_id = ?")
      .all(worktreeId),
  ).toEqual([]);
  expect(await reopen()).toEqual(converted);
  expect(readManifestRows(db, worktreeId)).toEqual(manifest);
  expect(prunes).toBe(1);
});

it("settles unchanged manifest sweeps across reopen and resumes after a retirement", async () => {
  const fixtureEnv = { ...process.env, OPENCLAW_STATE_DIR: dirs.make("workspace-sweep-demand-") };
  const worktreeId = randomUUID();
  await createConvertedWorkspace(worktreeId, fixtureEnv);
  const reads = vi.spyOn(stateRead, "startOpenClawStateReadOperation");
  const sweep = () =>
    sweepLocalWorkspaceManifests({
      env: fixtureEnv,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
  await sweep();
  await sweep();
  await withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, async (store) => {
    await store.update(store.get()!, { paused_runtimes_json: "[]" });
  });
  reads.mockClear();
  await closeOpenClawStateDatabaseAsync();
  for (let pass = 0; pass < 6; pass++) {
    await sweep();
  }
  expect(
    reads.mock.calls.filter(([command]) => command.type === "localWorkspace.sweepCandidates"),
  ).toHaveLength(0);
  const database = openOpenClawStateDatabase({ env: fixtureEnv });
  expect(readManifestRows(database.db, worktreeId).map((row) => row.path)).toContain("keep.txt");
  await withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, (store) =>
    store.delete(store.get()!),
  );
  reads.mockRejectedValueOnce(new Error("synthetic sweep interrupted"));
  await expect(sweep()).rejects.toThrow("synthetic sweep interrupted");
  await closeOpenClawStateDatabaseAsync();
  await sweep();
  expect(
    openOpenClawStateDatabase({ env: fixtureEnv })
      .db.prepare("SELECT count(*) AS n FROM local_workspace_tree_packs")
      .get()!.n,
  ).toBe(0);
});

function readManifestRows(db: EngineConnection, worktreeId: string) {
  const projection = readProjectionInDatabase(db, worktreeId);
  return projection?.tree_root_digest
    ? [
        ...decodeLocalWorkspaceTree(
          readLocalWorkspaceTree(db, projection.tree_root_digest),
        ).values(),
      ]
        .map((record) => ({ path: record.node.path, node_json: JSON.stringify(record) }))
        .toSorted((left, right) => left.path.localeCompare(right.path))
    : [];
}

it("keeps admitted paths and checkpoint documents out of root-publication requests", async () => {
  const worktreeId = randomUUID();
  const buildCacheInputs = Array.from(
    { length: 1000 },
    (_, index) => `.artifacts/build-cache-inputs/input-${index}.json`,
  );
  const sourcePaths = JSON.stringify(buildCacheInputs);
  const rawManifest = serializeWorkerWorkspaceManifest({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: [],
    directories: [],
    buildCacheInputs,
  });
  const manifestRef = `sha256:${createHash("sha256").update(rawManifest).digest("hex")}`;
  const bytes: number[] = [];
  probe.command(stateWorker, (command, options, scope) => {
    if (command.type === "localWorkspace.mutate") {
      bytes.push(serialize(command).byteLength);
    }
    return scope.execute(command, options);
  });
  const accepted = await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const created = await store.create({
      ...localWorkspaceProjectionFixture(worktreeId, root),
      source_paths_json: sourcePaths,
    });
    expect(created.source_paths_json).toBe(sourcePaths);
    const baseline = await store.update(created, {}, undefined, {
      rawManifest,
      manifestRef,
      buildCacheInputs,
    });
    const checkpoint: LocalWorkspaceManifestCheckpoint = {
      version: 1,
      kind: "scan",
      previousRoot: baseline.baseline_ref,
      resultingRoot: baseline.baseline_ref!,
      treeRoot: `sha256:${Buffer.from(baseline.tree_root_digest!).toString("hex")}`,
      records: [],
      removed: [],
      baseManifestRaw: rawManifest,
      baseManifestRef: manifestRef,
      currentManifestRaw: rawManifest,
      currentManifestRef: manifestRef,
      buildCacheInputs,
      fingerprints: {
        target: "projection",
        blob: Buffer.alloc(8192, 7).toString("base64"),
        oppositeBlob: Buffer.alloc(8192, 9).toString("base64"),
      },
    };
    const reserved = await store.update(baseline, { checkpoint_json: JSON.stringify(checkpoint) });
    return store.update(reserved, { pending_target: null }, undefined, {
      ...checkpoint,
      fingerprintsFromCheckpoint: true,
    });
  });
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toEqual(accepted);
  expect(accepted.source_paths_json).toBe(sourcePaths);
  expect(JSON.parse(accepted.checkpoint_json!)).toMatchObject({ buildCacheInputs });
  expect(Buffer.from(accepted.projection_fingerprints!)).toEqual(Buffer.alloc(8192, 7));
  expect(Buffer.from(accepted.canonical_fingerprints!)).toEqual(Buffer.alloc(8192, 9));
  expect(bytes).toHaveLength(4);
  expect.soft(bytes[0], "create request bytes").toBeLessThan(2048);
  expect.soft(bytes[3], "settlement request bytes").toBeLessThan(2048);
  // SAFETY: The store just persisted this owner-written checkpoint.
  const checkpoint = JSON.parse(accepted.checkpoint_json!) as LocalWorkspaceManifestCheckpoint;
  await expect(
    withLocalWorkspaceStore({ worktreeId, env }, (store) =>
      store.update(store.get()!, {}, undefined, {
        ...checkpoint,
        resultingRoot: `sha256:${"f".repeat(64)}`,
        fingerprintsFromCheckpoint: true,
      }),
    ),
  ).rejects.toThrow("checkpoint changed before acceptance");
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toEqual(accepted);
});

it("bounds reconcile checkpoint requests while preserving the durable recovery document", async () => {
  const worktreeId = randomUUID();
  const entries = Array.from({ length: 25000 }, (_, index) => ({
    path: `file-${index}.txt`,
    type: "file",
    mode: 0o644,
    size: 32,
    sha256: "b".repeat(64),
  }));
  const raw = JSON.stringify({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: entries.slice(0, 2),
  });
  const checkpoint = JSON.stringify({
    baseManifestRaw: raw,
    currentManifestRaw: raw,
    records: [],
    removed: [],
    buildCacheInputs: entries.map((entry) => `.artifacts/build-cache-inputs/${entry.path}`),
  });
  const bytes: number[] = [];
  probe.command(stateWorker, (command, options, scope) => {
    if (command.type === "localWorkspace.mutate") {
      bytes.push(serialize(command).byteLength);
    }
    return scope.execute(command, options);
  });
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const created = await store.create(localWorkspaceProjectionFixture(worktreeId, root));
    await store.update(created, {
      checkpoint_json: checkpoint,
      pending_target: "canonical",
    });
  });
  await closeOpenClawStateDatabaseAsync();
  const recovered = await readLocalWorkspaceProjection(worktreeId, env);
  expect(recovered?.checkpoint_json).toBe(checkpoint);
  expect(bytes).toHaveLength(2);
  expect(Math.max(...bytes)).toBeLessThan(1024 * 1024);
});

it("looks up workspace identity without returning pending recovery payloads", async () => {
  const worktreeId = randomUUID();
  const fixture = {
    ...localWorkspaceProjectionFixture(worktreeId, root),
    lifecycle_revision: "workspace-generation",
    pending_ref: "refs/openclaw/results/pending",
    journal_json: "{}",
    journal_pack: Buffer.alloc(1024 * 1024, 7),
  };
  await withLocalWorkspaceStore({ worktreeId, env }, (store) => store.create(fixture));
  const result = await executeExistingOpenClawStateRead(
    { env },
    {
      type: "localWorkspace.byProjectionPath",
      input: { projectionPath: fixture.projection_path },
    },
    { current: true, live: true },
  );
  expect(serialize(result).byteLength).toBeLessThan(1024);
  expect(result?.projection).toEqual({
    worktree_id: worktreeId,
    agent_id: fixture.agent_id,
    session_key: fixture.session_key,
    session_id: fixture.session_id,
    lifecycle_revision: fixture.lifecycle_revision,
  });
  const recovered = await readLocalWorkspaceProjection(worktreeId, env);
  expect(recovered?.pending_ref).toBe(fixture.pending_ref);
  expectBytesEqual(
    Buffer.from(recovered!.journal_pack!),
    fixture.journal_pack,
    "recovered journal pack",
  );
});

it.each(["absent", "same", "distinct"] as const)(
  "checks each workspace authority once per synchronous assertion (%s worker guard)",
  async (kind) => {
    const current = vi.fn();
    const worker = kind === "same" ? current : vi.fn();
    let retained: (() => void) | undefined;
    await withLocalWorkspaceStore(
      {
        worktreeId: randomUUID(),
        env,
        assertCurrent: current,
        workerAuthority: kind === "absent" ? undefined : { assertCurrent: worker },
      },
      async (store) => {
        current.mockClear();
        worker.mockClear();
        store.assertCurrent();
        expect(current).toHaveBeenCalledOnce();
        if (kind === "distinct") {
          expect(worker).toHaveBeenCalledOnce();
        }
        retained = store.assertCurrent;
      },
    );
    expect(retained).toBeDefined();
    expect(retained).toThrow();
  },
);

it("keeps mutation preconditions and receipts small without trimming stored payloads", () => {
  using cleanup = new DisposableStack();
  const database = new DatabaseSync(":memory:");
  cleanup.defer(() => database.close());
  const worktreeId = randomUUID();
  const baseline = JSON.stringify({ synthetic: "x".repeat(3 * 1024 * 1024) });
  const journalPack = new Uint8Array(3 * 1024 * 1024).fill(7);
  const initial = {
    ...localWorkspaceProjectionFixture(worktreeId, root),
    baseline_json: baseline,
    baseline_ref: "sha256:synthetic",
    journal_json: "{}",
    journal_pack: journalPack,
  };
  const reads = trackSqliteStatementExecutions(database, ["precondition", "receipt"], (sql) =>
    !sql.includes("local_workspace_projections")
      ? null
      : /^select\b/i.test(sql)
        ? "precondition"
        : /\breturning\b/i.test(sql)
          ? "receipt"
          : null,
  );
  cleanup.defer(reads.restore);
  expect(mutateProjection(database, worktreeId, { kind: "create", row: initial })).toEqual({
    worktree_id: worktreeId,
    revision: 0,
  });
  expect(() => mutateProjection(database, worktreeId, { kind: "create", row: initial })).toThrow(
    "Local workspace binding already exists",
  );
  const updated = mutateProjection(database, worktreeId, {
    kind: "update",
    revision: 0,
    patch: { paused_runtimes_json: "[]" },
  });
  expect(updated).toEqual({ worktree_id: worktreeId, revision: 1 });
  expect(() => mutateProjection(database, worktreeId, { kind: "delete", revision: 1 })).toThrow(
    "Local workspace has unsettled edits",
  );
  expect(reads.rowCounts.precondition).toBe(3);
  expect(reads.rowCounts.receipt).toBe(2);
  expect(reads.textBytes.precondition + reads.blobBytes.precondition).toBeLessThan(1024);
  expect(reads.textBytes.receipt + reads.blobBytes.receipt).toBeLessThan(1024);
  reads.restore();
  const persisted = readProjectionInDatabase(database, worktreeId);
  assert(persisted?.journal_pack);
  expect(persisted).toMatchObject({ revision: 1, paused_runtimes_json: "[]" });
  expect(persisted.baseline_json).toBe(baseline);
  expect(Buffer.from(persisted.journal_pack).equals(journalPack)).toBe(true);
  mutateProjection(database, worktreeId, {
    kind: "update",
    revision: 1,
    patch: { journal_json: "", journal_pack: new Uint8Array(), pending_ref: "" },
  });
  mutateProjection(database, worktreeId, { kind: "delete", revision: 2 });
  expect(readProjectionInDatabase(database, worktreeId)).toBeUndefined();
});

it("checks the workspace lease after retrying a busy BEGIN and rolls back a stale write", async () => {
  const id = randomUUID();
  const initial = await withLocalWorkspaceStore({ worktreeId: id, env }, (store) =>
    store.create(localWorkspaceProjectionFixture(id, root)),
  );
  const database = openOpenClawStateDatabase({ env });
  const blocker = holdForeignWriter(captureOpenClawStateWorkerContext({ env }));
  const begin = stateDatabase.runOpenClawStateWriteTransaction;
  const write = vi
    .spyOn(stateDatabase, "runOpenClawStateWriteTransaction")
    .mockImplementationOnce((operation, options, transaction) => {
      try {
        return begin(operation, options, { ...transaction, busyTimeoutMs: 0 });
      } finally {
        blocker.release();
      }
    });
  try {
    expect(() =>
      localWorkspaceOperations["localWorkspace.mutate"](
        {
          id,
          mutation: { kind: "update", revision: initial.revision, patch: { created_at_ms: 2 } },
          leases: [{ scope: "workspace.local-reconciliation", key: id, owner: "former-owner" }],
          preparationEpoch: undefined,
        },
        { open: () => database, stateOptions: () => ({ path: database.path, env }) },
      ),
    ).toThrow(expect.objectContaining({ code: "OPENCLAW_STATE_LEASE_LOST" }));
    expect(write.mock.calls.map((call) => call[2]?.busyTimeoutMs)).toEqual([undefined, 500]);
  } finally {
    blocker.close();
    write.mockRestore();
  }
  expect(await readLocalWorkspaceProjection(id, env)).toEqual(initial);
});

it("preserves the acknowledged row when a stale revision conflicts", async () => {
  const worktreeId = randomUUID();
  let committed: Awaited<ReturnType<typeof readLocalWorkspaceProjection>>;
  let retainedGuard: (() => void) | undefined;
  await expect(
    withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
      retainedGuard = store.assertCurrent;
      const initial = await store.create(localWorkspaceProjectionFixture(worktreeId, root));
      committed = await store.update(initial, {
        baseline_ref: "sha256:accepted",
        baseline_json: "{}",
      });
      expect(store.get()).toEqual(committed);
      const sql = observeHostDataSql();
      try {
        store.assertCurrent();
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      await store.update(initial, { baseline_ref: "sha256:stale", baseline_json: "{}" });
    }),
  ).rejects.toThrow("Local workspace binding changed");
  assert(retainedGuard);
  expect(retainedGuard).toThrow();
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toEqual(committed);
  expect(committed).toMatchObject({ revision: 1, baseline_ref: "sha256:accepted" });
});

it("cancels an accepted manifest read when the workspace lease ends", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const completion = Promise.withResolvers<never>();
  const startRead = stateRead.startOpenClawStateReadOperation;
  vi.spyOn(stateRead, "startOpenClawStateReadOperation").mockImplementation(
    (command, selection) => {
      if (command.type !== "localWorkspace.manifest") {
        return startRead(command, selection);
      }
      started.resolve(selection.signal);
      return completion.promise;
    },
  );
  const worktreeId = randomUUID();
  const reason = new Error("workspace lease cancelled during manifest read");
  const outcome = withLocalWorkspaceStore(
    { worktreeId, env, signal: controller.signal },
    async (store) => {
      const row = await store.create(localWorkspaceProjectionFixture(worktreeId, root));
      await store.manifest(row, { kind: "materialize" });
    },
  ).catch((error: unknown) => error);
  const readSignal = await started.promise;
  controller.abort(reason);
  try {
    expect(readSignal.aborted).toBe(true);
  } finally {
    completion.reject(reason);
    expect(await outcome).toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
  }
});

it("releases the state reader with captured manifest facts before filesystem discovery", async () => {
  const worktreeId = randomUUID();
  const fixture = {
    ...localWorkspaceProjectionFixture(worktreeId, root),
    source_paths_json: JSON.stringify(["src/retained.ts"]),
  };
  await withLocalWorkspaceStore({ worktreeId, env }, (store) => store.create(fixture));
  const action = {
    kind: "scan" as const,
    target: "canonical" as const,
    canonicalRoot: path.join(root, worktreeId, "canonical"),
  };
  const result = await executeExistingOpenClawStateRead(
    { env },
    { type: "localWorkspace.manifest", input: { id: worktreeId, revision: 0, action } },
    { current: true, live: true },
  );
  assert(result);
  expect(deserialize(zstdDecompressSync(result.snapshot))).toEqual([
    {
      row: expect.objectContaining({
        revision: 0,
        projection_path: fixture.projection_path,
        source_paths_json: "[]",
      }),
      sourcePathsZstd: new Uint8Array(
        prepareLocalWorkspaceSourcePathSet(fixture.source_paths_json).compressed,
      ),
      records: [],
    },
    action,
  ]);
});

it("accepts manifest nodes and checkpoint headers atomically and preserves them on rollback", async () => {
  const worktreeId = randomUUID();
  const database = openOpenClawStateDatabase({ env });
  const records = createLocalWorkspaceManifestTree([
    { path: "old.txt", type: "file", mode: 0o644, size: 3, sha256: "a".repeat(64) },
    { path: "kept.txt", type: "file", mode: 0o644, size: 4, sha256: "b".repeat(64) },
  ]);
  const acceptedRoot = localWorkspaceManifestRootReference(records, null);
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const row = await store.create({
      ...localWorkspaceProjectionFixture(worktreeId, root),
      baseline_ref: "sha256:legacy",
      baseline_json: "retained legacy document",
    });
    const acknowledged = await store.update(
      row,
      {
        checkpoint_json: "accepted receipt",
        baseline_ref: "sha256:superseded",
        baseline_json: "superseded legacy document",
      },
      undefined,
      {
        previousRoot: "sha256:legacy",
        resultingRoot: acceptedRoot,
        records: [...records.values()],
        removed: [],
        replace: true,
      },
    );
    expect(acknowledged).toMatchObject({ baseline_ref: acceptedRoot, baseline_json: null });
  });
  const acceptedNodes = readManifestRows(database.db, worktreeId);
  expect(acceptedNodes.map((row) => row.path)).toEqual(["", "kept.txt", "old.txt"]);
  const accepted = await readLocalWorkspaceProjection(worktreeId, env);
  expect(accepted).toMatchObject({
    baseline_ref: acceptedRoot,
    baseline_json: null,
    checkpoint_json: "accepted receipt",
    revision: 1,
  });
  const next = updateLocalWorkspaceManifestTree(records, [{ path: "old.txt" }]);
  const nextRoot = localWorkspaceManifestRootReference(records, null);
  database.db
    .exec(`CREATE TRIGGER refuse_manifest_header BEFORE UPDATE ON local_workspace_projections
    WHEN NEW.worktree_id = '${worktreeId}'
    BEGIN SELECT RAISE(ABORT, 'synthetic manifest acceptance interruption'); END;`);
  try {
    await expect(
      withLocalWorkspaceStore({ worktreeId, env }, (store) =>
        store.update(store.get()!, { checkpoint_json: "next receipt" }, undefined, {
          previousRoot: acceptedRoot,
          resultingRoot: nextRoot,
          ...next,
        }),
      ),
    ).rejects.toThrow("synthetic manifest acceptance interruption");
    expect(readManifestRows(database.db, worktreeId)).toEqual(acceptedNodes);
    expect(await readLocalWorkspaceProjection(worktreeId, env)).toEqual(accepted);
  } finally {
    database.db.exec("DROP TRIGGER refuse_manifest_header;");
  }
  await expect(
    withLocalWorkspaceStore({ worktreeId, env }, (store) =>
      store.update(store.get()!, {}, undefined, {
        previousRoot: "sha256:stale",
        resultingRoot: nextRoot,
        ...next,
      }),
    ),
  ).rejects.toThrow("manifest baseline changed");
  expect(readManifestRows(database.db, worktreeId)).toEqual(acceptedNodes);
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const row = await store.update(store.get()!, { checkpoint_json: "next receipt" }, undefined, {
      previousRoot: acceptedRoot,
      resultingRoot: nextRoot,
      ...next,
    });
    expect(row).toMatchObject({ baseline_ref: nextRoot, checkpoint_json: "next receipt" });
  });
  expect(readManifestRows(database.db, worktreeId).map((row) => row.path)).toEqual([
    "",
    "kept.txt",
  ]);
});

it("keeps prepared baseline replacement atomic through GC, rollback, and a lost commit reply", async () => {
  const fixtureEnv = { ...process.env, OPENCLAW_STATE_DIR: dirs.make("workspace-publication-gc-") };
  const worktreeId = randomUUID();
  const rawManifest = serializeWorkerWorkspaceManifest({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: [{ path: "src/next.txt", type: "file", mode: 0o644, size: 4, sha256: "b".repeat(64) }],
    directories: ["src"],
  });
  const manifestRef = `sha256:${createHash("sha256").update(rawManifest).digest("hex")}`;
  const document = { rawManifest, manifestRef, buildCacheInputs: [] };
  const initial = await withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, (store) =>
    store.create({
      ...localWorkspaceProjectionFixture(worktreeId, root),
      baseline_json: rawManifest,
      baseline_ref: manifestRef,
    }),
  );
  const database = openOpenClawStateDatabase({ env: fixtureEnv });
  const nodePaths = () => {
    const projection = readProjectionInDatabase(database.db, worktreeId);
    return projection?.tree_root_digest
      ? [
          ...decodeLocalWorkspaceTree(
            readLocalWorkspaceTree(database.db, projection.tree_root_digest),
          ).keys(),
        ].toSorted()
      : [];
  };
  const replace = () =>
    withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, (store) =>
      store.update(
        store.get()!,
        {
          pending_ref: "refs/openclaw/results/accepted",
          baseline_ref: "sha256:superseded",
          baseline_json: "superseded",
        },
        undefined,
        document,
      ),
    );
  let swept = false;
  const collectPrepared = probe.command(stateWorker, async (command, options, scope) => {
    const reply = await scope.execute(command, options);
    if (command.type === "localWorkspace.prepare" && !swept) {
      swept = true;
      await scope.execute({ type: "localWorkspace.beginSweep", input: {} });
      const epoch = await scope.execute({ type: "localWorkspace.beginSweep", input: {} });
      assert(epoch !== null);
      const batch = readLocalWorkspaceSweepCandidates(database.db, epoch);
      expect(batch.packs.length).toBeGreaterThan(0);
      await scope.execute({ type: "localWorkspace.sweepBatch", input: { epoch, batch } });
    }
    return reply;
  });
  await expect(replace()).rejects.toThrow("Local workspace preparation expired");
  collectPrepared.mockRestore();
  expect(await readLocalWorkspaceProjection(worktreeId, fixtureEnv)).toEqual(initial);
  database.db
    .exec(`CREATE TRIGGER refuse_prepared_baseline BEFORE UPDATE ON local_workspace_projections
    WHEN NEW.worktree_id = '${worktreeId}'
    BEGIN SELECT RAISE(ABORT, 'synthetic prepared baseline interruption'); END;`);
  try {
    await expect(replace()).rejects.toThrow("synthetic prepared baseline interruption");
    expect(await readLocalWorkspaceProjection(worktreeId, fixtureEnv)).toEqual(initial);
    expect(nodePaths()).toEqual([]);
  } finally {
    database.db.exec("DROP TRIGGER refuse_prepared_baseline;");
  }
  let writes = 0;
  const lostReply = probe.command(stateWorker, async (command, executeOptions, scope) => {
    const reply = await scope.execute(command, executeOptions);
    if (command.type === "localWorkspace.mutate") {
      writes++;
      throw new Error("Synthetic prepared baseline reply lost after commit");
    }
    return reply;
  });
  const acknowledged = await replace();
  lostReply.mockRestore();
  expect(writes).toBe(1);
  expect(acknowledged).toMatchObject({
    revision: initial.revision + 1,
    baseline_json: null,
    pending_ref: "refs/openclaw/results/accepted",
  });
  expect(acknowledged.baseline_ref).not.toBe(manifestRef);
  expect(await readLocalWorkspaceProjection(worktreeId, fixtureEnv)).toEqual(acknowledged);
  expect(nodePaths()).toEqual(["", "src", "src/next.txt"]);
  database.db.exec(`CREATE TABLE manifest_insert_evidence (inserted INTEGER NOT NULL) STRICT;
    CREATE TRIGGER count_manifest_inserts AFTER INSERT ON local_workspace_tree_packs
    BEGIN INSERT INTO manifest_insert_evidence VALUES (1); END;`);
  let repeatedPreparations = 0;
  const reused = probe.command(stateWorker, (command, options, scope) => {
    if (command.type === "localWorkspace.prepare") {
      repeatedPreparations++;
    }
    return scope.execute(command, options);
  });
  await replace();
  reused.mockRestore();
  expect(repeatedPreparations).toBe(0);
  expect(database.db.prepare("SELECT count(*) AS n FROM manifest_insert_evidence").get()!.n).toBe(
    0,
  );
  await withLocalWorkspaceStore({ worktreeId, env: fixtureEnv }, async (store) => {
    const materialized = await store.manifest(store.get()!, { kind: "materialize" });
    assert(materialized.kind === "materialize");
    expect(JSON.parse(materialized.rawManifest)).toMatchObject(JSON.parse(rawManifest));
  });
});

it("accepts worker-prepared observations without consuming edits or replaying stale metadata", async () => {
  const worktreeId = randomUUID();
  const canonical = dirs.make("openclaw-local-workspace-observation-");
  const unchangedPaths = Array.from({ length: 32 }, (_, index) => `kept-${index}.txt`);
  const baselinePaths = [...unchangedPaths, "edited.txt"];
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  for (const entryPath of baselinePaths) {
    await fs.writeFile(path.join(canonical, entryPath), "before");
  }
  await requireGit(canonical, ["init", "--quiet"]);
  const rawManifest = serializeWorkerWorkspaceManifest({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: baselinePaths.map((entryPath) => ({
      path: entryPath,
      type: "file" as const,
      mode: 0o644,
      size: 6,
      sha256: hash("before"),
    })),
    directories: [],
  });
  const initial = await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const row = await store.create({
      ...localWorkspaceProjectionFixture(worktreeId, root),
      projection_path: canonical,
      source_paths_json: JSON.stringify(baselinePaths),
    });
    return store.update(row, {}, undefined, {
      rawManifest,
      manifestRef: `sha256:${hash(rawManifest)}`,
      buildCacheInputs: [],
    });
  });
  const addedPath = ".artifacts/build-cache-inputs/added.txt";
  await fs.mkdir(path.dirname(path.join(canonical, addedPath)), { recursive: true });
  await fs.writeFile(path.join(canonical, addedPath), "admitted");
  await fs.writeFile(path.join(canonical, "edited.txt"), "after");
  await requireGit(canonical, ["add", "--force", "--", addedPath]);
  const action = { kind: "scan" as const, target: "projection" as const, canonicalRoot: canonical };
  const database = openOpenClawStateDatabase({ env });
  const initialNodes = readManifestRows(database.db, worktreeId);
  const pending = {
    pending_ref: "refs/openclaw/results/retained",
    checkpoint_json: "retained checkpoint receipt",
  };
  await expect(
    withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
      const scan = await store.manifest(store.get()!, action);
      assert(scan.kind === "scan");
      const expandedRecords = Object.values(scan).reduce<number>(
        (count, value) =>
          count +
          (Array.isArray(value)
            ? value.filter((entry) => entry && typeof entry === "object" && "node" in entry).length
            : 0),
        0,
      );
      expect(expandedRecords).toBeLessThan(unchangedPaths.length);
      assert(scan.observation);
      expect(scan.resultingRoot).not.toBe(initial.baseline_ref);
      await store.update(store.get()!, pending);
      await store.accept(scan.observation);
    }),
  ).rejects.toThrow("Local workspace binding changed");
  expect(readManifestRows(database.db, worktreeId)).toEqual(initialNodes);
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toMatchObject({
    ...pending,
    revision: initial.revision + 1,
    baseline_ref: initial.baseline_ref,
    source_paths_json: initial.source_paths_json,
  });
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const scan = await store.manifest(store.get()!, action);
    assert(scan.kind === "scan" && scan.observation);
    const preparedMutation = scan.observation.mutation;
    const forwarded = probe.command(stateWorker, (command, options, scope) => {
      if (command.type === "localWorkspace.mutate") {
        expect(command.input).toHaveProperty("mutation", preparedMutation);
      }
      return scope.execute(command, options);
    });
    const observed = await store.accept(scan.observation);
    forwarded.mockRestore();
    expect(observed).toMatchObject({
      ...pending,
      revision: initial.revision + 2,
      baseline_ref: initial.baseline_ref,
      baseline_json: null,
    });
    expect(JSON.parse(observed.source_paths_json)).toContain(addedPath);
    const persisted = readManifestRows(database.db, worktreeId);
    expect(persisted).toEqual(initialNodes);
    expect(observed.source_paths_digest).not.toBeNull();
    const baseline = await store.manifest(observed, { kind: "materialize" });
    assert(baseline.kind === "materialize");
    expect(JSON.parse(baseline.rawManifest)).toEqual(JSON.parse(rawManifest));

    const accepted = await store.update(observed, { pending_ref: null }, undefined, scan);
    expect(accepted.baseline_ref).toBe(scan.resultingRoot);
    expect(accepted.canonical_fingerprints).not.toBeNull();
    const materialized = await store.manifest(accepted, { kind: "materialize" });
    assert(materialized.kind === "materialize");
    expect(JSON.parse(materialized.rawManifest).entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "edited.txt", sha256: hash("after"), size: 5 }),
        expect.objectContaining({ path: addedPath, sha256: hash("admitted"), size: 8 }),
        expect.objectContaining({ path: "kept-0.txt", sha256: hash("before"), size: 6 }),
      ]),
    );
  });
});

it.each([
  { scope: WORKTREE_CREATE_LEASE_SCOPE, fault: "expired" },
  { scope: WORKTREE_CREATE_LEASE_SCOPE, fault: "replaced" },
  { scope: WORKTREE_MUTATION_LEASE_SCOPE, fault: "expired" },
  { scope: WORKTREE_MUTATION_LEASE_SCOPE, fault: "replaced" },
])("refuses projection writes under a $fault $scope lease", async ({ scope, fault }) => {
  const worktreeId = randomUUID();
  const database = openOpenClawStateDatabase({ env });
  const context = captureOpenClawStateWorkerContext({ env });
  let revoked = false;
  let aboutToUpdate = false;
  let retainedIdentity: OpenClawStateLeaseIdentity | undefined;
  probe.command(stateWorker, async (command, executeOptions, worker) => {
    if (command.type === "localWorkspace.mutate" && aboutToUpdate) {
      aboutToUpdate = false;
      assert(retainedIdentity);
      const changed = database.db
        .prepare(
          fault === "expired"
            ? "UPDATE state_leases SET expires_at = 0 WHERE scope = ? AND lease_key = ? AND owner = ?"
            : "UPDATE state_leases SET owner = 'synthetic-successor' WHERE scope = ? AND lease_key = ? AND owner = ?",
        )
        .run(retainedIdentity.scope, retainedIdentity.key, retainedIdentity.owner);
      expect(changed.changes).toBe(1);
      revoked = true;
    }
    return worker.execute(command, executeOptions);
  });
  try {
    await expect(
      withOpenClawStateLeaseAsync(
        { scope, key: worktreeId, leaseMs: 60_000, waitMs: 0 },
        context,
        (lease, identity) => {
          retainedIdentity = identity;
          return withLocalWorkspaceStore(
            { worktreeId, env, workerAuthority: { leaseSet: { context, leases: [lease] } } },
            async (store) => {
              const initial = await store.create(localWorkspaceProjectionFixture(worktreeId, root));
              aboutToUpdate = true;
              await store.update(initial, { pending_ref: "refs/openclaw/results/refused" });
            },
          );
        },
      ),
    ).rejects.toThrow(/lease/iu);
    expect(revoked).toBe(true);
    expect(await readLocalWorkspaceProjection(worktreeId, env)).toMatchObject({
      revision: 0,
      pending_ref: null,
    });
  } finally {
    database.db
      .prepare("DELETE FROM state_leases WHERE scope = ? AND lease_key = ?")
      .run(scope, worktreeId);
  }
});

it("adopts native committed facts after reply loss without replaying the mutation", async () => {
  const worktreeId = randomUUID();
  await withLocalWorkspaceStore({ worktreeId, env }, (store) =>
    store.create(localWorkspaceProjectionFixture(worktreeId, root)),
  );
  let writes = 0;
  const lostReply = probe.command(stateWorker, async (command, executeOptions, scope) => {
    const result = await scope.execute(command, executeOptions);
    if (command.type === "localWorkspace.mutate") {
      writes += 1;
      throw new Error("Synthetic local workspace reply lost after native commit");
    }
    return result;
  });
  const pendingRef = "refs/openclaw/results/accepted";
  const acknowledged = await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const row = await store.update(
      { ...store.get()!, base_commit: "f".repeat(40) },
      { pending_ref: pendingRef },
    );
    expect(store.get()).toEqual(row);
    return row;
  });
  expect(writes).toBe(1);
  expect(acknowledged).toMatchObject({
    revision: 1,
    pending_ref: pendingRef,
    base_commit: "a".repeat(40),
  });
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    expect(store.get()).toEqual(acknowledged);
    await expect(store.delete(store.get()!)).rejects.toThrow("unsettled edits");
  });
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toEqual(acknowledged);
  await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    const cleared = await store.update(store.get()!, { pending_ref: null });
    await store.delete(cleared);
    expect(store.get()).toBeUndefined();
  });
  lostReply.mockRestore();
  expect(writes).toBe(3);
  expect(await readLocalWorkspaceProjection(worktreeId, env)).toBeUndefined();
});

it("recovers an oversized committed row after reply loss without replaying or trimming bytes", async () => {
  const worktreeId = randomUUID();
  await withLocalWorkspaceStore({ worktreeId, env }, (store) =>
    store.create(localWorkspaceProjectionFixture(worktreeId, root)),
  );
  const baseline = JSON.stringify({ synthetic: "x".repeat(SQLITE_WORKER_MAX_MESSAGE_BYTES / 4) });
  const journalPack = Buffer.alloc(1024, 7);
  const publicationPack = new Uint8Array(journalPack);
  let writes = 0;
  let retainedGuard: (() => void) | undefined;
  const lostReply = probe.command(stateWorker, async (command, executeOptions, scope) => {
    const result = await scope.execute(command, executeOptions);
    if (command.type === "localWorkspace.mutate") {
      writes += 1;
      throw new Error("Synthetic local workspace reply lost after native commit");
    }
    return result;
  });
  const acknowledged = await withLocalWorkspaceStore({ worktreeId, env }, async (store) => {
    retainedGuard = store.assertCurrent;
    const row = await store.update(
      { ...store.get()!, base_commit: "f".repeat(40) },
      {
        baseline_ref: "sha256:oversized",
        baseline_json: baseline,
        journal_json: "{}",
        journal_pack: journalPack,
        paused_runtimes_json: undefined,
      },
      undefined,
      undefined,
      publicationPack,
    );
    expect(store.get()).toEqual(row);
    return row;
  });
  lostReply.mockRestore();
  expect(writes).toBe(1);
  expect(publicationPack.byteLength).toBe(0);
  assert(retainedGuard);
  expect(retainedGuard).toThrow();
  const committed = await readLocalWorkspaceProjection(worktreeId, env);
  expect(acknowledged).toMatchObject({
    revision: 1,
    baseline_ref: "sha256:oversized",
    base_commit: "a".repeat(40),
    journal_json: "{}",
    paused_runtimes_json: null,
  });
  expect(acknowledged.baseline_json).toBe(baseline);
  expect(acknowledged.journal_pack?.constructor).toBe(Uint8Array);
  expect(acknowledged.journal_pack?.buffer).toBe(journalPack.buffer);
  expect(acknowledged.journal_pack?.byteOffset).toBe(journalPack.byteOffset);
  expect(acknowledged.journal_pack?.byteLength).toBe(journalPack.byteLength);
  expect(committed).toEqual(acknowledged);
  expect(committed?.baseline_json).toBe(baseline);
});

it("queues an expanded checkpoint receipt behind another workspace write", async () => {
  const busyId = randomUUID();
  const checkpointId = randomUUID();
  const checkpoint = JSON.stringify({ syntheticRecords: "x".repeat(72 * 1024 * 1024) });
  await withLocalWorkspaceStore({ worktreeId: busyId, env }, async (busy) => {
    const initial = await busy.create(localWorkspaceProjectionFixture(busyId, root));
    await withLocalWorkspaceStore({ worktreeId: checkpointId, env }, async (store) => {
      const row = await store.create(localWorkspaceProjectionFixture(checkpointId, root));
      const held = Promise.withResolvers<void>();
      let publish: (() => boolean) | undefined;
      // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply preserves the worker.
      const emit = Worker.prototype.emit;
      const replies = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (
        this: Worker,
        ...args: Parameters<Worker["emit"]>
      ) {
        const reply = args[1] as SqliteWorkerReply;
        if (args[0] === "message" && reply.ok && !reply.transfer && !reply.input) {
          const value = deserialize(reply.value);
          if (value?.worktree_id === busyId && value.revision === 1) {
            publish = () => {
              publish = undefined;
              return Reflect.apply(emit, this, args);
            };
            held.resolve();
            return true;
          }
        }
        return Reflect.apply(emit, this, args);
      });
      const pending = busy.update(initial, { paused_runtimes_json: "[]" });
      try {
        await held.promise;
        probe.command(stateWorker, (command, options, scope) => {
          const result = scope.execute(command, options);
          if (command.type === "localWorkspace.mutate") {
            replies.mockRestore();
            publish?.();
          }
          return result;
        });
        const accepted = await store.update(row, { checkpoint_json: checkpoint });
        expect(accepted.checkpoint_json).toBe(checkpoint);
        await pending;
      } finally {
        replies.mockRestore();
        publish?.();
        await pending;
      }
    });
  });
  expect((await readLocalWorkspaceProjection(checkpointId, env))?.checkpoint_json).toBe(checkpoint);
});

it.skipIf(process.platform === "win32")(
  "rolls back local workspace publication after its captured state alias retargets",
  async () => {
    const first = dirs.make("local-workspace-state-first-");
    const second = dirs.make("local-workspace-state-second-");
    const alias = path.join(dirs.make("local-workspace-state-alias-"), "selected");
    await fs.symlink(first, alias, "dir");
    const worktreeId = randomUUID();
    const selectedEnv = { ...env, OPENCLAW_STATE_DIR: first };
    await withEnvAsync({ OPENCLAW_STATE_DIR: alias }, async () => {
      using _ = acquireSandboxGatewayOwner(first);
      const captured = await captureSandboxStateOwner();
      await withLocalWorkspaceStore(
        { worktreeId, env: selectedEnv, workerAuthority: captured },
        async (store) => {
          const initial = await store.create(localWorkspaceProjectionFixture(worktreeId, first));
          await fs.unlink(alias);
          await fs.symlink(second, alias, "dir");
          await expect(
            store.update(initial, { pending_ref: "refs/openclaw/results/refused" }),
          ).rejects.toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
          expect(() => store.get()).toThrow("Local workspace custody has ended");
        },
      );
    });
    expect((await readLocalWorkspaceProjection(worktreeId, selectedEnv))?.pending_ref).toBeNull();
    expect(await fs.readdir(second)).toEqual([]);
  },
);
