import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import bunPin from "../../../scripts/lib/openclaw-bun.json" with { type: "json" };
import { createFixtureLifetime } from "../../../test/helpers/fixture-lifetime.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import { nativeWorktreeFilesystem } from "../../agents/worktrees/filesystem-native.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { getRegistryWorktree } from "../../agents/worktrees/registry.test-support.js";
import {
  finishRetiredCheckoutForExpiryFixture,
  waitForRetiredCheckoutCleanup,
} from "../../agents/worktrees/service.test-support.js";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { hasErrnoCode } from "../../infra/errno.js";
import * as fsSafe from "../../infra/fs-safe.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { decodeLocalWorkspaceTree } from "./local-workspace-cas.js";
import { readLocalWorkspaceTree } from "./local-workspace-cas.kernel.js";
import { registerSandboxCheckpointTests } from "./local-workspace-checkpoint.test-support.js";
import {
  prepareLegacyArchiveRetention,
  proveCorruptRetiredBaselineRejected,
  proveAcceptedDirectoryRetention,
  proveArchivedInputRetention,
  proveLastFileDirectoryRetention,
} from "./local-workspace-directory-retention.test-support.js";
import {
  proveGitIgnoredWorkspaceOutputs,
  proveLegacyGitIgnoredWorkspaceOutputs,
} from "./local-workspace-generated-paths.test-support.js";
import {
  expectMissing,
  observeAcknowledgedUpdate,
  prepareLocalWorkspaceArchiveFixture,
  prepareSandboxCheckpointFixture,
  proveBackgroundReuseCheck,
  proveMissingSkillFolderWaitsForReuseCheck,
  proveSetupInputsAreCheckedFirst,
  proveHostAdmittedBuildInputs,
  proveIncrementalWorkspaceEdits,
  proveReuseCheckSurvivesEndedTurn,
  proveSandboxMutationCheckpoints,
  proveSharedSandboxCheckpoints,
  proveStagedInputCheckpointOwnership,
  proveWorkerOwnedIncrementalWorkspace,
  proveLosslessRemovalKeepsPendingIntegration,
  proveWorkerOwnedArchive,
} from "./local-workspace-incremental.test-support.js";
import {
  checkpointLocalWorkspace,
  resolveLocalWorkspaceOwner,
  withSettledLocalWorkspace,
} from "./local-workspace-projection.js";
import {
  expectText,
  git,
  readText,
  useLocalWorkspaceProjectionFixture,
  writeText,
} from "./local-workspace-projection.test-support.js";
import { registerLocalWorkspaceReconciliationTests } from "./local-workspace-reconciliation.test-support.js";
import {
  proveHostWorkspaceOmission,
  proveLocalWorkspaceNoteOwner,
  proveOversizedWorkspaceOmission,
  provePublicationWorkspaceOmission,
  proveRecurrentWorkspaceOmission,
  proveRejectedWorkspaceCheckpoint,
} from "./local-workspace-recovery.test-support.js";
import {
  proveConcurrentWorkspacePreparation,
  proveColdPreparationCapacityIsolation,
  provePreparationObservationBoundary,
  provePreparationWaiterAuthority,
  proveWorkspaceWaitAttribution,
  proveWorkspaceIncarnationRecovery,
  proveWarmWorkspaceConflictRecovery,
  proveWarmWorkspaceProbeConflict,
  proveWarmWorkspaceReuse,
  proveWarmWorkspaceReuseFailure,
} from "./local-workspace-reuse.test-support.js";
import { observeLocalWorkspaceStoreSql } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";

const checkpointLog = vi.hoisted(() => vi.fn<(message: string) => void>());
// mock-isolation: capture checkpoint diagnostics before imports create the owner logger.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => ({
      ...actual.createSubsystemLogger(subsystem),
      info: checkpointLog,
    }),
  };
});

let root: string;
let stateRoot: string;
let repo: string;
let canonical: string;
let owner: LocalWorkspaceOwner;
let revoked = false;
const podmanFixture = createFixtureLifetime();
const { setup, prepare, synchronize, settleProjection, readProjection } =
  useLocalWorkspaceProjectionFixture({
    assertCurrent: () => {
      if (revoked) {
        throw new Error("revoked");
      }
    },
    cleanup: async () => {
      await podmanFixture.cleanup();
      revoked = false;
    },
  });
beforeEach(async () => {
  revoked = false;
  ({ root, stateRoot, repo, canonical, owner } = await setup());
});

const archiveFixture = (provisionedPaths: string[] = []) =>
  prepareLocalWorkspaceArchiveFixture(owner, provisionedPaths);
const treePaths = (tree: string) => git(repo, "ls-tree", "-r", "--name-only", tree);

it("keeps archive preparation worker-owned and lossless", () => proveWorkerOwnedArchive(owner));

it("retains a worktree with a pending integration during lossless removal", () =>
  proveLosslessRemovalKeepsPendingIntegration(owner));

it("keeps projection-free settlement independent of runtime config", async () => {
  await archiveFixture();
  expect(await readProjection()).toBeUndefined();
  clearRuntimeConfigSnapshot();
  const source = await withSettledLocalWorkspace(
    { worktree: owner.worktree, assertCurrent: owner.assertCurrent, retireRuntime: "archive" },
    async (custody) => {
      expect(custody?.worktreeId).toBe(owner.worktree.id);
      return await readText(canonical, "source.txt");
    },
  );
  expect(source).toBe("original\n");
  expect(await readProjection()).toBeUndefined();
});

it("checkpoints sandbox file writes once", () => proveSandboxMutationCheckpoints(owner));

registerSandboxCheckpointTests(() => owner, checkpointLog);

for (const [label, link, file] of [
  ["ordinary", "z-link", "a-file"],
  ["Unicode", "\u00e9", "e\u0301"],
] as const) {
  it(`preserves ${label} paths and contents when checkpointing`, async ({ skip }) => {
    const projection = await prepare();
    await fs.symlink("source.txt", path.join(projection, link));
    try {
      await fs.writeFile(path.join(projection, file), "AB", { flag: "wx" });
    } catch (error) {
      if (label === "Unicode" && hasErrnoCode(error, "EEXIST")) {
        skip();
        return;
      }
      throw error;
    }
    expect(await fs.readlink(path.join(projection, link))).toBe("source.txt");
    await expectText(projection, file, "AB");
    await checkpointLocalWorkspace(owner, { knownMutation: true });
    expect(await fs.readlink(path.join(canonical, link))).toBe("source.txt");
    await expectText(canonical, file, "AB");
    expect((await readProjection())?.pending_ref).toBeNull();
  });
}

it.each(["canonical", "projection"] as const)(
  "quarantines rejected checkpoints while allowing new agent work: %s",
  (target) => proveRejectedWorkspaceCheckpoint(owner, target),
);

it("opens a reused workspace before its check and shows host edits to the first command", () =>
  proveBackgroundReuseCheck(owner));

it("checks a reused workspace first when a file that setup or the prompt reads differs", () =>
  proveSetupInputsAreCheckedFirst(owner));

it("waits for the check when a reused workspace has no skill folder yet", () =>
  proveMissingSkillFolderWaitsForReuseCheck(owner));

it("runs a new turn's own workspace check when the turn it joined has ended", () =>
  proveReuseCheckSurvivesEndedTurn(owner));

it("reuses warm workspaces and reconciles edits", () => proveWarmWorkspaceReuse(owner));

it("preserves conflicts introduced after a warm reuse probe", () =>
  proveWarmWorkspaceProbeConflict(owner));

it("cleans checkout files with the enclosing projection staging directory", async () => {
  const remove = vi.spyOn(nativeWorktreeFilesystem, "remove");
  const projection = await prepare();
  const parent = path.dirname(projection);
  const stagingRemovals = remove.mock.calls
    .map(([destination]) => destination)
    .filter((destination) => destination.startsWith(path.join(parent, ".prepare-")));
  expect(stagingRemovals.map(path.dirname)).toEqual([parent]);
  expect((await fs.readdir(parent)).filter((entry) => entry.startsWith(".prepare-"))).toEqual([]);
  await expectText(projection, "source.txt", "original\n");
});

it("isolates cold capacity", ({ signal }) => proveColdPreparationCapacityIsolation(owner, signal));

it("attributes cold sandbox preparation, projection custody, and joined waits", () =>
  proveWorkspaceWaitAttribution(owner));

it("coalesces concurrent cold and warm sandbox preparations without retaining completed scans", () =>
  proveConcurrentWorkspacePreparation(owner));

it("observes edits made before a later preparation while an earlier scan is in flight", () =>
  provePreparationObservationBoundary(owner));

it.each(["cancel waiter", "cancel producer", "failed producer", "other session"] as const)(
  "retains independent preparation authority: %s",
  (mode) => provePreparationWaiterAuthority(owner, mode),
);

it.each(["read", "observation", "cancel"] as const)(
  "retries only read failures during warm reuse (%s)",
  (failure) => proveWarmWorkspaceReuseFailure(owner, failure),
);

it("joins waiting sandbox checkpoints across handles without losing later writes", ({ signal }) =>
  proveSharedSandboxCheckpoints(owner, signal));

it("skips oversized files and resumes an unstaged checkpoint", async ({ signal }) => {
  await archiveFixture();
  await proveOversizedWorkspaceOmission({ owner, canonical, stateRoot }, signal);
});

it("refuses publication and archive with oversized files", async () => {
  await archiveFixture();
  await provePublicationWorkspaceOmission({ owner, canonical, stateRoot });
});

it("reports a new omission after identical bytes shrink and regrow", async ({ signal }) => {
  await archiveFixture();
  await proveRecurrentWorkspaceOmission({ owner, canonical, stateRoot }, signal);
});

it("refuses oversized host imports and preserves accepted guest structure", async () => {
  await archiveFixture();
  await proveHostWorkspaceOmission({ owner, canonical, stateRoot });
});

it("keeps local omission notes redacted and bound to the selected writer", async () => {
  await archiveFixture();
  await proveLocalWorkspaceNoteOwner({ owner, canonical, stateRoot });
});

it("delivers a private workspace notice through the actor selected at preparation", async () => {
  const { createMemorySessionActorOwner } =
    await import("../../config/sessions/session-actor-memory.js");
  const { runWithSessionActorStorage } =
    await import("../../config/sessions/session-actor-storage-binding.js");
  const { memoryStorage } =
    await import("../../config/sessions/session-actor-memory-publication.test-support.js");
  const { resolveIncognitoOpenClawAgentSqlitePath } =
    await import("../../state/openclaw-agent-db.paths.js");
  const { agentId, sessionId, worktree } = owner;
  const sessionKey = `agent:main:dashboard:incognito-${sessionId}`;
  owner.sessionKey = sessionKey;
  worktree.ownerId = sessionKey;
  await archiveFixture();
  const location = { agentId, path: resolveIncognitoOpenClawAgentSqlitePath({ agentId }) };
  const memory = createMemorySessionActorOwner(location);
  const actor = await memory.acquire(
    { database: memory.identity, sessionKey },
    { assertCurrent() {}, assertReadable() {} },
  );
  try {
    const storage = memoryStorage(actor.storage!);
    await storage.commit("session.entry.create", {
      entry: {
        sessionId,
        incognito: true,
        updatedAt: Date.now(),
        worktree: {
          id: worktree.id,
          branch: worktree.branch,
          repoRoot: worktree.repoRoot,
        },
      },
    });
    using selected = await runWithSessionActorStorage(
      { ...location, actor, authority: { assertCurrent() {}, authorize() {} } },
      () => resolveLocalWorkspaceOwner({ cfg: {}, agentId, sessionKey, workspaceDir: canonical }),
    );
    await selected!.reportNote!("Skipped private.bin", "private");
    const history = await storage.read("session.history.hydrate", {});
    expect(history.kind === "full" && history.snapshot.events).toContainEqual(
      expect.objectContaining({ type: "custom_message", content: "Skipped private.bin" }),
    );
  } finally {
    await actor.release();
    memory.close();
  }
});

it.each([
  { settled: false, crossDevice: false },
  { settled: true, crossDevice: true },
])(
  "recovers an oversized artifact (settled: $settled, EXDEV: $crossDevice)",
  async ({ settled, crossDevice }) => {
    await archiveFixture();
    if (crossDevice) {
      const openRoot = fsSafe.root;
      vi.spyOn(fsSafe, "root").mockImplementation(async (...args) => {
        const stateFs = await openRoot(...args);
        const move = stateFs.move;
        stateFs.move = async (from, to, options) => {
          if (to.startsWith("workspace-recovery/")) {
            throw Object.assign(new Error("cross-device rename"), { code: "EXDEV" });
          }
          return await move(from, to, options);
        };
        return stateFs;
      });
    }
    const { proveOversizedWorkspaceRecovery } =
      await import("./local-workspace-recovery.test-support.js");
    await proveOversizedWorkspaceRecovery({ owner, canonical, stateRoot, settled });
  },
);

it("recovers an aggregate payload of individually valid artifacts without losing edits", async () => {
  await archiveFixture();
  const { proveAggregateWorkspaceRecovery } =
    await import("./local-workspace-recovery.test-support.js");
  await proveAggregateWorkspaceRecovery({ owner, canonical, stateRoot });
});

it.skipIf(process.platform === "win32")(
  "lets a fresh turn correct an unstaged filename without replacing accepted canonical edits",
  async () => {
    const { proveUnsafePathWorkspaceRecovery } =
      await import("./local-workspace-recovery.test-support.js");
    await proveUnsafePathWorkspaceRecovery(owner, (value) => {
      revoked = value;
    });
  },
);

it.skipIf(process.platform === "win32")(
  "retains a canonical destination collision after an explicit filename correction",
  async () => {
    const { proveUnsafePathWorkspaceCollision } =
      await import("./local-workspace-recovery.test-support.js");
    await proveUnsafePathWorkspaceCollision(owner);
  },
);

it.each([false, true])(
  "settles old runtime-file results (source already copied: %s)",
  async (copied) => {
    const { proveGeneratedWorkspaceRecovery } =
      await import("./local-workspace-generated-paths.test-support.js");
    await proveGeneratedWorkspaceRecovery(owner, copied);
  },
);

it.each([1, 2] as const)(
  "settles historical nested Git v%s receipts without losing source edits",
  async (version) => {
    const { proveNestedGitWorkspaceRecovery } =
      await import("./local-workspace-generated-paths.test-support.js");
    await proveNestedGitWorkspaceRecovery(owner, version);
  },
);

it("preserves host-admitted build-root inputs while excluding guest cache churn", () =>
  proveHostAdmittedBuildInputs(owner));

it("expires an old runtime-file baseline while preserving unaccepted source", async () => {
  const { proveGeneratedWorkspaceExpiry } =
    await import("./local-workspace-generated-paths.test-support.js");
  await proveGeneratedWorkspaceExpiry(owner);
});

it.each([false, true])("settles command checkpoints (parent disposed: %s)", async (disposed) => {
  const { proveStoppedLocalWorkspaceCheckpoint } =
    await import("./local-workspace-cancellation.test-support.js");
  await proveStoppedLocalWorkspaceCheckpoint(owner, disposed);
});

it("settles admitted checkpoints until the Gateway closes", async () => {
  const { proveStoppedSandboxAuthority } =
    await import("./local-workspace-cancellation.test-support.js");
  await proveStoppedSandboxAuthority(owner, "gateway");
});

it("reconciles during shared state reads without caller-thread store SQL", () =>
  proveWorkerOwnedIncrementalWorkspace(owner));

it.skipIf(process.platform === "win32")(
  "reconciles metadata-prefilter edits, deletions, renames, modes, and symlinks after restart",
  () => proveIncrementalWorkspaceEdits(owner),
);

it("retains staged-input ownership when only a leaf changes in the checkpoint", () =>
  proveStagedInputCheckpointOwnership(owner));

it.runIf(process.env.OPENCLAW_TEST_LOCAL_PROJECTION_PODMAN === "1")(
  "edits and runs Git in a real required Podman sandbox across turns",
  ({ signal }) =>
    podmanFixture.run(async () => {
      signal.throwIfAborted();
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const { proveRequiredPodmanWorkspace } =
        await import("./local-workspace-podman.test-support.js");
      await proveRequiredPodmanWorkspace(root, owner, signal, podmanFixture.verifyCleanup);
    }),
  120000,
);

it("installs additive owner state without changing the database version", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const [
    { tableExists },
    { OPENCLAW_STATE_SCHEMA_SQL },
    { FIRST_USE_STATE_TABLES },
    { extractSqliteTableSchema },
    { assertSqliteSchemaContains },
  ] = await Promise.all([
    import("../../state/openclaw-state-db-schema-helpers.js"),
    import("../../state/openclaw-state-schema.js"),
    import("../../state/openclaw-state-db-contract.js"),
    import("../../infra/sqlite-schema-sql.js"),
    import("../../infra/sqlite-schema-contract.test-support.js"),
  ]);
  const db = openOpenClawStateDatabase().db;
  const version = db
    .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
    .get();
  expect(tableExists(db, "local_workspace_projections")).toBe(false);
  await prepare();
  expect(
    db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get(),
  ).toEqual(version);
  const priorSchema = OPENCLAW_STATE_SCHEMA_SQL.replace(
    extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "local_workspace_projections"),
    "",
  );
  expect(() =>
    assertSqliteSchemaContains(requireNativeSqliteDatabase(db), "prior schema", priorSchema, {
      allowedMissingTables: FIRST_USE_STATE_TABLES,
    }),
  ).not.toThrow();
  await closeOpenClawStateDatabaseAsync();
  expect((await readProjection())?.session_id).toBe(owner.sessionId);
});

it("seeds independent source-only Git and reconciles edits without host metadata or ignored secrets", async () => {
  await fs.mkdir(path.join(canonical, "src/lib"), { recursive: true });
  await writeText(canonical, "src/lib/source.ts", "nested seed");
  await git(canonical, "add", "src/lib/source.ts");
  await git(canonical, "commit", "--quiet", "-m", "nested seed");
  await writeText(canonical, "source.txt", "canonical edit\n");
  await writeText(canonical, "untracked.txt", "admitted source\n");
  const manifests = await import("./workspace-manifest-worker.js");
  const capture = vi.spyOn(manifests, "captureInitialLocalWorkspaceManifest");
  const projection = await prepare();
  expect(capture.mock.calls.filter(([input]) => input.root !== canonical)).toHaveLength(1);
  capture.mockRestore();
  await expectText(projection, "src/lib/source.ts", "nested seed");
  await expectText(projection, "source.txt", "canonical edit\n");
  await expectText(projection, "untracked.txt", "admitted source\n");
  expect((await fs.lstat(path.join(projection, ".git"))).isDirectory()).toBe(true);
  expect(await git(projection, "rev-parse", "--git-common-dir")).toBe(".git");
  await expectMissing(projection, ".env.local");
  expect(await readText(projection, ".git", "config")).not.toContain("credential");
  await expectMissing(projection, ".git", "objects", "info", "alternates");
  await writeText(projection, "source.txt", "guest edit\n");
  expect(await prepare()).toBe(projection);
  await expectText(canonical, "source.txt", "guest edit\n");
  await expectText(repo, "source.txt", "original\n");
  expect(await git(projection, "status", "--porcelain")).toContain("source.txt");
});

it.each([false, true])(
  "recovers accepted unindexed inventory (retained membership: %s)",
  async (retainedMembership) => {
    const { proveAcceptedInventoryRecovery } =
      await import("./local-workspace-recovery.test-support.js");
    await proveAcceptedInventoryRecovery(owner, retainedMembership);
  },
);

it("checkpoints Git changes without ignored build outputs or guest Git metadata", () =>
  proveGitIgnoredWorkspaceOutputs(owner, root));

it("recaptures pre-fix accepted build output without publishing or deleting ignored bytes", () =>
  proveLegacyGitIgnoredWorkspaceOutputs(owner));

it("never admits nested host secrets after guest de-ignore", async () => {
  const prefix = "nested/";
  await fs.mkdir(path.join(canonical, prefix), { recursive: true });
  const ignore = prefix + ".gitignore";
  await fs.writeFile(path.join(canonical, ignore), ".env.local\n.env.later\n");
  await fs.writeFile(path.join(canonical, prefix + ".env.local"), "synthetic host secret");
  const projection = await prepare();
  await fs.writeFile(path.join(projection, ignore), "");
  await synchronize();
  await fs.writeFile(path.join(canonical, prefix + ".env.later"), "new synthetic provisioning");
  await closeOpenClawStateDatabaseAsync();
  await prepare();
  for (const name of [".env.local", ".env.later"]) {
    await expectMissing(projection, prefix + name);
  }
});

it("keeps de-ignored host bytes outside guest and publication admission after archive restore", async () => {
  const { captureGitHubPublicationWorkspaceSnapshot } =
    await import("../github-publication-git-transport.js");
  const { service } = await archiveFixture();
  await git(repo, "config", "--unset-all", "credential.helper");
  const projection = await prepare();
  await writeText(projection, ".gitignore", "");
  await writeText(projection, "guest-new.txt", "guest source");
  await synchronize();
  await writeText(projection, "source.txt", "retained guest edit\n");
  const removed = await service.remove({ id: owner.worktree.id, reason: "de-ignore archive" });
  expect(removed.removed).toBe(true);
  expect(removed.snapshotRef).toBeTruthy();
  const tree = removed.snapshotRef!;
  await service.restore({ id: owner.worktree.id });
  await closeOpenClawStateDatabaseAsync();
  await expectText(canonical, ".env.local", "host-only-secret");
  await expectText(canonical, "source.txt", "retained guest edit\n");
  expect(await prepare()).toBe(projection);
  await expectMissing(projection, ".env.local");
  const paths = await treePaths(tree);
  expect(paths).toContain(".env.local");
  const publication = await captureGitHubPublicationWorkspaceSnapshot({ cwd: canonical });
  expect(await treePaths(publication.workspaceTree)).not.toContain(".env.local");
  expect(paths).toContain("guest-new.txt");
});

it.skipIf(process.platform === "win32").each(["initial", "later index"])(
  "rejects non-UTF-8 path aliases before guest capture: %s",
  async (when) => {
    const ignored = "private-\uFFFD";
    await fs.writeFile(path.join(canonical, ".gitignore"), ignored + "\n");
    await fs.writeFile(path.join(canonical, ignored), "synthetic ignored host secret");
    if (when === "later index") {
      await prepare();
    }
    const blob = await requireGit(canonical, ["hash-object", "-w", "--stdin"], {
      input: "ordinary source with an invalid filename",
    });
    await requireGit(canonical, ["update-index", "-z", "--index-info"], {
      input: Buffer.concat([Buffer.from(`100644 ${blob}\tprivate-`), Buffer.from([0xff, 0])]),
    });
    await expect(prepare()).rejects.toThrow("UTF-8");
  },
);

it("rejects an untracked non-UTF-8 path before initial guest capture", async ({ skip }) => {
  const name = Buffer.concat([Buffer.from("private-"), Buffer.from([0xff])]);
  const raw = Buffer.concat([Buffer.from(canonical + path.sep), name]);
  try {
    await fs.writeFile(raw, "ordinary untracked source", { flag: "wx" });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EILSEQ") {
      skip("filesystem rejects non-UTF-8 filenames (EILSEQ)");
    }
    throw error;
  }
  const names = await fs.readdir(canonical, { encoding: "buffer" });
  if (!names.some((entry) => entry.equals(name))) {
    skip("filesystem does not preserve raw filename bytes");
  }
  const ignored = "private-\uFFFD";
  await fs.writeFile(path.join(canonical, ".gitignore"), ignored + "\n");
  await fs.writeFile(path.join(canonical, ignored), "synthetic ignored host secret");
  await expect(prepare()).rejects.toThrow("UTF-8");
});

it("admits exact canonical source and host-staged new paths without trusting guest Git", async () => {
  await writeText(canonical, "initial.txt", "initial untracked source");
  const projection = await prepare();
  await expectText(projection, "initial.txt", "initial untracked source");
  await writeText(canonical, "initial.txt", "later canonical edit");
  await writeText(canonical, "new.txt", "new canonical source");
  await writeText(canonical, ".env.new", "new host-only provisioning");
  await writeText(projection, ".gitignore", "*.ignored\n");
  await writeText(projection, "guest.ignored", "guest-owned ignored bytes");
  await writeText(projection, ".env.new", "guest collision");
  await git(projection, "add", ".env.new");
  await expect(synchronize()).rejects.toThrow("conflict");
  await fs.rm(path.join(canonical, ".env.new"));
  await settleProjection();
  await prepare();
  await expectText(projection, "initial.txt", "later canonical edit");
  await expectMissing(projection, "new.txt");
  await git(canonical, "add", "new.txt");
  await prepare();
  await expectText(projection, "new.txt", "new canonical source");
  await expectText(projection, "guest.ignored", "guest-owned ignored bytes");
});

it.skipIf(process.platform === "win32")(
  "never executes source repository helpers while seeding missing objects",
  async () => {
    const blob = await git(canonical, "rev-parse", "HEAD:source.txt");
    const object = path.join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2));
    const bytes = await fs.readFile(object);
    const helper = path.join(root, "ssh-probe");
    await fs.writeFile(helper, '#!/bin/sh\nprintf invoked > "$0.ran"\nexit 1\n', { mode: 0o700 });
    await git(repo, "config", "remote.origin.url", "ssh://fixture.invalid/repository");
    await git(repo, "config", "remote.origin.promisor", "true");
    await git(repo, "config", "core.sshCommand", helper);
    await fs.rm(object);
    await expect(prepare()).rejects.toThrow();
    expect(existsSync(helper + ".ran")).toBe(false);
    await fs.writeFile(object, bytes);
    const projection = await prepare();
    await expectText(projection, "source.txt", "original\n");
    expect(existsSync(helper + ".ran")).toBe(false);
  },
);

it("keeps eligible nested project content and accepted empty directories across turns", async () => {
  const projection = await prepare();
  await fs.mkdir(path.join(projection, ".openclaw/sandbox-skills/skills"), { recursive: true });
  await fs.mkdir(path.join(projection, "src/empty"), { recursive: true });
  await writeText(projection, ".openclaw/project.json", "project content");
  await writeText(projection, "src/nested.ts", "nested content");
  await synchronize();
  await prepare();
  await expectText(projection, ".openclaw/project.json", "project content");
  await expectText(projection, "src/nested.ts", "nested content");
  expect((await fs.stat(path.join(projection, "src/empty"))).isDirectory()).toBe(true);
  await expectMissing(canonical, ".openclaw/sandbox-skills");
});

it("retains an accepted directory after deleting its last file across turns", async () => {
  await proveLastFileDirectoryRetention(owner);
});

it.each(["archive", "interrupted eviction"] as const)(
  "retains accepted directories with derived children through %s and restore",
  async (mode) => {
    const { service } = await archiveFixture();
    await proveAcceptedDirectoryRetention(owner, service, mode);
  },
);

it("retains both sides and a durable pending result when edits conflict", () =>
  proveWarmWorkspaceConflictRecovery(owner));

registerLocalWorkspaceReconciliationTests(() => ({ owner, root, repo, canonical }), checkpointLog);

it("replaces rejected v31 storage when a full rescan matches the unchanged accepted root", async () => {
  const projection = await prepare();
  const accepted = (await readProjection())!;
  const { db } = openOpenClawStateDatabase();
  const records = decodeLocalWorkspaceTree(readLocalWorkspaceTree(db, accepted.tree_root_digest!));
  for (const record of records.values()) {
    db.prepare(
      "INSERT INTO local_workspace_manifest_nodes (worktree_id, path, node_json) VALUES (?, ?, ?)",
    ).run(owner.worktree.id, record.node.path, JSON.stringify(record));
  }
  db.prepare(
    "UPDATE local_workspace_projections SET tree_root_digest = NULL WHERE worktree_id = ?",
  ).run(owner.worktree.id);
  db.prepare(`UPDATE local_workspace_manifest_nodes
    SET node_json = json_set(node_json, '$.node.sha256', ?)
    WHERE worktree_id = ? AND path = 'source.txt'`).run("f".repeat(64), owner.worktree.id);
  await synchronize();
  const replaced = (await readProjection())!;
  expect(replaced.baseline_ref).toBe(accepted.baseline_ref);
  expect(replaced.tree_root_digest).toEqual(accepted.tree_root_digest);
  expect(replaced.pending_ref).toBeNull();
  expect(
    db
      .prepare("SELECT count(*) AS n FROM local_workspace_manifest_nodes WHERE worktree_id = ?")
      .get(owner.worktree.id)!.n,
  ).toBe(0);
  await expectText(canonical, "source.txt", "original\n");
  await expectText(projection, "source.txt", "original\n");
});

it.for([false, true])(
  "waits for checkpoint resume before guest command preparation and cleanup (stopped: %s)",
  async (stopped, { signal }) => {
    const { bindLocalSandboxWorkspace } = await import("../../agents/sandbox/local-workspace.js");
    const { createSandboxTestContext } = await import("../../agents/sandbox/test-fixtures.js");
    const { createSandboxFsBridge } = await import("../../agents/sandbox/fs-bridge.js");
    const { resolveSandboxConfigForAgent } = await import("../../agents/sandbox/config.js");
    const registry = await import("../../agents/sandbox/registry.js");
    const engine = await import("../../agents/sandbox/container-engine.js");
    const docker = await import("../../agents/sandbox/docker.js");
    const { createDockerSandboxBackend } = await import("../../agents/sandbox/docker-backend.js");
    let ownerActive = true;
    const execution = new AbortController();
    using projection = await prepareSandboxCheckpointFixture(
      {
        ...owner,
        assertCurrent: () => {
          owner.assertCurrent();
          if (!ownerActive) {
            throw new Error("Workspace owner released before cleanup");
          }
        },
        [Symbol.dispose]() {
          ownerActive = false;
        },
      },
      () => execution.signal.throwIfAborted(),
    );
    const paused = createDeferred();
    const settle = createDeferred();
    vi.stubEnv("DOCKER_HOST", "unix:///synthetic/checkpoint-docker.sock");
    vi.stubEnv("DOCKER_CONTEXT", undefined);
    let runtimePaused = false;
    const events: string[] = [];
    const entry = {
      containerName: "checkpoint-command-owned",
      backendId: "docker",
      sessionKey: owner.sessionKey,
      workspaceDir: projection.workspaceDir,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "fixture",
    };
    await registry.updateRegistry(entry);
    const execResult = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    vi.spyOn(engine, "execContainer").mockImplementation(async (_engine, args) => {
      if (args[0] === "context" && args[1] === "inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({ Host: "unix:///synthetic/checkpoint-docker.sock" }),
          stderr: "",
        };
      }
      if (args[0] === "info") {
        return execResult("checkpoint-daemon");
      }
      if (args[0] === "inspect") {
        if (args.some((arg) => arg.includes("{{json .Mounts}}"))) {
          return execResult(JSON.stringify({ Mounts: [], Tmpfs: {} }));
        }
        if (args.includes("{{json .State}}")) {
          return execResult(
            JSON.stringify({
              Running: true,
              Paused: runtimePaused,
              Pid: 1,
              StartedAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return execResult(
          args.includes("{{.State.Paused}}")
            ? String(runtimePaused)
            : `${"a".repeat(64)} true ${runtimePaused}`,
        );
      }
      if (args[0] === "exec") {
        return execResult("1 0 0:1 / / rw - overlay overlay rw\n");
      }
      if (args[0] === "pause") {
        runtimePaused = true;
        events.push("paused");
        paused.resolve();
        await settle.promise;
      } else if (args[0] === "unpause") {
        runtimePaused = false;
        events.push("resumed");
      }
      return execResult();
    });
    const dispatch = (kind: string) => {
      if (runtimePaused) {
        throw new Error("Container is paused");
      }
      events.push(kind);
    };
    vi.spyOn(docker, "ensureSandboxContainer").mockImplementation(async (_params, build) =>
      build({
        containerName: entry.containerName,
        containerId: "a".repeat(64),
        configHash: "checkpoint-fixture-config",
        mountPlan: {
          binds: [],
          protectedTargets: [],
          skippedBinds: [],
          readOnlyWorkspaceSkillMounts: [],
          tmpfs: [],
        },
        currentConfig: true,
      }),
    );
    vi.spyOn(docker, "execContainerRaw").mockImplementation(async (_engine, args) => {
      if (runtimePaused) {
        return { code: 125, stdout: Buffer.alloc(0), stderr: Buffer.from("Container is paused") };
      }
      events.push("cleanup");
      if (args.some((arg) => arg.includes("kill -TERM"))) {
        await writeText(projection.workspaceDir, "term-output.txt", "final descendant output\n");
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    const container = await createDockerSandboxBackend({
      cfg: resolveSandboxConfigForAgent({}, owner.agentId),
      scopeKey: owner.sessionKey,
      sessionKey: owner.sessionKey,
      workspaceDir: projection.workspaceDir,
      agentWorkspaceDir: canonical,
    });
    const backend: SandboxBackendHandle = {
      ...container,
      prepareProcessCleanup: container.prepareProcessCleanup!.bind(container),
      buildExecSpec: async () => {
        dispatch("exec");
        return { argv: ["true"], env: {}, stdinMode: "pipe-closed" };
      },
      runShellCommand: async () => {
        dispatch("shell");
        return { code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) };
      },
    };
    const sandbox = createSandboxTestContext({
      overrides: { workspaceDir: projection.workspaceDir, backend },
    });
    sandbox.fsBridge = createSandboxFsBridge({ sandbox: { ...sandbox, backend } });
    bindLocalSandboxWorkspace(sandbox, projection);
    const cleanup = backend.prepareProcessCleanup!({});
    const accepted = await backend.buildExecSpec({
      command: "true",
      env: cleanup.env,
      usePty: false,
    });
    events.length = 0;
    await writeText(projection.workspaceDir, "source.txt", "accepted command output\n");
    const finalize = (spec: typeof accepted) =>
      backend.finalizeExec!({
        status: "completed",
        exitCode: 0,
        timedOut: false,
        token: spec.finalizeToken,
      });
    const checkpoint = stopped ? finalize(accepted) : projection.checkpoint();
    let commands: Promise<unknown>[] = [];
    let pendingExec: ReturnType<typeof backend.buildExecSpec> | undefined;
    const acceptedFinalization = stopped ? checkpoint : undefined;
    try {
      await awaitGateBeforeSettlement(
        paused.promise,
        checkpoint,
        "Checkpoint did not pause runtime",
      );
      const controller = new AbortController();
      const reason = new Error("cancelled during checkpoint");
      const cancelled = backend.runShellCommand({ script: "true", signal: controller.signal });
      commands = [cancelled];
      controller.abort(reason);
      await expect(withinTest(cancelled, signal)).rejects.toMatchObject({
        code: "OPENCLAW_STATE_LEASE_ABORTED",
        cause: reason,
      });
      expect(runtimePaused).toBe(true);
      expect(events).toEqual(["paused"]);
      pendingExec = backend.buildExecSpec({ command: "true", env: {}, usePty: false });
      commands = [backend.runShellCommand({ script: "true" }), pendingExec];
      const stop = new Error("stopped during checkpoint");
      if (stopped) {
        execution.abort(stop);
        projection[Symbol.dispose]();
      }
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
      commands.push(cleanup.terminate(), cleanup.interrupt(1000));
      const outcomes = Promise.allSettled(commands);
      settle.resolve();
      await checkpoint;
      for (const [index, outcome] of (await outcomes).entries()) {
        if (stopped && index !== 2) {
          expect(outcome).toEqual({ status: "rejected", reason: stop });
        } else if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      }
      await expectText(canonical, "term-output.txt", "final descendant output\n");
      expect(events.slice(0, 2)).toEqual(["paused", "resumed"]);
      expect(
        events.filter((event) => event !== "paused" && event !== "resumed").toSorted(),
      ).toEqual(stopped ? ["cleanup"] : ["cleanup", "cleanup", "exec", "shell"]);
      if (!stopped) {
        await projection.provision(async () => events.push("next admission"));
        expect(events.at(-1)).toBe("next admission");
      }
    } finally {
      settle.resolve();
      await Promise.allSettled([checkpoint, ...commands]);
      await (acceptedFinalization ?? finalize(accepted));
      if (pendingExec) {
        const [result] = await Promise.allSettled([pendingExec]);
        if (result.status === "fulfilled") {
          await finalize(result.value);
        }
      }
      await registry.removeRegistryEntry(entry.containerName);
    }
  },
);

it("reports successful native eviction and restores accepted workspace contents", async () => {
  const { service } = await archiveFixture();
  const projection = await prepare();
  const authored = "accepted guest edit before native eviction\n";
  await writeText(projection, "source.txt", authored);
  await synchronize();
  const { withWorktreeMutationLease } = await import("../../agents/worktrees/allocation.js");
  const { evictManagedWorktree } = await import("../../agents/worktrees/eviction.js");
  await expect(
    withWorktreeMutationLease({ env: process.env, id: owner.worktree.id }, (guard) =>
      evictManagedWorktree({
        env: process.env,
        record: owner.worktree,
        guard,
        reason: "idle-age",
        getConfig: () => ({}),
      }),
    ),
  ).resolves.toBe("dirty-purged");
  const removed = getRegistryWorktree(process.env, owner.worktree.id);
  expect(removed?.removedAt).toBeTypeOf("number");
  expect(removed?.snapshotRef).toBeTruthy();
  await expectMissing(canonical);
  await closeOpenClawStateDatabaseAsync();
  await service.restore({ id: owner.worktree.id });
  await prepare();
  await expectText(canonical, "source.txt", authored);
  await expectText(projection, "source.txt", authored);
  expect((await readProjection())?.pending_ref).toBeNull();
});

it("doubles the wait after failed scheduled expiry checks up to a day and checks manually at once", async () => {
  const { service, registry, retentionMs } = await archiveFixture();
  const projection = await prepare();
  const removed = await service.remove({ id: owner.worktree.id, reason: "retention" });
  expect(removed.removed).toBe(true);
  await finishRetiredCheckoutForExpiryFixture(owner.worktree);
  expect(await readProjection()).toMatchObject({ pending_ref: null, baseline_json: null });
  const gitWorker = await import("../../infra/git-worker.js");
  using operations = vi.spyOn(gitWorker, "runGitWorkerOperation");
  const manifestReads = () =>
    operations.mock.calls.filter(([command]) => command.type === "workspace.manifest.local");
  expect((await service.collectArtifacts({})).snapshotsPruned).toBe(0);
  expect(manifestReads()).toHaveLength(0);

  const removedAt = Date.now() - retentionMs - 1;
  await registry.updateRegistryWorktree(process.env, owner.worktree.id, { removedAt });
  await writeText(projection, "source.txt", "unaccepted edit\n");
  const scheduled = () => service.collectArtifacts({ admitOrphanRemoval: () => true });
  expect(await scheduled()).toMatchObject({ failedCount: 1, snapshotsPruned: 0 });
  const expectDeferred = async () => {
    const deferred = await scheduled();
    expect(deferred.issues).toContainEqual(
      expect.objectContaining({ id: owner.worktree.id, stage: "snapshots", outcome: "deferred" }),
    );
    expect(deferred.failedCount).toBe(0);
  };
  const now = performance.now.bind(performance);
  using clock = vi.spyOn(performance, "now");
  let elapsed = 0;
  const advanceTo = (minutes: number) => {
    elapsed = minutes;
    clock.mockImplementation(() => now() + minutes * 60_000);
  };
  const waits = [30, 60, 120, 240, 480, 960, 1440];
  for (const wait of waits) {
    const failedAt = elapsed;
    advanceTo(failedAt + wait - 1);
    await expectDeferred();
    advanceTo(failedAt + wait + 1);
    expect(await scheduled()).toMatchObject({ failedCount: 1, snapshotsPruned: 0 });
  }

  await registry.updateRegistryWorktree(process.env, owner.worktree.id, {
    removedAt: removedAt - 1,
  });
  expect(await scheduled()).toMatchObject({ failedCount: 1, snapshotsPruned: 0 });
  expect(await service.collectArtifacts({})).toMatchObject({ failedCount: 1, snapshotsPruned: 0 });
  expect(manifestReads()).toHaveLength(waits.length + 3);
  expect(await readText(projection, "source.txt")).toBe("unaccepted edit\n");
  await writeText(projection, "source.txt", "original\n");
  await expectDeferred();
  advanceTo(elapsed + 31);
  expect((await scheduled()).snapshotsPruned).toBe(1);
  expect(await readProjection()).toBeUndefined();
});

const bunCache = `.cache/openclaw-bun/${bunPin.tag}`;

it.each([
  { left: "the Bun cache", pruned: true },
  { left: "an edited file", file: "source.txt" },
  { left: "an ignored file", file: ".env.local" },
  { left: "a file in ignored dist", file: "dist/notes.md" },
  { left: "a backup in the Bun cache", file: `${bunCache}/manifest.json.backup` },
  { left: "another Bun cache folder", file: ".cache/openclaw-bun/openclaw-v1-notes/manifest.json" },
  { left: "a Bun cache Git does not ignore", rules: "" },
  { left: "the Bun cache beside a saved ignored file", accepted: true, pruned: true },
])(
  "expires a retired sandbox only when nothing but the Bun cache is unsaved: $left",
  async ({ file, accepted, pruned, rules = "dist\n.cache/\n" }) => {
    const { service, registry, retentionMs } = await archiveFixture();
    await writeText(canonical, ".gitignore", `*.local\n${rules}`);
    const projection = await prepare();
    if (accepted) {
      await writeText(projection, "guest.local", "accepted\n");
      await synchronize();
    }
    await service.remove({ id: owner.worktree.id, reason: "retention" });
    expect(Boolean((await readProjection())?.pending_ref)).toBe(Boolean(accepted));
    await finishRetiredCheckoutForExpiryFixture(owner.worktree);
    await registry.updateRegistryWorktree(process.env, owner.worktree.id, {
      removedAt: Date.now() - retentionMs - 1,
    });
    for (const name of [
      `${bunCache}/SHA256SUMS`,
      `${bunCache}/${bunPin.artifacts["linux-x64"].asset}`,
      file ?? "",
    ]) {
      if (name) {
        await fs.mkdir(path.dirname(path.join(projection, name)), { recursive: true });
        await writeText(projection, name, "unsaved\n");
      }
    }

    const result = await service.collectArtifacts({});

    if (pruned) {
      expect(result).toMatchObject({ failedCount: 0, snapshotsPruned: 1 });
      await expectMissing(projection);
      return;
    }
    expect(result).toMatchObject({
      failedCount: 1,
      snapshotsPruned: 0,
      issues: [expect.objectContaining({ reason: expect.stringContaining("unaccepted edits") })],
    });
    await expectText(projection, file ?? `${bunCache}/SHA256SUMS`, "unsaved\n");
  },
);

it.each([
  "legacy decoder",
  "failed restore retry",
  "retention",
  "legacy retention",
  "corrupt baseline retention",
  "revoked retention",
] as const)(
  "preserves accepted ignored files, symlinks and empty directories through archive: %s",
  async (mode) => {
    const { restoreProvisionedFiles } = await import("../../agents/worktrees/provisioned-files.js");
    const { service, registry, retentionMs } = await archiveFixture([".env.allowed"]);
    const originalInput = ".artifacts/build-cache-inputs/node_modules/archived.json";
    await fs.mkdir(path.dirname(path.join(canonical, originalInput)), { recursive: true });
    await writeText(canonical, originalInput, "original archived input\n");
    await git(canonical, "add", "--force", "--", originalInput);
    await writeText(canonical, ".env.allowed", "original provisioned bytes");
    await fs.chmod(path.join(canonical, ".env.allowed"), 0o600);
    await writeText(canonical, ".gitignore", ".env.local\n.env.allowed\nguest-ignored/\n");
    await fs.mkdir(path.join(canonical, "guest-ignored"));
    await writeText(canonical, "guest-ignored/host-secret", "not guest custody");
    const projection = await prepare();
    await fs.mkdir(path.join(projection, "guest-ignored/empty"), { recursive: true });
    const bytes = Buffer.from("guest-owned ignored bytes\0\n");
    await fs.writeFile(path.join(projection, "guest-ignored/data"), bytes);
    if (process.platform !== "win32") {
      await fs.symlink("../source.txt", path.join(projection, "guest-ignored/link"));
    }
    await synchronize();
    expect(await fs.readFile(path.join(canonical, "guest-ignored/data"))).toEqual(bytes);
    const removed = await service.remove({
      id: owner.worktree.id,
      reason: "accepted-ignored-archive",
    });
    expect(removed.removed).toBe(true);
    expect(await treePaths(removed.snapshotRef!)).not.toContain("guest-ignored");
    const receipt = (await readProjection())!.pending_ref!;
    expect(receipt).toBeTruthy();
    const legacyState = (await registry.getRegistryWorktreeProvisionedState(
      process.env,
      owner.worktree.id,
    ))!;
    expect(legacyState).toEqual([{ path: ".env.allowed", mode: expect.any(Number), chunks: 1 }]);
    await closeOpenClawStateDatabaseAsync();
    if (
      mode === "retention" ||
      mode === "legacy retention" ||
      mode === "corrupt baseline retention" ||
      mode === "revoked retention"
    ) {
      await waitForRetiredCheckoutCleanup(owner.worktree);
      await registry.updateRegistryWorktree(process.env, owner.worktree.id, {
        removedAt: Date.now() - retentionMs - 1,
      });
      if (mode === "legacy retention") {
        await prepareLegacyArchiveRetention({ owner, receipt, originalInput });
      }
      if (mode === "corrupt baseline retention") {
        await proveCorruptRetiredBaselineRejected(owner, receipt, originalInput);
      }
      if (mode === "revoked retention") {
        const { expireLocalWorkspaceProjection } = await import("./local-workspace-projection.js");
        const checkout = await import("./local-workspace-checkout.js");
        const gitWorker = await import("../../infra/git-worker.js");
        const original = checkout.assertLocalWorkspaceDirectory;
        const directories = vi
          .spyOn(checkout, "assertLocalWorkspaceDirectory")
          .mockImplementation(async (directory) => {
            await original(directory);
            if (directory === projection) {
              revoked = true;
            }
          });
        const operations = vi.spyOn(gitWorker, "runGitWorkerOperation");
        const retireSnapshot = vi.fn();
        try {
          await expect(
            expireLocalWorkspaceProjection({
              worktree: getRegistryWorktree(process.env, owner.worktree.id)!,
              env: process.env,
              assertCurrent: owner.assertCurrent,
              retireSnapshot,
            }),
          ).rejects.toThrow("revoked");
          expect(revoked).toBe(true);
          expect(retireSnapshot).not.toHaveBeenCalled();
          expect(
            operations.mock.calls.filter(
              ([command]) => command.type === "workspace.manifest.local",
            ),
          ).toHaveLength(0);
          await expect(fs.stat(projection)).resolves.toBeDefined();
        } finally {
          revoked = false;
          operations.mockRestore();
          directories.mockRestore();
        }
      }
      await writeText(projection, "guest-ignored/data", "unaccepted newer bytes");
      expect((await service.gc()).snapshotsPruned).toBe(0);
      expect(await git(repo, "rev-parse", "--verify", removed.snapshotRef!)).toMatch(
        /^[a-f0-9]+$/u,
      );
      await fs.writeFile(path.join(projection, "guest-ignored/data"), bytes);
      const sql = observeLocalWorkspaceStoreSql();
      const gitWorker = await import("../../infra/git-worker.js");
      const operations = vi.spyOn(gitWorker, "runGitWorkerOperation");
      const manifests = await import("./workspace-manifest.js");
      const parse = vi.spyOn(manifests, "parseWorkerWorkspaceManifest");
      const serialize = vi.spyOn(manifests, "serializeWorkerWorkspaceManifest");
      try {
        sql.calibrate();
        expect((await service.gc()).snapshotsPruned).toBe(1);
        sql.expectIdle();
        expect(parse).toHaveBeenCalledTimes(0);
        expect(serialize).toHaveBeenCalledTimes(0);
        expect(
          operations.mock.calls.filter(([command]) => command.type === "workspace.manifest.paths"),
        ).toHaveLength(0);
        expect(
          operations.mock.calls.filter(
            ([command]) => command.type === "workspace.manifest.document",
          ),
        ).toHaveLength(0);
      } finally {
        parse.mockRestore();
        serialize.mockRestore();
        operations.mockRestore();
        sql.restore();
      }
      expect(await readProjection()).toBeUndefined();
      expect(getRegistryWorktree(process.env, owner.worktree.id)).toBeUndefined();
      expect(
        await git(repo, "for-each-ref", "--format=%(refname)", receipt, removed.snapshotRef!),
      ).toBe("");
      await expect(fs.stat(projection)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    if (mode === "legacy decoder") {
      const snapshot = await git(repo, "rev-parse", removed.snapshotRef!);
      const parent = await git(repo, "rev-parse", snapshot + "^");
      await git(
        repo,
        "worktree",
        "add",
        "--no-checkout",
        "-b",
        owner.worktree.branch,
        canonical,
        parent,
      );
      await git(canonical, "read-tree", "--reset", "--no-recurse-submodules", "-u", snapshot);
      await git(canonical, "reset", "--quiet", parent);
      await restoreProvisionedFiles(process.env, owner.worktree.id, canonical, legacyState);
      await expectText(canonical, ".env.allowed", "original provisioned bytes");
      expect(existsSync(path.join(canonical, "guest-ignored/data"))).toBe(false);
      await registry.updateRegistryWorktree(process.env, owner.worktree.id, {
        removedAt: undefined,
        lastActiveAt: Date.now(),
        provisionedPaths: legacyState.map((entry) => entry.path),
      });
      await closeOpenClawStateDatabaseAsync();
    } else {
      let injected = false;
      const acknowledgement = observeAcknowledgedUpdate((row) => {
        if (
          row.pending_ref &&
          row.pending_target === null &&
          existsSync(path.join(canonical, "guest-ignored/data"))
        ) {
          injected = true;
        }
      });
      await expect(
        service.restore({
          id: owner.worktree.id,
          commitGuard: () => {
            if (injected) {
              throw new Error("restore interrupted after overlay acceptance");
            }
          },
        }),
      ).rejects.toThrow("restore interrupted after overlay acceptance");
      acknowledgement.mockRestore();
      expect(injected).toBe(true);
      expect(existsSync(canonical)).toBe(false);
      expect((await readProjection())?.pending_ref).toBe(receipt);
      expect(getRegistryWorktree(process.env, owner.worktree.id)?.removedAt).toBeDefined();
      await service.restore({ id: owner.worktree.id });
    }
    await prepare();
    for (const workspace of [canonical, projection]) {
      await expectText(workspace, originalInput, "original archived input\n");
      expect(await fs.readFile(path.join(workspace, "guest-ignored/data"))).toEqual(bytes);
      expect((await fs.stat(path.join(workspace, "guest-ignored/empty"))).isDirectory()).toBe(true);
      if (process.platform !== "win32") {
        expect(await fs.readlink(path.join(workspace, "guest-ignored/link"))).toBe("../source.txt");
      }
      await expectMissing(workspace, "guest-ignored/host-secret");
      await expectMissing(workspace, ".env.local");
    }
    await expectText(canonical, ".env.allowed", "original provisioned bytes");
    await expectMissing(projection, ".env.allowed");
    expect((await readProjection())?.pending_ref).toBeNull();
    await git(repo, "config", "--unset-all", "credential.helper");
    const { captureGitHubPublicationWorkspaceSnapshot } =
      await import("../github-publication-git-transport.js");
    const published = await captureGitHubPublicationWorkspaceSnapshot({ cwd: canonical });
    expect(await treePaths(published.workspaceTree)).not.toContain("guest-ignored");
  },
);

it("preserves later inputs from an older archive without admitting new caches", async () => {
  const { service } = await archiveFixture();
  await proveArchivedInputRetention(owner, service);
});

it.each(["lifecycle reset", "replacement session"] as const)(
  "preserves pending bytes across a %s without transferring session authority",
  (change) =>
    proveWorkspaceIncarnationRecovery(owner, change, () => {
      revoked = true;
    }),
);

it.for(["prepare-release", "prepare-cancel"] as const)(
  "settles attempt preparation behind a reconciliation holder (%s)",
  async (ending, { signal }) => {
    const { proveStoppedSandboxAuthority } =
      await import("./local-workspace-cancellation.test-support.js");
    await proveStoppedSandboxAuthority(owner, ending, signal);
  },
);
