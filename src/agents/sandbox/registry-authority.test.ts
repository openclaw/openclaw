import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { root as fsSafeRoot } from "@openclaw/fs-safe/root";
import { expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { prepareGitHubPublicationSession } from "../../gateway/github-publication-availability.js";
import { localWorkspaceProjectionPath } from "../../gateway/worker-environments/local-workspace-checkout.js";
import {
  resolveLocalWorkspaceOwner,
  withLocalWorkspaceProjection,
} from "../../gateway/worker-environments/local-workspace-projection.js";
import { readLocalWorkspacePath } from "../../gateway/worker-environments/local-workspace-read.js";
import { withLocalWorkspaceStore } from "../../gateway/worker-environments/local-workspace-store.js";
import { localWorkspaceProjectionFixture } from "../../gateway/worker-environments/local-workspace-store.test-support.js";
import * as nativeSqlite from "../../infra/node-sqlite.js";
import type { SqliteWorkerAdmissionRequest } from "../../infra/sqlite-worker-operation-admission.js";
import * as workerStore from "../../infra/sqlite-worker-store.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { WorktreeRemovalContentionError } from "../worktrees/errors.js";
import * as registryRead from "../worktrees/registry-read.js";
import {
  deleteRegistryWorktree,
  insertRegistryWorktree,
  updateRegistryWorktree,
} from "../worktrees/registry.js";
import { getRegistryWorktree } from "../worktrees/registry.test-support.js";
import { resolveSessionWorktree } from "../worktrees/session-lifecycle.js";
import type { ManagedWorktreeRecord } from "../worktrees/types.js";
import { readBrowserRegistry, updateBrowserRegistry } from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";

const state = useSandboxRegistryState("openclaw-browser-registry-authority-");

async function managedWorkspace(row = localWorkspaceProjectionFixture(randomUUID(), state.root)) {
  const sessionKey = row.session_key;
  const worktree: ManagedWorktreeRecord = {
    id: row.worktree_id,
    name: "guarded",
    repoFingerprint: "synthetic-repo",
    repoRoot: path.join(state.root, "repo"),
    path: path.join(state.root, "checkout"),
    branch: "openclaw/guarded",
    baseRef: "main",
    ownerKind: "session",
    ownerId: sessionKey,
    createdAt: 1,
    lastActiveAt: 1,
  };
  await insertRegistryWorktree(process.env, worktree);
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  const scope = { agentId: "main", sessionKey, storePath };
  const session = {
    sessionId: row.session_id,
    updatedAt: 1,
    worktree: { id: worktree.id, branch: worktree.branch, repoRoot: worktree.repoRoot },
  };
  await replaceSessionEntry(scope, session);
  const cfg = { session: { store: storePath } };
  return { row, sessionKey, worktree, scope, session, cfg };
}

it("rejects a forged session owner at the local projection boundary", async () => {
  const { scope, session, cfg } = await managedWorkspace();
  const sessionKey = "agent:main:other-session";
  await replaceSessionEntry({ ...scope, sessionKey }, session);
  await expect(resolveLocalWorkspaceOwner({ ...scope, sessionKey, cfg })).rejects.toThrow(
    "Local sandbox managed workspace owner changed",
  );
});

it.each(["unrelated publication", "selected identity", "selected removal"])(
  "scopes local workspace resolution while reading across %s",
  async (change) => {
    const { worktree, scope, cfg } = await managedWorkspace();
    const read = registryRead.readRegistryWorktree;
    using _ = vi
      .spyOn(registryRead, "readRegistryWorktree")
      .mockImplementationOnce(async (...args) => {
        const selected = await read(...args);
        if (change === "unrelated publication") {
          await insertRegistryWorktree(process.env, {
            ...worktree,
            id: randomUUID(),
            name: "unrelated",
            path: path.join(state.root, "unrelated"),
            ownerId: "agent:main:unrelated",
          });
        } else {
          await updateRegistryWorktree(
            process.env,
            worktree.id,
            change === "selected removal"
              ? { removedAt: 2 }
              : {
                  repositoryIdentity: {
                    repoRoot: path.join(state.root, "replacement"),
                    repoFingerprint: "replacement",
                  },
                },
          );
        }
        return selected;
      });
    const resolving = resolveLocalWorkspaceOwner({ ...scope, cfg });
    if (change === "unrelated publication") {
      using owner = await resolving;
      expect(owner?.worktree.id).toBe(worktree.id);
      expect(() => owner!.assertCurrent()).not.toThrow();
    } else {
      await expect(resolving).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    }
  },
);

it.each(["unrelated publication", "unrelated removal", "selected identity", "selected removal"])(
  "scopes session worktree resolution while reading across %s",
  async (change) => {
    const { sessionKey, worktree, session } = await managedWorkspace();
    await fs.mkdir(worktree.path, { recursive: true });
    const unrelatedId = randomUUID();
    if (change === "unrelated removal") {
      await insertRegistryWorktree(process.env, {
        ...worktree,
        id: unrelatedId,
        name: "unrelated-remove",
        path: path.join(state.root, "unrelated-remove"),
        ownerId: "agent:main:unrelated-remove",
      });
    }
    const read = registryRead.readRegistryWorktree;
    using readSpy = vi
      .spyOn(registryRead, "readRegistryWorktree")
      .mockImplementationOnce(async (...args) => {
        const selected = await read(...args);
        if (change === "unrelated publication") {
          await insertRegistryWorktree(process.env, {
            ...worktree,
            id: randomUUID(),
            name: "unrelated",
            path: path.join(state.root, "unrelated"),
            ownerId: "agent:main:unrelated",
          });
        } else if (change === "unrelated removal") {
          await updateRegistryWorktree(process.env, unrelatedId, { removedAt: 2 });
          await deleteRegistryWorktree(process.env, unrelatedId);
        } else {
          await updateRegistryWorktree(
            process.env,
            worktree.id,
            change === "selected removal"
              ? { removedAt: 2 }
              : {
                  repositoryIdentity: {
                    repoRoot: path.join(state.root, "replacement"),
                    repoFingerprint: "replacement",
                  },
                },
          );
        }
        return selected;
      });
    const resolving = resolveSessionWorktree({
      binding: session.worktree,
      label: "guarded",
      sessionKey,
      assertCurrent: () => {},
    });
    if (change === "unrelated publication" || change === "unrelated removal") {
      const prepared = await resolving;
      expect(prepared?.worktree.id).toBe(worktree.id);
      expect(() => prepared!.assertCurrent()).not.toThrow();
      await updateRegistryWorktree(process.env, worktree.id, { removedAt: 2 });
      expect(() => prepared!.assertCurrent()).toThrow(WorktreeRemovalContentionError);
    } else {
      await expect(resolving).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    }
    expect(readSpy).toHaveBeenCalledTimes(1);
  },
);

it("preserves missing-worktree and owner-mismatch checks in resolveSessionWorktree", async () => {
  const { sessionKey, worktree, session } = await managedWorkspace();
  await fs.mkdir(worktree.path, { recursive: true });
  await expect(
    resolveSessionWorktree({
      binding: session.worktree,
      label: "guarded",
      sessionKey: "agent:main:other-owner",
      assertCurrent: () => {},
    }),
  ).rejects.toThrow("Session worktree owner changed");

  const missingId = randomUUID();
  const missingBinding = {
    id: missingId,
    branch: "openclaw/missing",
    repoRoot: worktree.repoRoot,
  };
  const read = registryRead.readRegistryWorktree;
  {
    using readSpy = vi
      .spyOn(registryRead, "readRegistryWorktree")
      .mockImplementationOnce(async (...args) => {
        const selected = await read(...args);
        await insertRegistryWorktree(process.env, {
          ...worktree,
          id: randomUUID(),
          name: "unrelated-missing",
          path: path.join(state.root, "unrelated-missing"),
          ownerId: "agent:main:unrelated-missing",
        });
        return selected;
      });
    await expect(
      resolveSessionWorktree({
        binding: missingBinding,
        label: "missing",
        sessionKey,
        assertCurrent: () => {},
      }),
    ).rejects.toThrow("worktree was removed");
    expect(readSpy).toHaveBeenCalledTimes(1);
  }
  {
    using readSpy = vi
      .spyOn(registryRead, "readRegistryWorktree")
      .mockImplementationOnce(async (...args) => {
        const selected = await read(...args);
        await insertRegistryWorktree(process.env, {
          ...worktree,
          id: missingId,
          name: "appeared",
          branch: missingBinding.branch,
          path: path.join(state.root, "appeared"),
          ownerId: sessionKey,
        });
        return selected;
      });
    await expect(
      resolveSessionWorktree({
        binding: missingBinding,
        label: "missing",
        sessionKey,
        assertCurrent: () => {},
      }),
    ).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    expect(readSpy).toHaveBeenCalledTimes(1);
  }
});

it.each(["unrelated publication", "unrelated removal", "selected identity", "selected removal"])(
  "scopes local workspace path reads while reading across %s",
  async (change) => {
    const { row, worktree } = await managedWorkspace();
    row.projection_path = await localWorkspaceProjectionPath({ worktree, env: process.env });
    row.baseline_ref = "refs/openclaw/baseline/read-guard";
    await fs.mkdir(row.projection_path, { recursive: true });
    await withLocalWorkspaceStore({ worktreeId: worktree.id }, (store) => store.create(row));
    const unrelatedId = randomUUID();
    if (change === "unrelated removal") {
      await insertRegistryWorktree(process.env, {
        ...worktree,
        id: unrelatedId,
        name: "unrelated-read-remove",
        path: path.join(state.root, "unrelated-read-remove"),
        ownerId: "agent:main:unrelated-read-remove",
      });
    }
    const readByPath = registryRead.readLiveRegistryWorktreeByPath;
    using readSpy = vi
      .spyOn(registryRead, "readLiveRegistryWorktreeByPath")
      .mockImplementationOnce(async (...args) => {
        const selected = await readByPath(...args);
        if (change === "unrelated publication") {
          await insertRegistryWorktree(process.env, {
            ...worktree,
            id: randomUUID(),
            name: "unrelated-read",
            path: path.join(state.root, "unrelated-read"),
            ownerId: "agent:main:unrelated-read",
          });
        } else if (change === "unrelated removal") {
          await updateRegistryWorktree(process.env, unrelatedId, { removedAt: 2 });
          await deleteRegistryWorktree(process.env, unrelatedId);
        } else {
          await updateRegistryWorktree(
            process.env,
            worktree.id,
            change === "selected removal"
              ? { removedAt: 2 }
              : {
                  repositoryIdentity: {
                    repoRoot: path.join(state.root, "replacement"),
                    repoFingerprint: "replacement",
                  },
                },
          );
        }
        return selected;
      });
    const reading = readLocalWorkspacePath({
      cwd: worktree.path,
      worktreeId: worktree.id,
      assertCurrent: () => {},
    });
    if (change === "unrelated publication" || change === "unrelated removal") {
      const backing = await reading;
      expect(backing.root).toBe(row.projection_path);
      expect(backing.worktreeId).toBe(worktree.id);
      expect(() => backing.assertCurrent()).not.toThrow();
      await updateRegistryWorktree(process.env, worktree.id, { removedAt: 2 });
      expect(() => backing.assertCurrent()).toThrow(WorktreeRemovalContentionError);
    } else {
      await expect(reading).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    }
    expect(readSpy).toHaveBeenCalledTimes(1);
  },
);

it("preserves missing-worktree and owner-mismatch checks in readLocalWorkspacePath", async () => {
  const { worktree } = await managedWorkspace();
  await expect(
    readLocalWorkspacePath({
      cwd: worktree.path,
      worktreeId: randomUUID(),
      assertCurrent: () => {},
    }),
  ).rejects.toThrow("Local sandbox workspace owner changed");

  const missingId = randomUUID();
  const missingPath = path.join(state.root, "missing-local-read");
  const backing = await readLocalWorkspacePath({ cwd: missingPath, worktreeId: missingId });
  expect(backing.root).toBe(missingPath);
  expect(backing.worktreeId).toBeUndefined();
  expect(() => backing.assertCurrent()).not.toThrow();
  const readByPath = registryRead.readLiveRegistryWorktreeByPath;
  {
    using readSpy = vi
      .spyOn(registryRead, "readLiveRegistryWorktreeByPath")
      .mockImplementationOnce(async (...args) => {
        const selected = await readByPath(...args);
        await insertRegistryWorktree(process.env, {
          ...worktree,
          id: randomUUID(),
          name: "unrelated-missing-read",
          path: path.join(state.root, "unrelated-missing-read"),
          ownerId: "agent:main:unrelated-missing-read",
        });
        return selected;
      });
    await expect(
      readLocalWorkspacePath({ cwd: missingPath, worktreeId: missingId }),
    ).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    expect(readSpy).toHaveBeenCalledTimes(1);
  }
  for (const id of [missingId, randomUUID()]) {
    const missing = await readLocalWorkspacePath({ cwd: missingPath, worktreeId: missingId });
    using readSpy = vi
      .spyOn(registryRead, "readLiveRegistryWorktreeByPath")
      .mockImplementationOnce(async (...args) => {
        const selected = await readByPath(...args);
        await insertRegistryWorktree(process.env, {
          ...worktree,
          id,
          name: "appeared-read",
          path: missingPath,
          ownerId: "agent:main:appeared-read",
        });
        return selected;
      });
    await expect(
      readLocalWorkspacePath({
        cwd: missingPath,
        worktreeId: missingId,
        assertCurrent: () => {},
      }),
    ).rejects.toBeInstanceOf(WorktreeRemovalContentionError);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(() => missing.assertCurrent()).toThrow(WorktreeRemovalContentionError);
    await deleteRegistryWorktree(process.env, id);
  }
});

it.each([
  ["retired worktree", "Worktree owner or binding changed"],
  ["replaced worktree", "Worktree owner or binding changed"],
  ["deleted session", "Local sandbox workspace changed"],
  ["rotated session", "Local sandbox workspace changed"],
  ["released publication", "GitHub publication session lifecycle changed"],
])("refuses the next filesystem effect after %s", async (change, refusal) => {
  const { row, sessionKey, worktree, scope, session, cfg } = await managedWorkspace();
  using publication =
    change === "released publication"
      ? await prepareGitHubPublicationSession(sessionKey, { agentId: "main", cfg })
      : undefined;
  const assertCaller = vi.fn(() => {
    publication?.readCurrent();
  });
  using owner = await resolveLocalWorkspaceOwner({
    ...scope,
    cfg,
    assertCurrent: assertCaller,
  });
  if (!owner) {
    throw new Error("Expected a resolved workspace owner");
  }
  row.projection_path = await localWorkspaceProjectionPath(owner);
  await fs.mkdir(row.projection_path, { recursive: true });
  await withLocalWorkspaceStore({ worktreeId: worktree.id }, (store) => store.create(row));
  let refusedEffect: Promise<void> | undefined;
  await expect(
    withLocalWorkspaceProjection(
      owner,
      async (projection) => {
        for (const check of [projection.current, projection.workerAuthority.assertCurrent!]) {
          assertCaller.mockClear();
          check();
          expect(assertCaller).toHaveBeenCalledOnce();
        }
        const files = await fsSafeRoot(projection.current().projection_path, {
          assertBeforeMutation: projection.current,
        });
        await files.write("owned.txt", "accepted");
        if (change === "retired worktree" || change === "replaced worktree") {
          await updateRegistryWorktree(
            process.env,
            worktree.id,
            change === "retired worktree"
              ? { removedAt: 2 }
              : {
                  repositoryIdentity: {
                    repoRoot: path.join(state.root, "replacement"),
                    repoFingerprint: "replacement",
                  },
                },
          );
          if (change === "replaced worktree") {
            expect(getRegistryWorktree(process.env, worktree.id)?.repoRoot).toBe(
              path.join(state.root, "replacement"),
            );
          }
        } else if (change === "deleted session") {
          await deleteSessionEntryLifecycle({
            ...scope,
            archiveTranscript: false,
            target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
          });
        } else if (change === "rotated session") {
          await replaceSessionEntry(scope, {
            ...session,
            lifecycleRevision: "replacement",
            updatedAt: 2,
          });
        } else {
          publication!.release();
        }
        refusedEffect = files.write("owned.txt", "must not publish");
        await refusedEffect;
      },
      { provision: true },
    ),
  ).rejects.toThrow(refusal);
  expect(refusedEffect).toBeDefined();
  expect(await fs.readFile(path.join(row.projection_path, "owned.txt"), "utf8")).toBe("accepted");
});

it("retains local-workspace authority through browser transaction and commit grants", async () => {
  const { sessionKey, worktree, scope, session, cfg } = await managedWorkspace({
    ...localWorkspaceProjectionFixture("browser-worktree", state.root),
    session_key: "agent:main:browser-authority",
    session_id: "browser-session",
  });

  class WorkspaceRevokedError extends Error {}
  const refusal = new WorkspaceRevokedError("Browser workspace authority revoked");
  let stage: SqliteWorkerAdmissionRequest["stage"] | undefined;
  let revokeAt: SqliteWorkerAdmissionRequest["stage"] | undefined;
  const ownerParams = {
    cfg,
    agentId: "main",
    sessionKey,
    workspaceDir: worktree.path,
    assertCurrent: () => {
      if (stage !== undefined && stage === revokeAt) {
        throw refusal;
      }
    },
  };
  const sql = observeHostDataSql();
  using sqlObserver = { [Symbol.dispose]: () => sql.restore() };
  void sqlObserver;
  using owner = await resolveLocalWorkspaceOwner(ownerParams);
  expect(owner).toBeDefined();
  const grants: SqliteWorkerAdmissionRequest["stage"][] = [];
  const openNative = vi.spyOn(nativeSqlite, "openNodeSqliteDatabase");
  const createAdmission = workerStore.createSqliteWorkerWriteAdmission;
  vi.spyOn(workerStore, "createSqliteWorkerWriteAdmission").mockImplementation(
    (assertCurrent, nativeLocations) =>
      createAdmission((request) => {
        stage = request.stage;
        const opens = openNative.mock.calls.length;
        try {
          assertCurrent(request);
          grants.push(stage);
        } finally {
          stage = undefined;
          expect(openNative.mock.calls).toHaveLength(opens);
        }
      }, nativeLocations),
  );
  const entry = {
    containerName: "authority-browser",
    sessionKey,
    workspaceDir: worktree.path,
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "synthetic-browser",
    cdpPort: 9222,
  };

  // Session authority is worker-prepared; this upsert uses the registry's worker owner.
  await updateBrowserRegistry(entry, owner!.assertCurrent);
  expect(grants).toEqual(["transaction", "commit"]);
  expect((await readBrowserRegistry()).entries).toEqual([entry]);

  for (const revokedStage of ["transaction", "commit"] as const) {
    revokeAt = revokedStage;
    await expect(
      updateBrowserRegistry({ ...entry, lastUsedAtMs: 2, cdpPort: 9333 }, owner!.assertCurrent),
    ).rejects.toBe(refusal);
    expect((await readBrowserRegistry()).entries).toEqual([entry]);
  }
  revokeAt = undefined;
  await replaceSessionEntry(scope, {
    ...session,
    lifecycleRevision: "replacement",
    updatedAt: 2,
  });
  expect(() => owner!.assertCurrent()).toThrow("Local sandbox workspace changed");
  using released = await resolveLocalWorkspaceOwner(ownerParams);
  released![Symbol.dispose]();
  expect(() => released!.assertCurrent()).toThrow(/Local sandbox workspace (changed|was released)/);
  using closed = await resolveLocalWorkspaceOwner(ownerParams);
  expect(sql.queries).toEqual([]);
  // Explicit teardown seals the database and releases its lease on the host.
  await closeOpenClawAgentDatabasesAsync();
  expect(() => closed!.assertCurrent()).toThrow(/Local sandbox workspace (changed|was released)/);
});
