import nativeFs, { realpathSync, symlinkSync, unlinkSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY } from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  createTempDirTracker,
  useAutoCleanupTempDirTracker,
} from "../../../test/helpers/temp-dir.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import * as directoryDurability from "../../infra/directory-durability.js";
import { createVerifiedSqliteSnapshot } from "../../infra/sqlite-snapshot.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { closeAgentAndStateDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.test-support.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  resolveIncognitoOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { setCanonicalUserPreferences } from "../../state/user-preferences.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import { resolveCurrentConversationSession } from "./conversation-registry.js";
import {
  appendTranscriptMessageSync as appendMessage,
  applySessionEntryLifecycleMutation,
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
  forkSessionAtMessage,
  forkSessionEntryFromParentTarget,
  forkSessionFromParentTranscript,
  listSessionBranches,
  loadSessionEntry,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  replaceSessionEntry,
  replaceSessionEntrySync,
  replaceTranscriptSuffixEventsSync as replaceSuffix,
  resetSessionEntryLifecycle,
  resolveSessionParentForkDecision,
  rewindSessionToMessage,
  switchSessionBranch,
} from "./session-accessor.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import {
  linkSessionConversation,
  prepareConversationIdentities,
  upsertConversationIdentities,
} from "./session-accessor.sqlite-conversation.js";
import { applySessionEntryOperation } from "./session-accessor.sqlite-entry.js";
import { forkSessionEntryFromParentTargetWithPatch } from "./session-accessor.sqlite-parent-session.js";
import { previewSessionStoreReset, resetSessionStore } from "./session-accessor.sqlite-reset.js";
import {
  appendTranscriptEventSnapshotSync,
  appendTranscriptMessageSnapshotSync,
} from "./session-accessor.sqlite-transcript-write.kernel.js";
import {
  appendTranscriptEventSync,
  replaceTranscriptEvents,
  replaceTranscriptEventsSync,
} from "./session-accessor.sqlite-transcript-write.test-support.js";
import { trimSessionTranscriptForManualCompact } from "./session-accessor.transcript.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { embedSessionColdArchivesInSnapshotInWorker } from "./session-cold-storage-backup.worker.js";
import { readSessionColdChunks } from "./session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { detachedSessionManifestName } from "./session-cold-storage-detached-manifest.js";
import { retainSessionColdFilesForReset } from "./session-cold-storage-reset-files.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { getSessionColdStorageStatus } from "./session-cold-storage-status.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  maintenanceConfig,
  setColdArchiveTime,
  setTranscriptActivity,
} from "./session-cold-storage.test-support.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "./session-entry-current-check.js";
import type { SessionSourceAssertion } from "./session-source-authority.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { createManualCompactRecords, messageEvent } from "./transcript-message.test-support.js";
import type { SessionEntry } from "./types.js";

// mock-isolation: Explicit cold archival owns this suite; automatic age retention is tested separately.
vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite: () => {},
}));

const tempDirs = createTempDirTracker();
const stores: string[] = [];
let seedStorePath: string | undefined;
const seedDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterAll(async () => {
    if (seedStorePath) {
      await closeOpenClawAgentDatabaseByPathAsync(seedStorePath, "main");
    }
    cleanup();
    seed = undefined;
    seedStorePath = undefined;
  });
});
let seed:
  | {
      snapshotPath: string;
      archivePath: string;
      archiveName: string;
      original: ReturnType<typeof loadTranscriptEventsSync>;
    }
  | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  memorySessionActorOwners.reset();
  for (const storePath of stores.splice(0)) {
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: storePath });
  }
  await closeAgentAndStateDatabasesForTest();
  tempDirs.cleanup();
});

beforeAll(async () => {
  const root = seedDirs.make("openclaw-cold-lifecycle-seed-");
  seedStorePath = path.join(root, "openclaw-agent.sqlite");
  let fixture: Fixture;
  try {
    fixture = await createColdCurrentSession(seedStorePath);
  } finally {
    try {
      await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: seedStorePath });
    } finally {
      await closeOpenClawAgentDatabaseByPathAsync(seedStorePath, "main");
    }
  }
  expect(fixture.descriptor.storage).toBe("file");
  setColdArchiveTime({ agentId: "main", path: seedStorePath }, 1);
  await closeOpenClawAgentDatabaseByPathAsync(seedStorePath, "main");
  const snapshotPath = path.join(root, "seed.sqlite");
  await createVerifiedSqliteSnapshot({
    sourcePath: seedStorePath,
    targetPath: snapshotPath,
    requireNonEmptySource: true,
    preserveRowIds: true,
  });
  seed = {
    snapshotPath,
    archivePath: fixture.archivePath,
    archiveName: fixture.descriptor.archive_name,
    original: fixture.original,
  };
});

async function createColdCurrentSession(
  storePath = path.join(tempDirs.make("openclaw-cold-lifecycle-"), "openclaw-agent.sqlite"),
) {
  if (seed) {
    stores.push(storePath);
  }
  const scope = {
    agentId: "main",
    storePath,
    sessionId: "cold-current",
    sessionKey: "agent:main:cold-lifecycle",
  };
  const entry = { sessionId: scope.sessionId, updatedAt: 1, lifecycleRevision: "cold-revision" };
  const options = { agentId: scope.agentId, path: storePath };
  let original: ReturnType<typeof loadTranscriptEventsSync>;
  const template = seed;
  if (template) {
    await fs.copyFile(template.snapshotPath, storePath, fs.constants.COPYFILE_EXCL);
    const archivePath = resolveSessionColdArchivePath(storePath, template.archiveName);
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.copyFile(template.archivePath, archivePath, fs.constants.COPYFILE_EXCL);
    original = structuredClone(template.original);
  } else {
    await replaceSessionEntry(scope, entry);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      messageEvent("question", null, { role: "user", content: "Question" }),
      messageEvent("answer", "question", { role: "assistant", content: "Original answer" }),
      messageEvent("alternate", "question", { role: "assistant", content: "Alternate answer" }),
      { type: "leaf", id: "selection", parentId: "alternate", targetId: "answer" },
    ]);
    await waitForSessionTranscriptIndexReconcile(options);
    await replaceSessionEntry(scope, { ...loadSessionEntry(scope), ...entry });
    setTranscriptActivity(options, scope.sessionId, 1);
    original = loadTranscriptEventsSync(scope);
    await expect(
      runSessionColdStorageMaintenance({
        config: maintenanceConfig(storePath),
      }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
  }
  const database = () => openOpenClawAgentDatabase(options).db;
  const descriptor = readSessionColdTranscript(database(), scope.sessionId);
  if (!descriptor) {
    throw new Error("Expected cold current transcript");
  }
  expect(() => loadTranscriptEventsSync(scope)).toThrow(/cold storage/);
  const snapshot = () =>
    [
      "session_nodes",
      "session_windows",
      "transcript_events",
      "transcript_event_identities",
      "transcript_rewrite_watermarks",
      "session_transcript_cold_archives",
      "session_transcript_active_events",
      "session_transcript_index_state",
    ].map((table) =>
      database()
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .toSorted(),
    );
  return {
    scope,
    entry,
    original,
    database,
    descriptor,
    snapshot,
    archivePath: resolveSessionColdArchivePath(storePath, descriptor.archive_name),
    target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
  };
}

type Fixture = Awaited<ReturnType<typeof createColdCurrentSession>>;

type WorkerParams = Extract<
  Parameters<typeof archiveWorkers.runSqliteTranscriptArchiveWorkerOperation>[0],
  { expectedMessageType: "reclaimed" }
>;
function interceptReclamation(rewrite: (params: WorkerParams) => WorkerParams) {
  const original = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
  vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation").mockImplementation(
    (params) => original(params.expectedMessageType === "reclaimed" ? rewrite(params) : params),
  );
}

function beforeWorkerWrite(
  params: WorkerParams,
  before: (refusal?: unknown) => void,
): WorkerParams["withWriteAdmission"] {
  return (run, diagnostics, operation) =>
    params.withWriteAdmission(
      (refusal) => {
        before(refusal);
        return run(refusal);
      },
      diagnostics,
      operation,
    );
}

function coldDescriptor(fixture: Fixture) {
  return readSessionColdTranscript(fixture.database(), fixture.scope.sessionId);
}

function observeCommit(beforeCommit = () => {}) {
  const commit = { requested: false, inGrant: false };
  interceptReclamation((params) => ({
    ...params,
    onCommitRequest: () => {
      commit.requested = true;
      beforeCommit();
      commit.inGrant = true;
      try {
        params.onCommitRequest();
      } finally {
        commit.inGrant = false;
      }
    },
  }));
  return commit;
}

it.each<[string, string | undefined, Partial<SessionEntry>]>([
  ["lifecycle rebound", "selected", { lifecycleRevision: "successor" }],
  ["missing lifecycle rebound", undefined, { lifecycleRevision: "successor" }],
  ["archived", "selected", { archivedAt: 1 }],
  ["initialization pending", "selected", { initializationPending: true }],
])("refuses memory compaction after %s", async (_change, selectedRevision, patch) => {
  const agentId = "main";
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-incognito-compact-authority-") };
  const scope = {
    agentId,
    env,
    sessionId: "incognito-manual-compact",
    sessionKey: "agent:main:dashboard:incognito-manual-compact",
    storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId, env }),
  };
  const initialEntry = {
    sessionId: scope.sessionId,
    lifecycleRevision: selectedRevision,
    incognito: true as const,
    updatedAt: Date.now(),
  };
  const records = createManualCompactRecords(scope.sessionId);
  await createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: initialEntry,
    transcriptEvents: records,
  }));
  await replaceSessionEntry(scope, { ...initialEntry, ...patch });
  const entryBeforeCompact = loadSessionEntry(scope);

  await expect(
    trimSessionTranscriptForManualCompact(scope, {
      maxLines: 3,
      authority: {
        source: () => {},
        assertHostCurrent: () => {},
        expectedLifecycleRevision: selectedRevision,
      },
    }),
  ).rejects.toThrow("Session changed before compaction. Retry.");

  await expect(loadTranscriptEvents(scope)).resolves.toEqual(records);
  expect(loadSessionEntry(scope)).toEqual(entryBeforeCompact);
});

function createCompactAuthority(
  fixture: Pick<Fixture, "scope" | "entry">,
  denied = false,
  selected: { lifecycleRevision?: string } = fixture.entry,
) {
  const database = openOpenClawAgentDatabase({
    agentId: fixture.scope.agentId,
    path: realpathSync(fixture.scope.storePath),
  });
  const identity = readOpenClawAgentDatabaseIdentity(database);
  const expected = { ...fixture.entry, label: denied ? "required grant" : undefined };
  let current = true;
  const refuse = (): never => {
    throw new Error("Compaction source authority revoked");
  };
  const assertCurrent = () => {
    if (!current) {
      refuse();
    }
  };
  const source: SessionSourceAssertion = Object.assign(
    () => {
      assertCurrent();
      if (loadSessionEntry(fixture.scope)?.label !== expected.label) {
        refuse();
      }
    },
    {
      async prepareSessionSource() {
        return {
          assertCurrent,
          checks: [
            {
              predicate: {
                source: {
                  agentId: database.agentId,
                  path: fixture.scope.storePath,
                  databaseIdentity: identity.identity,
                  databaseBirthtime: identity.birthtime,
                },
                sessionKey: fixture.scope.sessionKey,
                fields: ["label" as const],
                expected,
              },
              refuse,
            },
          ],
        };
      },
    },
  );
  return {
    source,
    revoke: () => {
      current = false;
    },
    trim: (selectedSource = source) =>
      trimSessionTranscriptForManualCompact(fixture.scope, {
        maxLines: 3,
        authority: {
          source: selectedSource,
          assertHostCurrent: () => {},
          expectedLifecycleRevision: selected.lifecycleRevision,
        },
      }),
  };
}

const actions = [
  "reset",
  "batched reset",
  "fork",
  "rewind",
  "branch switch",
  "branch list",
  "parent fork",
  "cross-store parent fork",
  "parent entry fork",
  "parent decision",
] as const;
type Action = (typeof actions)[number];

async function runAction(action: Action, fixture: Fixture) {
  const { scope, entry, target } = fixture;
  const resetBoundary = {
    context: "clear" as const,
    reason: "reset" as const,
    cwd: path.dirname(scope.storePath),
  };
  switch (action) {
    case "reset":
      await resetSessionEntryLifecycle({
        storePath: scope.storePath,
        target,
        resetBoundary,
        buildNextEntry: () => ({ ...entry, sessionId: "reset-next", updatedAt: 2 }),
      });
      return loadSessionEntry(scope);
    case "batched reset":
      await applySessionEntryLifecycleMutation({
        storePath: scope.storePath,
        skipMaintenance: true,
        upserts: [
          {
            sessionKey: scope.sessionKey,
            entry: { ...entry, sessionId: "reset-next", updatedAt: 2 },
            resetBoundary,
          },
        ],
      });
      return loadSessionEntry(scope);
    case "fork":
      return forkSessionAtMessage({
        ...scope,
        entryId: "question",
        targetKey: "agent:main:forked",
      });
    case "rewind":
      return rewindSessionToMessage({ ...scope, entryId: "question" });
    case "branch switch":
      return switchSessionBranch({ ...scope, leafEntryId: "alternate" });
    case "branch list":
      return listSessionBranches(scope);
    case "parent fork":
    case "cross-store parent fork": {
      const targetStorePath =
        action === "cross-store parent fork"
          ? path.join(tempDirs.make("openclaw-cold-parent-target-"), "openclaw-agent.sqlite")
          : undefined;
      if (targetStorePath) {
        stores.push(targetStorePath);
      }
      return forkSessionFromParentTranscript({
        ...scope,
        parentEntry: entry,
        parentSessionKey: scope.sessionKey,
        sessionKey: "agent:main:child",
        targetStorePath,
      });
    }
    case "parent entry fork":
      return forkSessionEntryFromParentTarget({
        agentId: scope.agentId,
        storePath: scope.storePath,
        parentTarget: target,
        sessionTarget: { canonicalKey: "agent:main:child", storeKeys: ["agent:main:child"] },
        fallbackEntry: { sessionId: "child-initial", updatedAt: 2 },
      });
    case "parent decision":
      return resolveSessionParentForkDecision({ parentEntry: entry, storePath: scope.storePath });
  }
  return action satisfies never;
}

describe("cold current transcript lifecycle", () => {
  function detachmentConfigs(storePath: string) {
    const config = maintenanceConfig(storePath);
    const enabled = {
      ...config,
      session: { ...config.session, maintenance: { coldStorage: { detachArchivedAfterDays: 1 } } },
    };
    return { config, enabled };
  }

  async function expectDetachmentSkipped(config: ReturnType<typeof detachmentConfigs>["enabled"]) {
    expect(await getSessionColdStorageStatus(config)).toEqual([
      expect.objectContaining({ detachPreview: { eligible: 0, skipped: 1 } }),
    ]);
    await expect(runSessionColdStorageMaintenance({ config })).resolves.toMatchObject({
      detachedSessions: 0,
    });
  }

  it("detaches an archived session while a second connection admits unrelated work", async () => {
    const { scope, entry } = await createColdCurrentSession();
    await replaceSessionEntry(scope, { ...entry, archivedAt: 1 });
    const config = {
      ...maintenanceConfig(scope.storePath),
      session: {
        store: scope.storePath,
        maintenance: { coldStorage: { enabled: true, afterDays: 30, detachArchivedAfterDays: 1 } },
      },
    };
    using connection = new DatabaseSync(scope.storePath, { timeout: 0 });
    const sessionId = "unrelated-admission";
    const sessionKey = `agent:main:${sessionId}`;
    let admitted = false;
    interceptReclamation((params) => {
      if (params.diagnostics?.kind !== "cold-detach") {
        return params;
      }
      return {
        ...params,
        withWriteAdmission: beforeWorkerWrite(params, () => {
          if (!admitted) {
            const updatedAt = Date.now();
            connection
              .prepare(
                "INSERT INTO session_nodes (session_key, current_session_id, entry_json, entry_valid, updated_at) VALUES (?, ?, ?, 1, ?)",
              )
              .run(sessionKey, sessionId, JSON.stringify({ sessionId, updatedAt }), updatedAt);
            registerAgentRunContext(sessionId, {
              sessionKey,
              sessionId,
              projectSessionActive: true,
            });
            admitted = true;
          }
        }),
      };
    });
    try {
      await expect(runSessionColdStorageMaintenance({ config })).resolves.toMatchObject({
        detachedSessions: 1,
      });
      expect(admitted).toBe(true);
      expect(loadSessionEntry(scope)).toBeUndefined();
      expect(
        connection
          .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
          .get(sessionKey),
      ).toMatchObject({ current_session_id: sessionId });
    } finally {
      clearAgentRunContext(sessionId);
    }
  });

  it("keeps an acknowledged detachment when a later candidate fails", async () => {
    const { scope, entry } = await createColdCurrentSession();
    const second = { ...scope, sessionId: "detach-second", sessionKey: "agent:main:detach-second" };
    await replaceSessionEntry(second, { sessionId: second.sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(second, [
      { type: "session", id: second.sessionId, version: 3 },
      messageEvent("second-question", null, { role: "user", content: "Second question" }),
    ]);
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: scope.storePath });
    setTranscriptActivity({ agentId: "main", path: scope.storePath }, second.sessionId, 1);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
    setColdArchiveTime({ agentId: "main", path: scope.storePath }, 1);
    await replaceSessionEntry(scope, { ...entry, archivedAt: 1 });
    await replaceSessionEntry(second, {
      sessionId: second.sessionId,
      updatedAt: 1,
      archivedAt: 1,
    });
    let admissions = 0;
    let current = true;
    interceptReclamation((params) => {
      if (params.diagnostics?.kind !== "cold-detach") {
        return params;
      }
      return {
        ...params,
        withWriteAdmission: (run, diagnostics, operation) => {
          admissions += 1;
          if (admissions > 1) {
            current = false;
          }
          return params.withWriteAdmission(run, diagnostics, operation);
        },
      };
    });
    const published: number[] = [];
    await expect(
      runSessionColdStorageMaintenance({
        config: detachmentConfigs(scope.storePath).enabled,
        assertCurrent: () => {
          if (!current) {
            throw new Error("Maintenance authorization revoked");
          }
        },
        onProgress: (progress) => {
          if (progress.detachedSessions !== undefined) {
            published.push(progress.detachedSessions);
          }
        },
      }),
    ).rejects.toThrow("Maintenance authorization revoked");
    expect(published).toContain(1);
    expect(loadSessionEntry(scope)).toBeUndefined();
    expect(loadSessionEntry(second)?.sessionId).toBe(second.sessionId);
  });

  it("detaches an old archived file-backed session only when opted in", async () => {
    const { archivePath, scope, entry, database, descriptor } = await createColdCurrentSession();
    const chunks = readSessionColdChunks(database(), descriptor);
    const metadata = {
      label: "Archives",
      displayName: "Old chat",
      parentSessionKey: "agent:main:parent",
    };
    await replaceSessionEntry(scope, {
      ...entry,
      ...metadata,
      skillsSnapshot: { prompt: "private fixture", skills: [] },
      archivedAt: 1,
    });
    const bytes = await fs.readFile(archivePath);
    const config = maintenanceConfig(scope.storePath);
    await runSessionColdStorageMaintenance({ config });
    expect(loadSessionEntry(scope)?.sessionId).toBe(scope.sessionId);
    const enabled = {
      ...config,
      session: {
        ...config.session,
        maintenance: { mode: "warn" as const, coldStorage: { detachArchivedAfterDays: 1 } },
      },
    };
    expect(await getSessionColdStorageStatus(enabled)).toEqual([
      expect.objectContaining({ detachPreview: { eligible: 1, skipped: 0 } }),
    ]);
    const manifestPath = path.join(
      path.dirname(archivePath),
      detachedSessionManifestName(scope.sessionId),
    );
    expect(await fs.stat(manifestPath).catch((error: unknown) => error)).toMatchObject({
      code: "ENOENT",
    });
    await fs.writeFile(manifestPath, "conflicting manifest");
    await expect(runSessionColdStorageMaintenance({ config: enabled })).resolves.toMatchObject({
      detachedSessions: 0,
      detachError: expect.stringContaining("Archived session detachment failed"),
    });
    expect(loadSessionEntry(scope)?.sessionId).toBe(scope.sessionId);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    await fs.unlink(manifestPath);
    await expect(runSessionColdStorageMaintenance({ config: enabled })).resolves.toMatchObject({
      detachedSessions: 1,
    });
    expect(loadSessionEntry(scope)).toBeUndefined();
    expect(await loadTranscriptEvents(scope)).toEqual([]);
    expect(database().prepare("SELECT session_id FROM session_windows").all()).toEqual([]);
    expect(database().prepare("SELECT session_id FROM session_transcript_fts_rows").all()).toEqual(
      [],
    );
    expect(database().prepare("SELECT session_id FROM session_transcript_archives").all()).toEqual(
      [],
    );
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    const manifests = (await fs.readdir(path.dirname(archivePath))).filter((name) =>
      name.endsWith(".json"),
    );
    expect(manifests).toHaveLength(1);
    const manifest = JSON.parse(
      await fs.readFile(path.join(path.dirname(archivePath), manifests[0]!), "utf8"),
    );
    expect(manifest).toEqual({
      version: 1,
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      sessionId: scope.sessionId,
      archivedAt: 1,
      lastActivityAt: 1,
      ...metadata,
      windows: [
        {
          sessionId: scope.sessionId,
          coldArchivedAt: 1,
          chunks: [
            {
              sha256: descriptor.archive_sha256,
              firstSeq: expect.any(Number),
              lastSeq: descriptor.last_seq,
            },
          ],
        },
      ],
    });
    runOpenClawAgentWriteTransaction(
      (db) => retainSessionColdFilesForReset(db, descriptor, chunks),
      { agentId: scope.agentId, path: scope.storePath },
    );
    expect(previewSessionStoreReset(scope).artifactPaths).toEqual([]);
    await runSessionColdStorageMaintenance({ config: enabled });
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    const manifestBytes = await fs.readFile(manifestPath);
    await fs.unlink(manifestPath);
    const read = nativeFs.readFileSync;
    let archiveReads = 0;
    const lateManifest = vi
      .spyOn(nativeFs, "readFileSync")
      .mockImplementation((...args: Parameters<typeof read>) => {
        const result = read(...args);
        if (args[0] === archivePath && ++archiveReads === 3) {
          nativeFs.writeFileSync(manifestPath, manifestBytes);
        }
        return result;
      });
    try {
      await resetSessionStore(scope);
    } finally {
      lateManifest.mockRestore();
    }
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    expect(await fs.readFile(manifestPath)).toEqual(manifestBytes);
  });

  it.each(["recent activity", "recent cold archiving"] as const)(
    "keeps an old archived chat with %s",
    async (cause) => {
      const { scope, entry } = await createColdCurrentSession();
      if (cause === "recent cold archiving") {
        setColdArchiveTime({ agentId: scope.agentId, path: scope.storePath }, Date.now());
      }
      await replaceSessionEntry(scope, {
        ...entry,
        archivedAt: 1,
        ...(cause === "recent activity" && { lastActivityAt: Date.now() }),
      });
      await expectDetachmentSkipped(detachmentConfigs(scope.storePath).enabled);
      expect(loadSessionEntry(scope)?.sessionId).toBe(scope.sessionId);
    },
  );

  it("keeps pending transport delivery custody when detaching old archived sessions", async () => {
    const { scope, entry } = await createColdCurrentSession();
    const pendingFinalDelivery: NonNullable<SessionEntry["pendingFinalDelivery"]> = {
      kind: "transport-only",
      createdAt: 1,
      intentId: "detach-intent",
      deliveries: [{ id: "detach-delivery", state: "prepared" }],
    };
    await replaceSessionEntry(scope, { ...entry, archivedAt: 1, pendingFinalDelivery });
    await expectDetachmentSkipped(detachmentConfigs(scope.storePath).enabled);
    expect(loadSessionEntry(scope)?.pendingFinalDelivery).toEqual(pendingFinalDelivery);
  });

  it("keeps a personally pinned archived transcript in the live catalog", async () => {
    const { scope, entry } = await createColdCurrentSession();
    await replaceSessionEntry(scope, { ...entry, archivedAt: 1 });
    const { config, enabled } = detachmentConfigs(scope.storePath);
    await expect(runSessionColdStorageMaintenance({ config })).resolves.toMatchObject({
      archivedTranscripts: 0,
    });
    const stateDir = tempDirs.make("openclaw-detach-pins-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      try {
        const profile = ensureProfileForEmail("pin@example.test");
        await expect(
          setCanonicalUserPreferences(profile.id, {
            [UI_RAIL_SHORTCUTS_PREFERENCE_KEY]: ["session-rail:" + scope.sessionKey],
          }),
        ).resolves.toMatchObject({ ok: true });
        await expectDetachmentSkipped(enabled);
        expect(loadSessionEntry(scope)?.sessionId).toBe(scope.sessionId);
      } finally {
        await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath());
      }
    });
  });

  it("deletes a cold stub without adding transcript bytes back to SQLite", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath, scope, target } = fixture;
    const archiveBytes = () =>
      fixture
        .database()
        .prepare("SELECT sum(length(archive_blob)) AS bytes FROM session_transcript_archives")
        .get();
    const bytes = await fs.readFile(archivePath);
    const before = archiveBytes();
    const searchRows = () =>
      fixture
        .database()
        .prepare("SELECT session_id FROM session_transcript_fts_rows WHERE session_id = ?")
        .all(scope.sessionId);
    expect(searchRows()).not.toEqual([]);
    const result = await deleteSessionEntryLifecycle({ ...scope, target, archiveTranscript: true });
    expect(result.deleted).toBe(true);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
    expect(searchRows()).toEqual([]);
    expect(coldDescriptor(fixture)).toBeUndefined();
    expect(fixture.database().prepare("SELECT session_id FROM transcript_events").all()).toEqual(
      [],
    );
    expect(archiveBytes()).toEqual(before);
    expect(result.archivedTranscripts).toEqual([]);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    expect(
      (await fs.readdir(path.dirname(scope.storePath))).filter((name) =>
        name.includes(".deleted."),
      ),
    ).toEqual([]);
  });

  function purgeSession(
    { scope, target }: Fixture,
    options: { deleteTranscriptWithoutArchive?: true; expectedSessionId?: string } = {},
  ) {
    return deleteSessionEntryLifecycle({
      ...scope,
      target,
      archiveTranscript: false,
      reclaimColdWithoutArchive: true,
      expectedSessionId: scope.sessionId,
      ...options,
    });
  }

  it("purges a hot successor without losing the earlier file-backed window", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath, descriptor, scope } = fixture;
    const bytes = await fs.readFile(archivePath);
    const hot = { ...scope, sessionId: "hot-purge-successor" };
    await replaceSessionEntry(hot, { sessionId: hot.sessionId, updatedAt: Date.now() });
    await replaceTranscriptEvents(hot, [
      { type: "session", id: hot.sessionId, version: 3 },
      messageEvent("hot", null, { role: "user", content: "discard this hot history" }),
    ]);
    const purge = () =>
      purgeSession(fixture, {
        deleteTranscriptWithoutArchive: true,
        expectedSessionId: hot.sessionId,
      });
    const directory = path.dirname(archivePath);
    const manifestPath = path.join(directory, detachedSessionManifestName(hot.sessionId));
    await fs.writeFile(manifestPath, "conflicting manifest");
    const before = fixture.snapshot();
    await expect(purge()).rejects.toThrow(/archive|manifest/i);
    expect(fixture.snapshot()).toEqual(before);
    await fs.unlink(manifestPath);
    await expect(purge()).resolves.toMatchObject({ deleted: true, archivedTranscripts: [] });
    const manifestBytes = await fs.readFile(manifestPath);
    expect(JSON.parse(manifestBytes.toString())).toMatchObject({
      sessionId: hot.sessionId,
      windows: [{ sessionId: scope.sessionId, chunks: [{ sha256: descriptor.archive_sha256 }] }],
    });
    expect(loadSessionEntry(hot)).toBeUndefined();
    expect(loadTranscriptEventsSync(hot)).toEqual([]);
    expect(coldDescriptor(fixture)).toBeUndefined();
    expect(
      fixture.database().prepare("SELECT session_id FROM session_transcript_archives").all(),
    ).toEqual([]);
    expect(
      (await fs.readdir(path.dirname(scope.storePath))).filter((name) =>
        name.includes(".deleted."),
      ),
    ).toEqual([]);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
    await resetSessionStore(scope);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    expect(await fs.readFile(manifestPath)).toEqual(manifestBytes);
  });

  it("refuses purge without reclaiming rows when the cold bytes cannot be verified", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath } = fixture;
    await fs.writeFile(archivePath, "corrupt cold file");
    const before = fixture.snapshot();
    await expect(purgeSession(fixture)).rejects.toThrow(/cold|archive/i);
    expect(fixture.snapshot()).toEqual(before);
    expect(await fs.readFile(archivePath, "utf8")).toBe("corrupt cold file");
  });

  it("keeps a shared digest while an embedded sibling is between file verification and commit", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath, scope, original } = fixture;
    const peerPath = path.join(path.dirname(scope.storePath), "peer.sqlite");
    await createVerifiedSqliteSnapshot({ sourcePath: scope.storePath, targetPath: peerPath });
    {
      using peer = new DatabaseSync(peerPath);
      await embedSessionColdArchivesInSnapshotInWorker({
        database: peer,
        sourceStorePath: scope.storePath,
      });
    }
    const before = await fs.readFile(archivePath);
    const prepared = createDeferredCore();
    const commit = createDeferredCore();
    const prepare = archiveWorkers.prepareSqliteColdArchiveBatch;
    vi.spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch").mockImplementation(
      async (...args) => {
        const result = await prepare(...args);
        if (result.some((batch) => batch.externalizations.length > 0)) {
          prepared.resolve();
          await commit.promise;
        }
        return result;
      },
    );
    const publication = runSessionColdStorageMaintenance({ config: maintenanceConfig(peerPath) });
    try {
      await awaitGateBeforeSettlement(
        prepared.promise,
        publication,
        "sibling cold archive verification",
      );
      await expect(purgeSession(fixture)).resolves.toMatchObject({
        deleted: true,
        archivedTranscripts: [],
      });
      await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
      expect(await fs.readFile(archivePath)).toEqual(before);
    } finally {
      commit.resolve();
      await publication;
    }
    expect(await publication).toMatchObject({ externalizedTranscripts: 1 });
    expect(await loadTranscriptEvents({ ...scope, storePath: peerPath })).toEqual(original);
  });

  it("does not reattribute custody of a previously restored file during purge", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath, scope, original } = fixture;
    const bytes = await fs.readFile(archivePath);
    await restoreSessionColdTranscript(scope);
    expect(coldDescriptor(fixture)).toBeUndefined();
    expect(loadTranscriptEventsSync(scope)).toEqual(original);
    expect(previewSessionStoreReset(scope).artifactPaths).toContain(archivePath);

    await expect(
      purgeSession(fixture, { deleteTranscriptWithoutArchive: true }),
    ).resolves.toMatchObject({ deleted: true, archivedTranscripts: [] });
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    expect(previewSessionStoreReset(scope).artifactPaths).toContain(archivePath);
  });

  it("does not drain legacy queued purge custody during cold maintenance", async () => {
    const { archivePath, scope, database } = await createColdCurrentSession();
    const bytes = await fs.readFile(archivePath);
    await restoreSessionColdTranscript(scope);
    database()
      .prepare(
        "UPDATE cache_entries SET scope = 'session-purge-cold-files' WHERE scope = 'session-reset-cold-files'",
      )
      .run();
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(scope.storePath) });
    expect(previewSessionStoreReset(scope).artifactPaths).not.toContain(archivePath);
    await resetSessionStore(scope);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
  });

  it("deletes without reading cold payloads and keeps their scoped reset custody", async () => {
    const fixture = await createColdCurrentSession();
    const { archivePath, scope, target } = fixture;
    const remove = () => deleteSessionEntryLifecycle({ ...scope, target, archiveTranscript: true });
    const bytes = await fs.readFile(archivePath);
    const liveBackup = path.join(tempDirs.make("cold-reset-backup-"), "live.sqlite");
    await createVerifiedSqliteSnapshot({ sourcePath: scope.storePath, targetPath: liveBackup });
    await fs.writeFile(archivePath, "corrupt");
    await expect(remove()).resolves.toMatchObject({ deleted: true });
    expect(await fs.readFile(archivePath, "utf8")).toBe("corrupt");
    await fs.writeFile(archivePath, bytes);
    expect(coldDescriptor(fixture)).toBeUndefined();
    const restored = {
      ...scope,
      storePath: path.join(path.dirname(scope.storePath), "restored.sqlite"),
    };
    await createVerifiedSqliteSnapshot({
      sourcePath: scope.storePath,
      targetPath: restored.storePath,
    });
    await resetSessionStore(restored);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    expect(previewSessionStoreReset(scope).artifactPaths).toEqual([archivePath]);
    const peer = {
      ...scope,
      storePath: path.join(path.dirname(scope.storePath), "live-peer.sqlite"),
    };
    await fs.copyFile(liveBackup, peer.storePath);
    expect(previewSessionStoreReset(scope).artifactPaths).toEqual([]);
    expect(
      previewSessionStoreReset(peer, { previouslyReset: [scope.storePath] }).artifactPaths,
    ).toEqual([archivePath]);
    await resetSessionStore(scope);
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    const damaged = path.join(path.dirname(peer.storePath), "truncated.sqlite");
    await fs.writeFile(damaged, "SQLite format 3\0");
    await expect(resetSessionStore(peer)).rejects.toThrow("Cold files were kept for retry");
    expect(loadSessionEntry(peer)).toBeUndefined();
    expect(await fs.readFile(archivePath)).toEqual(bytes);
    await fs.unlink(damaged);
    const unlink = nativeFs.unlinkSync;
    const failure = vi.spyOn(nativeFs, "unlinkSync").mockImplementation((file) => {
      if (file === archivePath) {
        throw new Error("synthetic unlink failure");
      }
      unlink(file);
    });
    await expect(resetSessionStore(peer)).rejects.toThrow("archive cleanup is incomplete");
    failure.mockRestore();
    expect(previewSessionStoreReset(peer).artifactPaths).toEqual([archivePath]);
    const sync = vi.spyOn(directoryDurability, "syncDirectoryIfSupported");
    sync.mockRejectedValueOnce(new Error("directory sync failed"));
    await expect(resetSessionStore(peer)).rejects.toThrow("directory sync failed");
    await expect(fs.stat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.writeFile(archivePath, bytes);
    await resetSessionStore(peer);
    sync.mockRestore();
    await expect(fs.stat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses synchronous writes to cold current history without mutating or restoring it", async () => {
    const fixture = await createColdCurrentSession();
    const { scope, original, archivePath } = fixture;
    const snapshot = () => ({
      rows: fixture.snapshot(),
      search: fixture
        .database()
        .prepare("SELECT * FROM session_transcript_fts ORDER BY message_id")
        .all(),
    });
    const archiveBytes = await fs.readFile(archivePath);
    const before = snapshot();
    expect(
      fixture.database().prepare("SELECT current_session_id FROM session_nodes").all(),
    ).toEqual([{ current_session_id: scope.sessionId }]);
    const event = { type: "custom", id: "sync-custom", customType: "sync-write", data: {} };
    const message = { role: "user", content: "A new synchronous message", timestamp: 20 };
    const mutations = {
      "append event": () => appendTranscriptEventSync(scope, event),
      "append event snapshot": () => appendTranscriptEventSnapshotSync(scope, event),
      "append message": () => appendMessage(scope, { message, eventId: "sync-message" }),
      "append message snapshot": () =>
        appendTranscriptMessageSnapshotSync(scope, { message, eventId: "sync-message-snapshot" }),
      "replace transcript": () => replaceTranscriptEventsSync(scope, [event]),
      "replace full suffix": () => replaceSuffix(scope, original, original.slice(0, 1)),
      "replace incremental suffix": () =>
        replaceSuffix(scope, original.slice(1), [], 1, undefined, undefined, true),
    };
    for (const [name, run] of Object.entries(mutations)) {
      expect(run, name).toThrow(expect.objectContaining({ code: "TRANSCRIPT_COLD" }));
      expect(snapshot(), name).toEqual(before);
      expect(await fs.readFile(archivePath), name).toEqual(archiveBytes);
    }
  });

  it("restores and compacts with ID-selected authority without search preparation", async () => {
    const fixture = await createColdCurrentSession();
    const current = await captureSessionEntryCurrentCheckAsyncInternal(fixture.scope);
    try {
      await expect(createCompactAuthority(fixture).trim(current.source)).resolves.toEqual({
        compacted: true,
        kept: 3,
      });
      expect(coldDescriptor(fixture)).toBeUndefined();
      expect(loadTranscriptEventsSync(fixture.scope)).toHaveLength(3);
    } finally {
      current.release();
    }
  });

  it("refuses a denied manual compaction through SQL-free host preflight without restoring rows", async () => {
    const fixture = await createColdCurrentSession();
    const before = fixture.snapshot();
    const authority = createCompactAuthority(fixture, true);
    const sql = observeHostDataSql();
    try {
      await expect(authority.trim()).rejects.toThrow("Compaction source authority revoked");
      expect(sql.queries).toEqual([]);
    } finally {
      sql.restore();
    }
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rechecks host authority after preparing a manual compaction source", async () => {
    const fixture = await createColdCurrentSession();
    const before = fixture.snapshot();
    const authority = createCompactAuthority(fixture);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const prepare = authority.source.prepareSessionSource!;
    authority.source.prepareSessionSource = async () => {
      const prepared = await prepare();
      entered.resolve();
      await release.promise;
      return prepared;
    };
    const pending = authority.trim();
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Compaction skipped source preparation",
      );
      authority.revoke();
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
    await expect(pending).rejects.toThrow("Compaction source authority revoked");
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    ["before restoration read", 0, false],
    ["after host assertion", 0, false],
    ["after host assertion", 1, false],
    ["after host assertion", 0, true],
  ] as const)(
    "checks conversation alternatives %s (revoked=%s, both active=%s)",
    async (boundary, revoked, bothActive) => {
      const fixture = await createColdCurrentSession();
      const foreign = boundary === "after host assertion";
      const sourceScope = {
        ...fixture.scope,
        storePath: foreign
          ? path.join(path.dirname(fixture.scope.storePath), "source.sqlite")
          : fixture.scope.storePath,
      };
      if (foreign) {
        stores.push(sourceScope.storePath);
        await replaceSessionEntry(sourceScope, fixture.entry);
      }
      const sourceOptions = { agentId: sourceScope.agentId, path: sourceScope.storePath };
      const conversations = ["active", "inactive"].map((peerId) => {
        const identity = buildConversationIdentity({
          channel: "reef",
          accountId: "default",
          kind: "direct",
          peerId,
          deliveryTarget: peerId,
        });
        if (!identity) {
          throw new Error("Expected a valid compaction conversation");
        }
        return identity;
      });
      const preparedConversations = conversations.map((identity) => ({
        identity,
        encoded: prepareConversationIdentities([identity]),
      }));
      runOpenClawAgentWriteTransaction((database) => {
        for (const { identity, encoded } of preparedConversations) {
          upsertConversationIdentities(database, encoded, 1);
          linkSessionConversation({
            database,
            sessionId: sourceScope.sessionId,
            conversation: { identity, role: "participant" },
            updatedAt: 1,
          });
        }
      }, sourceOptions);
      const current = await captureSessionEntryCurrentCheckAsyncInternal({
        ...sourceScope,
        alternatives: conversations.map((identity, index) => ({
          conversations: [{ ...identity, sessionKey: sourceScope.sessionKey }],
          isActive: () => index === 0 || bothActive,
        })),
        errorMessage: "Compaction conversation authority revoked",
      });
      const source: SessionSourceAssertion = current.source;
      let before = fixture.snapshot();
      const archiveBefore = await fs.readFile(fixture.archivePath);
      let changed = false;
      let inCommitGrant = false;
      const revokeBinding = () => {
        runOpenClawAgentWriteTransaction((database) => {
          linkSessionConversation({
            database,
            sessionId: sourceScope.sessionId,
            conversation: { identity: conversations[revoked]!, role: "related" },
            updatedAt: 2,
          });
        }, sourceOptions);
        changed = true;
      };
      if (foreign) {
        const prepare = source.prepareSessionSource!;
        source.prepareSessionSource = async () => {
          const prepared = await prepare();
          return {
            ...prepared,
            assertPreparedCurrent() {
              (prepared.assertPreparedCurrent ?? prepared.assertCurrent)();
              if (inCommitGrant && !changed) {
                revokeBinding();
              }
            },
          };
        };
      }
      interceptReclamation((params) => ({
        ...params,
        withWriteAdmission: beforeWorkerWrite(params, (refusal) => {
          if (!refusal && !foreign && !changed) {
            revokeBinding();
          }
        }),
        onCommitRequest: (...args) => {
          before = fixture.snapshot();
          inCommitGrant = true;
          try {
            params.onCommitRequest(...args);
          } finally {
            inCommitGrant = false;
          }
        },
      }));
      const compact = createCompactAuthority(fixture).trim(source);
      const survives = revoked === 1 || bothActive;
      if (survives) {
        await expect(compact).resolves.toEqual({ compacted: true, kept: 3 });
      } else {
        await expect(compact).rejects.toThrow("Compaction conversation authority revoked");
      }
      expect(changed).toBe(true);
      expect(
        resolveCurrentConversationSession(sourceScope, conversations[revoked]!.conversationRef),
      ).toBeUndefined();
      expect(
        resolveCurrentConversationSession(sourceScope, conversations[1 - revoked]!.conversationRef),
      ).toEqual({
        sessionKey: sourceScope.sessionKey,
        sessionId: sourceScope.sessionId,
      });
      if (survives) {
        expect(coldDescriptor(fixture)).toBeUndefined();
        expect(loadTranscriptEventsSync(fixture.scope).slice(1)).toMatchObject([
          { id: "alternate" },
          { id: "selection" },
        ]);
        return;
      }
      expect(coldDescriptor(fixture)).toEqual(fixture.descriptor);
      expect(fixture.snapshot()).toEqual(before);
      expect(await fs.readFile(fixture.archivePath)).toEqual(archiveBefore);
    },
  );

  it.each(["source", "lifecycle", "missing lifecycle"] as const)(
    "rechecks %s rows after cold restoration waits for write admission",
    async (change) => {
      const fixture = await createColdCurrentSession();
      if (change === "missing lifecycle") {
        replaceSessionEntrySync(fixture.scope, {
          sessionId: fixture.entry.sessionId,
          updatedAt: fixture.entry.updatedAt,
        });
        expect(loadSessionEntry(fixture.scope)?.lifecycleRevision).toBeUndefined();
      }
      const authority = createCompactAuthority(
        fixture,
        false,
        change === "missing lifecycle" ? {} : fixture.entry,
      );
      let before = fixture.snapshot();
      let changed = false;
      interceptReclamation((params) => ({
        ...params,
        withWriteAdmission: beforeWorkerWrite(params, (refusal) => {
          if (!refusal) {
            replaceSessionEntrySync(fixture.scope, {
              ...fixture.entry,
              ...(change === "source"
                ? { label: "revoked grant" }
                : { lifecycleRevision: "successor" }),
            });
            changed = true;
            before = fixture.snapshot();
          }
        }),
      }));
      await expect(authority.trim()).rejects.toThrow(
        change === "source"
          ? "Compaction source authority revoked"
          : /Session changed before cold transcript restoration/,
      );
      expect(changed).toBe(true);
      expect(fixture.snapshot()).toEqual(before);
    },
  );

  it("rolls back hot publication when prepared authority is revoked at commit", async () => {
    const fixture = await createColdCurrentSession();
    let before = fixture.snapshot();
    const authority = createCompactAuthority(fixture);
    const commit = observeCommit(() => {
      before = fixture.snapshot();
      authority.revoke();
    });
    await expect(authority.trim()).rejects.toThrow("Compaction source authority revoked");
    expect(commit.requested).toBe(true);
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each(["foreign row", "alias path"])(
    "rolls back hot publication when a %s changes at the commit grant",
    async (change) => {
      const fixture = await createColdCurrentSession();
      let before = fixture.snapshot();
      const archiveBefore = await fs.readFile(fixture.archivePath);
      const sourceScope = {
        ...fixture.scope,
        storePath: path.join(tempDirs.make("openclaw-compact-source-"), "openclaw-agent.sqlite"),
      };
      stores.push(sourceScope.storePath);
      const sourceEntry = fixture.entry;
      if (change === "alias path") {
        symlinkSync(fixture.scope.storePath, sourceScope.storePath);
      } else {
        await replaceSessionEntry(sourceScope, sourceEntry);
      }
      const foreign = createCompactAuthority({ scope: sourceScope, entry: sourceEntry });
      let changed = false;
      interceptReclamation((params) => ({
        ...params,
        onCommitRequest: () => {
          before = fixture.snapshot();
          if (change === "alias path") {
            unlinkSync(sourceScope.storePath);
            symlinkSync(seed!.snapshotPath, sourceScope.storePath);
          } else {
            replaceSessionEntrySync(sourceScope, { ...sourceEntry, label: "revoked grant" });
          }
          changed = true;
          params.onCommitRequest();
        },
      }));
      await expect(createCompactAuthority(fixture).trim(foreign.source)).rejects.toThrow(
        "Compaction source authority revoked",
      );
      expect(changed).toBe(true);
      expect(fixture.snapshot()).toEqual(before);
      expect(await fs.readFile(fixture.archivePath)).toEqual(archiveBefore);
    },
  );

  it("restores and trims cold history with prepared authority", async () => {
    const fixture = await createColdCurrentSession();
    const authority = createCompactAuthority(fixture);
    await expect(authority.trim()).resolves.toEqual({ compacted: true, kept: 3 });
    expect(coldDescriptor(fixture)).toBeUndefined();
    expect(loadTranscriptEventsSync(fixture.scope)).toEqual([
      fixture.original[0],
      {
        type: "message",
        id: "alternate",
        parentId: null,
        message: { role: "assistant", content: "Alternate answer" },
      },
      {
        type: "leaf",
        id: "selection",
        parentId: "alternate",
        targetId: null,
        appendParentId: null,
      },
    ]);
  });

  it.each(actions)("preserves exact history through %s", async (action) => {
    const fixture = await createColdCurrentSession();
    const result = await runAction(action, fixture);
    if (action === "parent decision") {
      expect(result).toMatchObject({ status: "fork" });
      expect(coldDescriptor(fixture)).toEqual(fixture.descriptor);
      expect(await loadTranscriptEvents(fixture.scope)).toEqual(fixture.original);
      return;
    }
    if (action === "reset" || action === "batched reset") {
      expect(result).toMatchObject({ sessionId: "reset-next" });
    } else if (action === "fork" || action === "rewind") {
      expect(result).toMatchObject({ status: "created", editorText: "Question" });
    } else if (action === "branch list") {
      expect(result).toMatchObject({
        status: "ok",
        branches: expect.arrayContaining([
          expect.objectContaining({ leafEntryId: "answer", active: true }),
          expect.objectContaining({ leafEntryId: "alternate", active: false }),
        ]),
      });
    } else {
      expect(result).toMatchObject({
        status: action === "parent entry fork" ? "forked" : "created",
      });
    }
    expect(coldDescriptor(fixture)).toBeUndefined();
    expect(loadTranscriptEventsSync(fixture.scope).slice(0, fixture.original.length)).toEqual(
      fixture.original,
    );
  });

  it("keeps an existing child skip independent of a missing parent archive", async () => {
    const fixture = await createColdCurrentSession();
    const childKey = "agent:main:existing-child";
    const childEntry = { sessionId: "existing-child", updatedAt: 2 };
    await applySessionEntryOperation(
      { ...fixture.scope, sessionKey: childKey },
      { kind: "fields", patch: childEntry },
      { fallbackEntry: childEntry, replaceEntry: true, skipMaintenance: true },
    );
    await fs.unlink(fixture.archivePath);
    const before = fixture.snapshot();
    await expect(
      forkSessionEntryFromParentTargetWithPatch(
        {
          agentId: fixture.scope.agentId,
          storePath: fixture.scope.storePath,
          parentTarget: fixture.target,
          sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
        },
        { skipExisting: true },
      ),
    ).resolves.toMatchObject({
      status: "skipped",
      reason: "existing-entry",
      sessionEntry: { sessionId: "existing-child" },
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each(actions.filter((action) => !["rewind", "branch switch", "parent fork"].includes(action)))(
    "refuses %s without changing state when its archive is missing",
    async (action) => {
      const fixture = await createColdCurrentSession();
      const before = fixture.snapshot();
      await fs.unlink(fixture.archivePath);
      if (action === "branch list") {
        await expect(runAction(action, fixture)).resolves.toEqual({ status: "failed" });
      } else {
        await expect(runAction(action, fixture)).rejects.toThrow();
      }
      expect(fixture.snapshot()).toEqual(before);
      expect(coldDescriptor(fixture)).toEqual(fixture.descriptor);
    },
  );
});
