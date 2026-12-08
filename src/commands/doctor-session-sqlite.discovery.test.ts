import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { deleteSessionEntryLifecycle } from "../config/sessions/session-accessor.js";
import { loadExactSessionEntry as loadEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { importSqliteSessionRows } from "../config/sessions/session-accessor.sqlite-import.test-support.js";
import { searchSessionTranscriptsReadOnlySync as searchTranscripts } from "../config/sessions/session-transcript-search.worker.js";
import {
  readMigrationArtifactIdentity,
  moveMigrationArtifact,
} from "../infra/session-sqlite-migration-artifact.js";
import {
  createSessionSqliteMigrationRun,
  readSessionSqliteMigrationManifest as readManifest,
  recordPlannedMigrationMoves,
  recordCompletedMigrationMoves,
  updateMigrationManifestTarget,
  writeSessionSqliteMigrationManifest,
  type SessionSqliteMigrationMove,
} from "../infra/session-sqlite-migration-manifest.js";
import * as migrationRun from "../infra/session-sqlite-migration-manifest.js";
import { resolveTargetSqlitePath } from "../infra/session-sqlite-migration-readers.js";
import { closeOpenClawAgentDatabasesForTest as closeAgentHandles } from "../state/openclaw-agent-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { collectRecoveryInventory } from "./doctor-session-sqlite-recovery-inventory.js";
import { restoreSessionSqliteMigrationRun } from "./doctor-session-sqlite-restore.js";
import {
  archivedSource,
  jsonl,
  messageEvent,
} from "./doctor-session-sqlite.fixtures.test-support.js";
import { runDoctorSessionSqlite } from "./doctor-session-sqlite.js";
import { expectFiles } from "./doctor-session-sqlite.publication-spies.test-support.js";

type MigrationTarget = Parameters<typeof createSessionSqliteMigrationRun>[1][number];
type MigrationRun = ReturnType<typeof createSessionSqliteMigrationRun>;
type DoctorReport = Awaited<ReturnType<typeof runDoctorSessionSqlite>>;
const noImports = { importedEntries: 0, importedTranscriptEvents: 0 };
const issues = (report: DoctorReport) => report.targets.flatMap((target) => target.issues);
function expectBytes(files: Iterable<readonly [string, string]>) {
  for (const [file, bytes] of files) {
    expectFiles(bytes, file);
  }
}
function writeJson(file: string, data: unknown) {
  fs.writeFileSync(file, JSON.stringify(data));
}
function discoveryState(state: OpenClawTestState) {
  fs.mkdirSync(state.sessionsDir(), { recursive: true });
  const sessions = fs.realpathSync(state.sessionsDir());
  const store = path.join(sessions, "sessions.json");
  const scope = { agentId: "main", env: state.env };
  return {
    sessions,
    store,
    target: {
      agentId: "main",
      storePath: store,
      sqlitePath: resolveTargetSqlitePath({ agentId: "main", storePath: store }, state.env),
    },
    archiveDir: path.join(path.dirname(sessions), "session-sqlite-import-archive"),
    scope,
    search: (query: string) => searchTranscripts({ ...scope, query }).hits,
    writeTranscript: (name: string, id: string, phrase: string) =>
      fs.writeFileSync(path.join(sessions, name), transcript(id, phrase)),
    entry: (sessionKey: string) => loadEntry({ ...scope, sessionKey, storePath: store }),
    run: (mode: Parameters<typeof runDoctorSessionSqlite>[0]["mode"]) =>
      runDoctorSessionSqlite({ mode, store, env: state.env }),
  };
}
async function retainSources(
  state: OpenClawTestState,
  sources: string[],
  { version, remounted = false }: { version?: string; remounted?: boolean } = {},
) {
  const { store, target, archiveDir } = discoveryState(state);
  fs.mkdirSync(archiveDir, { recursive: true });
  const old = createSessionSqliteMigrationRun(state.env, [target]);
  if (version) {
    Object.assign(old.manifest, { openClawVersion: version, manifestVersion: 3 });
  }
  const originals = new Map<string, string>();
  for (const source of sources) {
    const archive = path.join(
      archiveDir,
      `${source === store ? "legacy-store" : "archive-tier"}.${path.basename(source)}.imported-1`,
    );
    originals.set(archive, fs.readFileSync(source, "utf8"));
    await publishArchive(old, target, source, archive, {
      kind: source === store ? "legacy-store" : "unreferenced-jsonl",
      imported: Boolean(version) && source === store,
      remounted,
    });
  }
  completeRun(old, target);
  return originals;
}
async function publishArchive(
  run: MigrationRun,
  target: MigrationTarget,
  sourcePath: string,
  archivePath: string,
  options: {
    kind?: SessionSqliteMigrationMove["kind"];
    imported?: boolean;
    remounted?: boolean;
  } = {},
): Promise<SessionSqliteMigrationMove> {
  const { kind = "unreferenced-jsonl", imported = false, remounted = false } = options;
  const move: SessionSqliteMigrationMove = {
    kind,
    sourcePath,
    archivePath,
    artifact: {
      identity: readMigrationArtifactIdentity(sourcePath),
      classification: imported ? "imported" : "protected",
      reason: imported ? "verified-index-import" : "unreferenced-history",
      dependencies: [],
      disposal: { state: "retained" },
    },
  };
  recordPlannedMigrationMoves(run, target, [move]);
  await moveMigrationArtifact(sourcePath, archivePath, move.artifact!.identity);
  // Publish against the live device, then model the retained receipt's pre-remount identity.
  if (remounted) {
    move.artifact!.identity.dev = String(BigInt(move.artifact!.identity.dev) + 1n);
  }
  recordCompletedMigrationMoves(run, target, [move]);
  return move;
}
function completeRun(run: MigrationRun, target: MigrationTarget) {
  updateMigrationManifestTarget(run, target, [], { validationBeforeArchive: "passed" });
  run.manifest.completedAt = new Date().toISOString();
  writeSessionSqliteMigrationManifest(run);
}

function transcript(id: string, phrase: string) {
  return jsonl({ type: "session", id, version: 3 }, messageEvent(`${id}-user`, "user", phrase));
}

it("retains growing duplicate archives and the restore refusal without leaking its descriptor", () =>
  withOpenClawTestState({ label: "doctor-restore-growing-archive" }, async (state) => {
    const { sessions, target, archiveDir } = discoveryState(state);
    fs.mkdirSync(archiveDir);
    const sourcePath = path.join(sessions, "session.jsonl");
    const archivePath = path.join(archiveDir, "session.jsonl.imported-1");
    const duplicatePath = `${archivePath}.duplicate`;
    const original = transcript("session", "x".repeat(128 * 1024));
    fs.writeFileSync(archivePath, original);
    fs.copyFileSync(archivePath, duplicatePath);
    const run = createSessionSqliteMigrationRun(state.env, [target]);
    recordPlannedMigrationMoves(run, target, [
      { kind: "transcript", sourcePath, archivePath },
      { kind: "transcript", sourcePath, archivePath: duplicatePath },
    ]);
    const identity = fs.statSync(archivePath);
    const read = fs.readSync;
    let descriptor: number | undefined;
    using reads = vi.spyOn(fs, "readSync");
    reads.mockImplementation((...args: Parameters<typeof read>) => {
      const [fd] = args;
      const opened = fs.fstatSync(fd);
      if (descriptor === undefined && opened.dev === identity.dev && opened.ino === identity.ino) {
        descriptor = fd;
        fs.appendFileSync(archivePath, "\n");
      }
      return read(...args);
    });
    const report = await restoreSessionSqliteMigrationRun({
      env: state.env,
      manifestPath: run.manifestPath,
      trustedTargets: [target],
    });
    reads.mockRestore();
    expect(descriptor).toBeTypeOf("number");
    expect(() => fs.fstatSync(descriptor!)).toThrow(expect.objectContaining({ code: "EBADF" }));
    expect(report.conflicts).toContainEqual({
      sourcePath,
      archivePath,
      reason: "archive changed while it was inspected; refusing restore",
    });
    expect(report.restoredFiles).toEqual([]);
    expect(fs.existsSync(sourcePath)).toBe(false);
    expectFiles(`${original}\n`, archivePath);
    expectFiles(original, duplicatePath);
    const recorded = readManifest(run.manifestPath);
    expect(recorded?.restore?.consumedArchives ?? []).not.toContain(archivePath);
    expect(recorded?.restore?.restoredFiles).toEqual([]);
  }));

it("admits transcript-only retired agents through the public selector", () =>
  withOpenClawTestState({ label: "doctor-transcript-only" }, async (state) => {
    const run = (mode: Parameters<typeof runDoctorSessionSqlite>[0]["mode"]) =>
      runDoctorSessionSqlite({ mode, agent: "retired", cfg: {}, env: state.env });
    const sessions = state.sessionsDir("retired");
    fs.mkdirSync(sessions, { recursive: true });
    const store = path.join(sessions, "sessions.json");
    const id = "77777777-7777-4777-8777-777777777777";
    const source = path.join(sessions, `${id}.jsonl`);
    const bytes = transcript(id, "retiredhistoryneedle");
    fs.writeFileSync(source, bytes);
    const sqlitePath = resolveTargetSqlitePath({ agentId: "retired", storePath: store }, state.env);
    expect(fs.existsSync(store)).toBe(false);
    expect(fs.existsSync(sqlitePath)).toBe(false);
    for (const mode of ["dry-run", "validate"] as const) {
      const report = await run(mode);
      expect(report.targets).toMatchObject([{ agentId: "retired", legacyEntries: 1 }]);
      expect(fs.existsSync(sqlitePath)).toBe(false);
      expectFiles(bytes, source);
    }
    const report = await run("import");
    expect(report.totals.importedEntries).toBe(1);
    expect(issues(report)).toEqual([]);
    closeAgentHandles();
    expect(
      searchTranscripts({ agentId: "retired", env: state.env, query: "retiredhistoryneedle" }).hits,
    ).toMatchObject([{ sessionId: id }]);
    const archived = report.targets.flatMap((target) => target.archivedTranscriptFiles);
    expect(archived).toHaveLength(1);
    expectFiles(bytes, archived[0]!);
    expect((await run("import")).totals.importedEntries).toBe(0);
  }));

it.each(["lineage", "generated"] as const)(
  "imports primary history without changing its logical owner (%s)",
  (variant) =>
    withOpenClawTestState({ label: "doctor-primary-history" }, async (state) => {
      const { store, run, search, writeTranscript, entry: readEntry } = discoveryState(state);
      const key = "agent:main:main";
      const id = "11111111-1111-4111-8111-111111111111";
      const query = variant === "lineage" ? "oldfamilyneedle" : "generatedcurrentneedle";
      const entry = {
        sessionId: variant === "lineage" ? "current" : id,
        updatedAt: variant === "lineage" ? 42 : 123,
        sessionFile: variant === "lineage" ? "current.jsonl" : `${id}.jsonl`,
        ...(variant === "lineage" ? { previousSessionId: id } : { label: "retained-label" }),
      };
      writeJson(store, { [key]: entry });
      writeTranscript(`2026-06-15T00-00-00-000Z_${id}.jsonl`, id, query);
      if (variant === "lineage") {
        const standalone = "22222222-2222-4222-8222-222222222222";
        writeTranscript("current.jsonl", "current", "currentword");
        writeTranscript(`${standalone}.jsonl`, standalone, "oldstandaloneneedle");
      }
      const report = await run("import");
      expect(issues(report)).toEqual([]);
      expect(search(query)).toMatchObject([{ sessionKey: key, sessionId: id }]);
      expect(readEntry(key)?.entry).toMatchObject(
        variant === "lineage"
          ? { sessionId: "current", updatedAt: 42 }
          : { sessionId: id, updatedAt: 123, label: "retained-label" },
      );
      if (variant === "lineage") {
        expect(search("oldstandaloneneedle")).toHaveLength(1);
      }
    }),
);

it("recovers a completed old archive once, preserves bytes, and does not resurrect user-deleted history", () =>
  withOpenClawTestState({ label: "doctor-archive-discovery" }, async (state) => {
    const { sessions, store, target, archiveDir, run, scope, search } = discoveryState(state);
    const id = "33333333-3333-4333-8333-333333333333";
    const original = path.join(sessions, `${id}.jsonl`);
    const bytes = transcript(id, "archivedneedle");
    fs.writeFileSync(original, bytes);
    const archive = path.join(archiveDir, `archive-tier.${id}.jsonl.imported-1`);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const old = createSessionSqliteMigrationRun(state.env, [target]);
    const move = await publishArchive(old, target, original, archive);
    completeRun(old, target);
    const completed = migrationRun.recordCompletedMigrationMoves;
    using interrupted = vi
      .spyOn(migrationRun, "recordCompletedMigrationMoves")
      .mockImplementation((activeRun, owner, moves) => {
        if (
          moves.some(
            (candidateMove) => candidateMove.artifact?.reason === "indexed-historical-primary",
          )
        ) {
          throw new Error("simulated interruption before recovery receipt");
        }
        return completed(activeRun, owner, moves);
      });
    await expect(run("import")).rejects.toThrow("simulated interruption");
    interrupted.mockRestore();
    closeAgentHandles();
    const report = await run("import");
    expect(issues(report)).toEqual([]);
    expect(report.totals.importedEntries).toBe(1);
    const hit = search("archivedneedle")[0];
    expect(hit).toMatchObject({ sessionId: id });
    expectFiles(bytes, archive);
    closeAgentHandles();
    expect(search("archivedneedle")).toHaveLength(1);
    expect((await run("import")).totals.importedEntries).toBe(0);
    const key = hit!.sessionKey;
    await deleteSessionEntryLifecycle({
      ...scope,
      storePath: store,
      target: { canonicalKey: key, storeKeys: [key] },
      archiveTranscript: false,
      deleteTranscriptWithoutArchive: true,
    });
    expect(search("archivedneedle")).toEqual([]);
    // Keep the acknowledgment when a later unacknowledged move coalesces onto it.
    const duplicate = `${archive}.duplicate`;
    fs.copyFileSync(archive, duplicate);
    const acknowledged = {
      manifestPath: report.migrationRun!.manifestPath,
      manifest: readManifest(report.migrationRun!.manifestPath)!,
    };
    const duplicateMove: SessionSqliteMigrationMove = {
      ...move,
      archivePath: duplicate,
      artifact: { ...move.artifact!, identity: readMigrationArtifactIdentity(duplicate) },
    };
    recordPlannedMigrationMoves(acknowledged, target, [duplicateMove]);
    recordCompletedMigrationMoves(acknowledged, target, [duplicateMove]);
    const settled = await run("import");
    expect(issues(settled)).toMatchObject([{ code: "historical_duplicate_settled" }]);
    expect(settled.totals.importedEntries).toBe(0);
    expect(fs.existsSync(duplicate)).toBe(false);
    expect(readManifest(acknowledged.manifestPath)?.targets[0]?.completedMoves).toMatchObject([
      {
        archivePath: archive,
        artifact: { reason: "indexed-historical-primary" },
      },
    ]);
    expect((await run("import")).totals.importedEntries).toBe(0);
    expect(search("archivedneedle")).toEqual([]);
    expectFiles(bytes, archive);
  }));

it("recover settles identical repeated archives across retained manifests and names differing pairs", () =>
  withOpenClawTestState({ label: "doctor-duplicate-archives" }, async (state) => {
    const { sessions, target, archiveDir, run, search } = discoveryState(state);
    fs.mkdirSync(archiveDir);
    const ids = ["identical", "different"];
    const originals = new Map<string, string>();
    const moves: SessionSqliteMigrationMove[] = [];
    for (let copy = 1; copy <= 2; copy++) {
      const old = createSessionSqliteMigrationRun(state.env, [target]);
      for (const id of ids) {
        const sourcePath = path.join(sessions, `${id}.jsonl`);
        const archivePath = path.join(archiveDir, `${id}.jsonl.imported-${copy}`);
        const bytes = transcript(id, id === "identical" ? "duplicateneedle" : `${id}-${copy}`);
        originals.set(archivePath, bytes);
        fs.writeFileSync(sourcePath, bytes);
        const move = await publishArchive(old, target, sourcePath, archivePath, {
          remounted: true,
        });
        moves.push(move);
      }
      completeRun(old, target);
    }
    // Later retries retained both source claims; the latest failed run moved nothing.
    for (let attempt = 0; attempt < 3; attempt++) {
      const retry = createSessionSqliteMigrationRun(state.env, [target]);
      recordPlannedMigrationMoves(retry, target, attempt < 2 ? moves : []);
      retry.manifest.failedAt = new Date().toISOString();
      writeSessionSqliteMigrationManifest(retry);
    }
    const dry = await run("dry-run");
    expect(dry.totals.legacyEntries).toBe(1);
    expect(
      dry.targets[0]!.issues.filter((issue) => issue.code === "historical_transcript_deferred"),
    ).toHaveLength(1);
    expect(fs.readdirSync(archiveDir)).toHaveLength(4);
    const report = await run("recover");
    expect(issues(report)).toContainEqual({
      code: "historical_duplicate_settled",
      message: expect.stringContaining("Retired 1 byte-identical duplicate archive(s)"),
    });
    const deferred = issues(report).filter(
      (issue) => issue.code === "historical_transcript_deferred",
    );
    expect(deferred).toMatchObject([
      { message: expect.stringMatching(/^different: multiple primary files/) },
    ]);
    expect(search("duplicateneedle")).toMatchObject([{ sessionId: "identical" }]);
    const identical = moves.filter((move) => path.basename(move.sourcePath) === "identical.jsonl");
    expect(identical.filter((move) => fs.existsSync(move.archivePath))).toHaveLength(1);
    for (const [file, bytes] of originals) {
      if (!path.basename(file).startsWith("identical.")) {
        expectFiles(bytes, file);
      }
    }
    const survivor = identical.find((move) => fs.existsSync(move.archivePath))!;
    expect(fs.readFileSync(survivor.archivePath, "utf8")).toBe(originals.get(survivor.archivePath));
    for (const next of ["dry-run", "recover"] as const) {
      const repeated = await run(next);
      expect(issues(repeated)).toEqual(deferred);
      expect(repeated.totals.importedEntries).toBe(0);
    }
  }));

it.each([false, true])("imports renamed primary history (archived: %s)", (archived) =>
  withOpenClawTestState({ label: "doctor-renamed-history" }, async (state) => {
    const { sessions, run, search } = discoveryState(state);
    const source = path.join(sessions, "renamed.jsonl");
    const bytes = transcript("original-id", "renamedhistoryneedle");
    fs.writeFileSync(source, bytes);
    const retained = archived ? await retainSources(state, [source]) : undefined;
    const report = await run("import");
    expect(report.totals.importedEntries).toBe(1);
    expect(issues(report)).toMatchObject([
      {
        code: "transcript_filename_mismatch",
        message: expect.stringContaining("original-id"),
      },
    ]);
    expect(search("renamedhistoryneedle")).toMatchObject([{ sessionId: "original-id" }]);
    expectFiles(bytes, archivedSource(report, source).archivePath);
    if (retained) {
      expectBytes(retained);
    }
    expect((await run("import")).totals.importedEntries).toBe(0);
  }),
);

it("keeps diagnostic, deleted, and ambiguous inputs out of searchable history", () =>
  withOpenClawTestState({ label: "doctor-discovery-negative" }, async (state) => {
    const { sessions, store, run, search } = discoveryState(state);
    fs.writeFileSync(store, "{}");
    const primary = "44444444-4444-4444-8444-444444444444";
    const duplicate = "55555555-5555-4555-8555-555555555555";
    const files = new Map([
      [`${primary}.jsonl`, transcript(primary, "eligibleprimaryneedle")],
      [
        `${primary}.trajectory.jsonl`,
        JSON.stringify({
          traceSchema: "openclaw-trajectory",
          message: { role: "user", content: "diagnosticneedle" },
        }) + "\n",
      ],
      ["deleted.jsonl.deleted.2026-07-01T00-00-00.000Z", transcript("deleted", "deletedneedle")],
      ["malformed.jsonl", '{"type":"session","id":"malformed","version":3}\ninvalid\n'],
      [`${duplicate}.jsonl`, transcript(duplicate, "ambiguousneedle")],
      ["renamed-copy.jsonl", transcript(duplicate, "secondambiguousneedle")],
    ]);
    for (const [name, bytes] of files) {
      fs.writeFileSync(path.join(sessions, name), bytes);
    }
    const archivedId = "88888888-8888-4888-8888-888888888888";
    const archivedBytes = transcript(archivedId, "distinctoriginalneedle");
    const archivedSources: string[] = [];
    for (const name of [`${archivedId}.jsonl`, `2026-06-15T00-00-00-000Z_${archivedId}.jsonl`]) {
      const sourcePath = path.join(sessions, name);
      fs.writeFileSync(sourcePath, archivedBytes);
      archivedSources.push(sourcePath);
    }
    const archived = await retainSources(state, archivedSources);
    const report = await run("import");
    expect(report.totals.importedEntries).toBe(1);
    expect(report.targets[0]!.issues.map((issue) => issue.code).toSorted()).toEqual([
      ...Array(3).fill("historical_transcript_deferred"),
      "transcript_filename_mismatch",
    ]);
    expect(report.targets[0]!.issues).toContainEqual({
      code: "historical_transcript_deferred",
      message: expect.stringContaining(
        `${archivedId}: multiple primary files claim this identity; originals retained without importing:`,
      ),
    });
    expect(search("eligibleprimaryneedle")).toHaveLength(1);
    for (const query of [
      "diagnosticneedle",
      "deletedneedle",
      "ambiguousneedle",
      "secondambiguousneedle",
      "distinctoriginalneedle",
    ]) {
      expect(search(query)).toEqual([]);
    }
    const moves = readManifest(report.migrationRun!.manifestPath)!.targets.flatMap(
      (item) => item.completedMoves,
    );
    for (const [name, bytes] of files) {
      const source = path.join(sessions, name);
      const move = moves.find((candidate) => candidate.sourcePath === source);
      expectFiles(bytes, move?.archivePath ?? source);
    }
    expectBytes(archived);
  }));

it.each(["device changed", "metadata changed"])(
  "uses a 2026.9.4 archived registry under current SQLite state: %s",
  (archiveState) =>
    withOpenClawTestState({ label: "doctor-archived-lineage" }, async (state) => {
      const { sessions, store, run, scope, search, entry } = discoveryState(state);
      const key = "agent:main:main";
      const id = "66666666-6666-4666-8666-666666666666";
      const original = path.join(sessions, `2026-06-15T00-00-00-000Z_${id}.jsonl`);
      fs.writeFileSync(original, transcript(id, "archivedfamilyneedle"));
      writeJson(store, {
        [key]: {
          sessionId: "old-current",
          updatedAt: 1,
          previousSessionId: id,
          usageFamilySessionIds: [id],
        },
      });
      // v2026.9.4 wrote manifest v3 with the same dev/ino/mtimeNs/size/sha256 identity.
      const remounted = archiveState === "device changed";
      const saved = await retainSources(state, [store, original], {
        version: "2026.9.4",
        remounted,
      });
      await importSqliteSessionRows({
        ...scope,
        storePath: store,
        sessionKey: key,
        entry: {
          sessionId: "new-current",
          updatedAt: 999,
          pinnedAt: 998,
          label: "newer-user-label",
        },
      });
      const before = entry(key);
      const preview = await run("dry-run");
      expect(preview.totals).toMatchObject({ legacyEntries: 1, issues: 0, sqliteEntries: 1 });
      if (archiveState === "metadata changed") {
        const registry = [...saved.keys()].find((file) => file.includes("legacy-store."))!;
        fs.utimesSync(registry, new Date(0), new Date(0));
        for (const mode of ["dry-run", "validate", "import", "import"] as const) {
          const report = await run(mode);
          expect(report.totals).toMatchObject({ ...noImports, issues: 1, sqliteEntries: 1 });
          const issue = report.targets[0]!.issues[0]!;
          expect(issue.code).toBe("historical_transcript_deferred");
          for (const text of [
            "no longer matches its migration receipt",
            "https://docs.openclaw.ai/cli/doctor/sqlite-maintenance#changed-archived-registry",
          ]) {
            expect(issue.message).toContain(text);
          }
          if (report.migrationRun) {
            const receipt = readManifest(report.migrationRun.manifestPath)!;
            expect(receipt.failedAt).toBeUndefined();
            expect(receipt.targets[0]).toEqual(
              expect.objectContaining({ issues: [issue], completedMoves: [] }),
            );
          }
        }
        const inspected = await run("inspect");
        expect(inspected.totals).toMatchObject({ sqliteEntries: 1, issues: 0 });
        expect(search("archivedfamilyneedle")).toEqual([]);
      } else {
        const report = await run("import");
        expect(issues(report)).toEqual([]);
        expect(search("archivedfamilyneedle")).toMatchObject([{ sessionId: id, sessionKey: key }]);
      }
      expect(entry(key)).toEqual(before);
      expectBytes(saved);
    }),
);

it.each(["restored", "bytes changed", "mtime changed", "hard linked"] as const)(
  "recovers only a verified inode-only restored registry: %s",
  (variant) =>
    withOpenClawTestState({ label: "doctor-restored-registry" }, async (state) => {
      const { sessions, store, run, scope, entry, search } = discoveryState(state);
      const key = "agent:main:main";
      const id = "99999999-9999-4999-8999-999999999999";
      const original = path.join(sessions, `${id}.jsonl`);
      fs.writeFileSync(original, transcript(id, "restoredregistryneedle"));
      writeJson(store, {
        [key]: { sessionId: "old-current", previousSessionId: id, updatedAt: 1 },
      });
      fs.utimesSync(store, 1, 1);
      const saved = await retainSources(state, [store, original], { version: "2026.9.4" });
      const registry = [...saved.keys()][0]!;
      const inventory = collectRecoveryInventory({ cfg: {}, env: state.env });
      const manifestPath = inventory.references.get(registry)![0]!.run.manifestPath;
      const receiptBefore = fs.readFileSync(manifestPath, "utf8");
      const originalIdentity = readMigrationArtifactIdentity(registry);
      const restored = `${registry}.restored`;
      fs.copyFileSync(registry, restored);
      fs.utimesSync(restored, 1, 1);
      fs.renameSync(restored, registry);
      expect(fs.statSync(registry, { bigint: true }).ino.toString()).not.toBe(originalIdentity.ino);
      if (variant === "bytes changed") {
        fs.writeFileSync(registry, saved.get(registry)!.replace("old-current", "bad-current"));
        fs.utimesSync(registry, 1, 1);
      } else if (variant === "mtime changed") {
        fs.utimesSync(registry, 2, 2);
      } else if (variant === "hard linked") {
        fs.linkSync(registry, restored);
      }
      await importSqliteSessionRows({
        ...scope,
        storePath: store,
        sessionKey: key,
        entry: { sessionId: "new-current", updatedAt: 999, label: "current-user-label" },
      });
      const currentEntry = entry(key);
      expect(issues(await run("dry-run"))).toMatchObject([
        { code: "historical_transcript_deferred" },
      ]);
      expectFiles(receiptBefore, manifestPath);
      const recovered = await run("recover");
      if (variant === "restored") {
        expect(issues(recovered)).toEqual([]);
        const recoveredReceipt = fs.readFileSync(manifestPath, "utf8");
        const manifest = readManifest(manifestPath)!;
        for (const move of [
          ...manifest.targets[0]!.plannedMoves,
          ...manifest.targets[0]!.completedMoves,
        ].filter((candidate) => candidate.kind === "legacy-store")) {
          expect(move.artifact).toEqual({
            ...inventory.references.get(registry)![0]!.move.artifact,
            identity: readMigrationArtifactIdentity(registry),
          });
        }
        expect(issues(await run("recover"))).toEqual([]);
        expectFiles(recoveredReceipt, manifestPath);
        expect(search("restoredregistryneedle")).toMatchObject([
          { sessionKey: key, sessionId: id },
        ]);
      } else {
        expect(issues(recovered)).toMatchObject([{ code: "historical_transcript_deferred" }]);
        expectFiles(receiptBefore, manifestPath);
      }
      expect(entry(key)).toEqual(currentEntry);
      expect(fs.existsSync(store)).toBe(false);
      expect(fs.readFileSync(registry, "utf8")).toBe(
        variant === "bytes changed"
          ? saved.get(registry)!.replace("old-current", "bad-current")
          : saved.get(registry),
      );
    }),
);

it("preserves retained shared aliases after the old migration cleared their filenames", () =>
  withOpenClawTestState({ label: "doctor-shared-archive" }, async (state) => {
    const { sessions, store, run, search, entry: readEntry } = discoveryState(state);
    const id = "shared-session";
    const entries = {
      "agent:main:shared-a": { sessionId: id, updatedAt: 42 },
      "agent:main:shared-b": { sessionId: id, updatedAt: 43 },
    };
    writeJson(store, entries);
    for (const [sessionKey, entry] of Object.entries(entries)) {
      await importSqliteSessionRows({ agentId: "main", storePath: store, sessionKey, entry });
    }
    const sources = ["shared-a.jsonl", "shared-b.jsonl"].map((name) => path.join(sessions, name));
    for (const source of sources) {
      fs.writeFileSync(source, transcript(id, "sharedaliasneedle"));
    }
    const originals = await retainSources(state, [store, ...sources]);
    for (const mode of ["validate", "import"] as const) {
      expect((await run(mode)).totals).toMatchObject({ ...noImports, issues: 0 });
    }
    expectBytes(originals);
    for (const [sessionKey, entry] of Object.entries(entries)) {
      expect(readEntry(sessionKey)?.entry).toMatchObject(entry);
    }
    expect(search("sharedaliasneedle")).toEqual([]);
  }));

it("recovers unrelated archived history when a receipt-verified legacy registry has transcript-less cron stubs", () =>
  withOpenClawTestState({ label: "doctor-archived-cron-stubs" }, async (state) => {
    const { sessions, store, run, scope, entry: readEntry, search } = discoveryState(state);
    const liveKey = "agent:main:main";
    const cronStubKey = "agent:main:cron:daily-brief";
    const unrelatedId = "77777777-7777-4777-8777-777777777777";
    const ownedPreviousId = "88888888-8888-4888-8888-888888888888";
    const unrelatedPath = path.join(sessions, `${unrelatedId}.jsonl`);
    const ownedPath = path.join(sessions, `${ownedPreviousId}.jsonl`);
    fs.writeFileSync(unrelatedPath, transcript(unrelatedId, "cronstubunrelatedneedle"));
    fs.writeFileSync(ownedPath, transcript(ownedPreviousId, "cronstubownedlineage"));
    writeJson(store, {
      [liveKey]: {
        sessionId: "old-current",
        updatedAt: 100,
        previousSessionId: ownedPreviousId,
      },
      [cronStubKey]: {
        label: "Daily Brief",
        updatedAt: 200,
        systemSent: true,
        modelProvider: "openai",
        model: "gpt-6.2-sol",
        inputTokens: 100,
        outputTokens: 50,
      },
    });
    const saved = await retainSources(state, [store, unrelatedPath, ownedPath]);
    await importSqliteSessionRows({
      ...scope,
      storePath: store,
      sessionKey: liveKey,
      entry: {
        sessionId: "live-current",
        updatedAt: 999,
        label: "keep-live-session",
      },
    });
    const beforeLive = readEntry(liveKey);

    const dryRun = await run("dry-run");
    expect(dryRun.totals).toMatchObject({ legacyEntries: 2, sqliteEntries: 1 });
    expect(issues(dryRun)).toEqual([
      expect.objectContaining({ code: "entry_invalid", sessionKey: cronStubKey }),
    ]);

    const recovered = await run("recover");
    expect(recovered.totals).toMatchObject({ importedEntries: 2, importedTranscriptEvents: 4 });
    expect(issues(recovered)).toEqual([
      expect.objectContaining({ code: "entry_invalid", sessionKey: cronStubKey }),
    ]);
    expect(search("cronstubunrelatedneedle")).toMatchObject([{ sessionId: unrelatedId }]);
    expect(search("cronstubownedlineage")).toMatchObject([{ sessionId: ownedPreviousId }]);
    expect(readEntry(liveKey)).toEqual(beforeLive);
    expectBytes(saved);
    expect((await run("recover")).totals.importedEntries).toBe(0);
  }));

it.each([
  {
    name: "non-cron entry missing sessionId",
    invalidKey: "agent:main:telegram:dm:123",
    invalidValue: { updatedAt: 100 },
  },
  {
    name: "cron parent entry carrying previousSessionId lineage",
    invalidKey: "agent:main:cron:daily-brief",
    invalidValue: { updatedAt: 100, previousSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
  },
  {
    name: "cron parent entry carrying sessionFile",
    invalidKey: "agent:main:cron:daily-brief",
    invalidValue: { updatedAt: 100, sessionFile: "legacy.jsonl" },
  },
  {
    name: "cron run key missing sessionId",
    invalidKey: "agent:main:cron:daily-brief:run:run-1",
    invalidValue: { updatedAt: 100 },
  },
])(
  "still defers historical import for archived registry with $name",
  ({ invalidKey, invalidValue }) =>
    withOpenClawTestState({ label: "doctor-archived-invalid-control" }, async (state) => {
      const { sessions, store, run, search } = discoveryState(state);
      const histId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const histPath = path.join(sessions, `${histId}.jsonl`);
      fs.writeFileSync(histPath, transcript(histId, "mustnotimportcontrol"));
      writeJson(store, {
        [invalidKey]: invalidValue,
      });
      await retainSources(state, [store, histPath]);

      const report = await run("recover");
      expect(report.totals).toMatchObject({ ...noImports, issues: 1 });
      expect(issues(report)).toEqual([
        expect.objectContaining({ code: "historical_transcript_deferred" }),
      ]);
      expect(search("mustnotimportcontrol")).toEqual([]);
    }),
);
