import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveSessionSqliteMigrationRunsDir } from "../infra/session-sqlite-migration-manifest.js";
import { createRetainedUpdateRecovery } from "../infra/update-retained-recovery.test-support.js";
import { createUpdateRun, finishUpdateRun } from "../infra/update-run-ledger.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolvePrefix, writeTrial, type Trial } from "../update/store.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { retireSessionSqliteRecovery } from "./doctor-session-sqlite-retirement.js";
import {
  cleanupUpdateCleanupTestState,
  prepareUpdateCleanupTestState,
} from "./update-cleanup.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
let env: NodeJS.ProcessEnv;
let stateDir: string;
beforeEach(() => {
  ({ stateDir, env } = prepareUpdateCleanupTestState(dirs.make("stored-manifests-")));
});
afterEach(cleanupUpdateCleanupTestState);

type Disposal = { state: string; claimPath?: string; intendedAt?: string; phase?: string };

function storedManifest(
  destinations: string[],
  completedAt: string,
  options: { devOffset?: bigint; intendedAt?: string } = {},
) {
  const backupId = randomUUID();
  const recorded = (dev: bigint) => String(dev + (options.devOffset ?? 0n));
  const targets = destinations.map((sqlitePath) => {
    const archivePath = `${sqlitePath}.pre-startup-migration-${backupId}.bak`;
    fs.copyFileSync(sqlitePath, archivePath);
    const archive = fs.statSync(archivePath, { bigint: true });
    const receipt: Disposal = options.intendedAt
      ? {
          state: "pending-disposal",
          claimPath: path.join(path.dirname(sqlitePath), `.cleanup-${randomUUID()}`),
          intendedAt: options.intendedAt,
          phase: "intent",
        }
      : { state: "retained" };
    const move = () => ({
      archivePath,
      artifact: {
        identity: {
          dev: recorded(archive.dev),
          ino: String(archive.ino),
          mtimeNs: String(archive.mtimeNs),
          size: Number(archive.size),
          sha256: createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex"),
        },
        classification: "repair-original",
        reason: "pre-startup-migration-backup",
        dependencies: [],
        disposal: { ...receipt },
      },
      kind: "database-backup",
      sourcePath: sqlitePath,
    });
    const destination = fs.statSync(sqlitePath, { bigint: true });
    return {
      agentId: "startup-migration",
      databaseIdentity: { dev: recorded(destination.dev), ino: String(destination.ino) },
      completedMoves: [move()],
      issues: [],
      plannedMoves: [move()],
      sqlitePath,
      storePath: sqlitePath,
      validationBeforeArchive: "passed",
    };
  });
  const manifestPath = path.join(
    resolveSessionSqliteMigrationRunsDir(env),
    `startup-migration-${backupId}.json`,
  );
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
  const manifest = {
    manifestVersion: 3,
    openClawVersion: "2026.10.7",
    runId: `startup-migration-${backupId}`,
    startedAt: completedAt,
    targets,
    completedAt,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { manifestPath, manifest };
}

type Recovery = Awaited<ReturnType<typeof inspectSessionSqliteRecovery>>;

async function storedInstall(
  record: (destinations: string[], completedAt: string) => void,
  seePreview: (preview: Recovery) => void = () => {},
) {
  const now = Date.now();
  let later: string;
  {
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now + 60_000);
    later = createUpdateRun({ trigger: "cli" }, { env }).runId;
  }
  await closeOpenClawStateDatabaseAsync();
  const destinations = ["main", "openclaw"].map((agent) =>
    path.join(stateDir, "agents", agent, "agent", "openclaw-agent.sqlite"),
  );
  for (const file of destinations) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    using database = new DatabaseSync(file);
    database.exec("CREATE TABLE migrated(value TEXT); INSERT INTO migrated VALUES ('migrated')");
  }
  destinations.push(resolveOpenClawStateSqlitePath(env));
  record(destinations, new Date(now).toISOString());
  for (const file of destinations.slice(0, 2)) {
    using database = new DatabaseSync(file);
    database.exec("CREATE TABLE later(value TEXT); INSERT INTO later VALUES ('x')");
  }
  finishUpdateRun(later, { status: "succeeded" }, { env });
  await closeOpenClawStateDatabaseAsync();
  const preview = await inspectSessionSqliteRecovery({ cfg: {}, env });
  seePreview(preview);
  return await retireSessionSqliteRecovery({
    env,
    preview,
    readConfig: async () => ({}),
    confirm: async () => true,
  });
}

function expectOnlyReceiptsChanged(
  { manifestPath, manifest }: ReturnType<typeof storedManifest>,
  restampDevice = false,
) {
  const stored = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as typeof manifest;
  const expected = structuredClone(manifest);
  for (const [index, target] of expected.targets.entries()) {
    if (restampDevice) {
      const live = fs.statSync(target.sqlitePath, { bigint: true });
      target.databaseIdentity = { dev: String(live.dev), ino: target.databaseIdentity.ino };
    }
    for (const key of ["plannedMoves", "completedMoves"] as const) {
      const { disposal } = stored.targets[index]![key][0]!.artifact;
      expect(disposal).toMatchObject({ state: "disposed" });
      target[key][0]!.artifact.disposal = disposal;
    }
  }
  expect(stored).toEqual(expected);
}

function outcomes(report: Awaited<ReturnType<typeof storedInstall>>, archives: string[]) {
  return archives.map((file) => {
    const item = report.artifacts.find((artifact) => artifact.path === file);
    return [item?.outcome, item?.reason, item?.detail];
  });
}

it("retires originals from stored pre-reboot manifests after later destination writes", async () => {
  let stored!: ReturnType<typeof storedManifest>;
  const report = await storedInstall((destinations, completedAt) => {
    stored = storedManifest(destinations, completedAt, { devOffset: 2n });
  });
  const archives = stored.manifest.targets.map((target) => target.completedMoves[0]!.archivePath);
  expect(outcomes(report, archives)).toEqual(
    archives.map(() => ["removed", "rollback-original-retired", undefined]),
  );
  expect(archives.filter((file) => fs.existsSync(file))).toEqual([]);
  expectOnlyReceiptsChanged(stored, true);
});

it("does not offer originals whose destination database was replaced after the migration", async () => {
  let stored!: ReturnType<typeof storedManifest>;
  let preview!: Recovery;
  const report = await storedInstall(
    (destinations, completedAt) => {
      stored = storedManifest(destinations, completedAt);
      const replaced = destinations[0]!;
      fs.copyFileSync(replaced, `${replaced}.next`);
      fs.renameSync(`${replaced}.next`, replaced);
    },
    (inspected) => {
      preview = inspected;
    },
  );
  const archives = stored.manifest.targets.map((target) => target.completedMoves[0]!.archivePath);
  const seen = (recovery: Recovery) =>
    archives.map((file) => {
      const item = recovery.artifacts.find((artifact) => artifact.path === file);
      return [item?.outcome, item?.reason];
    });
  expect(seen(preview)[0]).toEqual(["protected", "destination-replaced"]);
  expect(seen(report)).toEqual(seen(preview));
  expect(archives.filter((file) => fs.existsSync(file))).toEqual(archives);
});

it("still blocks a changed original whose destination was also replaced", async () => {
  let stored!: ReturnType<typeof storedManifest>;
  const report = await storedInstall((destinations, completedAt) => {
    stored = storedManifest(destinations, completedAt);
    const replaced = destinations[0]!;
    fs.copyFileSync(replaced, `${replaced}.next`);
    fs.renameSync(`${replaced}.next`, replaced);
    fs.appendFileSync(stored.manifest.targets[0]!.completedMoves[0]!.archivePath, "changed");
  });
  const archive = stored.manifest.targets[0]!.completedMoves[0]!.archivePath;
  expect(outcomes(report, [archive])[0]!.slice(0, 2)).toEqual([
    "blocked",
    "artifact-metadata-changed",
  ]);
  expect(fs.existsSync(archive)).toBe(true);
});

it("keeps originals whose stored manifest records an empty destination inode", async () => {
  let stored!: ReturnType<typeof storedManifest>;
  const report = await storedInstall((destinations, completedAt) => {
    stored = storedManifest(destinations, completedAt);
    stored.manifest.targets[0]!.databaseIdentity.ino = "";
    fs.writeFileSync(stored.manifestPath, `${JSON.stringify(stored.manifest, null, 2)}\n`);
  });
  const archive = stored.manifest.targets[0]!.completedMoves[0]!.archivePath;
  expect(outcomes(report, [archive])[0]!.slice(0, 2)).toEqual([
    "protected",
    "destination-replaced",
  ]);
  expect(fs.existsSync(archive)).toBe(true);
});

it("settles an interrupted disposal whose original is gone even when its destination was replaced", async () => {
  let interrupted!: ReturnType<typeof storedManifest>;
  const report = await storedInstall((destinations, completedAt) => {
    interrupted = storedManifest(destinations, completedAt, { intendedAt: completedAt });
    fs.unlinkSync(interrupted.manifest.targets[0]!.completedMoves[0]!.archivePath);
    const replaced = destinations[0]!;
    fs.copyFileSync(replaced, `${replaced}.next`);
    fs.renameSync(`${replaced}.next`, replaced);
  });
  const archives = interrupted.manifest.targets.map(
    (target) => target.completedMoves[0]!.archivePath,
  );
  expect(outcomes(report, archives)[0]).toEqual([
    "disposed",
    "completed-interrupted-disposal",
    undefined,
  ]);
  expect(fs.existsSync(archives[0]!)).toBe(false);
});

it("settles stored disposal receipts whose original is already gone", async () => {
  let interrupted!: ReturnType<typeof storedManifest>;
  let untouched!: ReturnType<typeof storedManifest>;
  let untouchedBytes = "";
  const report = await storedInstall((destinations, completedAt) => {
    interrupted = storedManifest(destinations, completedAt, { intendedAt: completedAt });
    untouched = storedManifest(destinations.slice(0, 1), completedAt);
    untouchedBytes = fs.readFileSync(untouched.manifestPath, "utf8");
    fs.unlinkSync(interrupted.manifest.targets[0]!.completedMoves[0]!.archivePath);
    fs.unlinkSync(untouched.manifest.targets[0]!.completedMoves[0]!.archivePath);
  });
  const archives = interrupted.manifest.targets.map(
    (target) => target.completedMoves[0]!.archivePath,
  );
  expect(outcomes(report, archives)).toEqual([
    ["disposed", "completed-interrupted-disposal", undefined],
    ["removed", "rollback-original-retired", undefined],
    ["removed", "rollback-original-retired", undefined],
  ]);
  expect(archives.filter((file) => fs.existsSync(file))).toEqual([]);
  expect(report.missingOriginals).toBe(1);
  expect(fs.readFileSync(untouched.manifestPath, "utf8")).toBe(untouchedBytes);
  expectOnlyReceiptsChanged(interrupted);
});

async function previewAfterAppTrial(
  trial: Pick<Trial, "phase" | "outcome"> & { offsetMs: number },
) {
  const completedAt = Date.now();
  const destinations = ["main", "openclaw"].map((agent) =>
    path.join(stateDir, "agents", agent, "agent", "openclaw-agent.sqlite"),
  );
  for (const file of destinations) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    using database = new DatabaseSync(file);
    database.exec("CREATE TABLE migrated(value TEXT); INSERT INTO migrated VALUES ('migrated')");
  }
  const stored = storedManifest(destinations, new Date(completedAt).toISOString());
  const { offsetMs, ...settled } = trial;
  await writeTrial(
    {
      v: 2,
      runId: randomUUID(),
      target: "releases/next/openclaw",
      previous: "releases/current/openclaw",
      version: "2026.12.12",
      createdAt: completedAt + offsetMs,
      attempts: 1,
      ...settled,
    },
    resolvePrefix(env),
  );
  const archives = stored.manifest.targets.map((target) => target.completedMoves[0]!.archivePath);
  return outcomes(await inspectSessionSqliteRecovery({ cfg: {}, env }), archives);
}

const succeeded = { status: "succeeded", at: Date.now() + 120_000 } as const;

it("offers originals once a later app-published release trial commits without an update run", async () => {
  expect(
    await previewAfterAppTrial({ phase: "committed", outcome: succeeded, offsetMs: 60_000 }),
  ).toEqual([
    ["candidate", "producer-verified-original", undefined],
    ["candidate", "producer-verified-original", undefined],
  ]);
});

async function previewAfterLaterMigration(
  newerOriginal?:
    | "missing"
    | "truncated"
    | "scoped"
    | "reversed-clock"
    | "pending-recovery"
    | "pending-trial"
    | "unreadable-trial"
    | "captured-before-older-completed",
) {
  const destination = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  {
    using database = new DatabaseSync(destination);
    database.exec("CREATE TABLE migrated(value TEXT); INSERT INTO migrated VALUES ('first')");
  }
  const older = storedManifest([destination], new Date(Date.now() - 60_000).toISOString());
  const newer = storedManifest([destination], new Date().toISOString());
  const archives = [older, newer].map(
    (stored) => stored.manifest.targets[0]!.completedMoves[0]!.archivePath,
  );
  if (newerOriginal === "missing") {
    fs.unlinkSync(archives[1]!);
  } else if (newerOriginal === "truncated") {
    fs.truncateSync(archives[1]!, 0);
  } else if (newerOriginal === "scoped") {
    const scoped = archives[1]!.replace(/\.bak$/u, ".scoped.bak");
    fs.renameSync(archives[1]!, scoped);
    const target = newer.manifest.targets[0]!;
    target.plannedMoves[0]!.archivePath = scoped;
    target.completedMoves[0]!.archivePath = scoped;
    fs.writeFileSync(newer.manifestPath, JSON.stringify(newer.manifest, null, 2));
  } else if (newerOriginal === "reversed-clock") {
    newer.manifest.startedAt = new Date(Date.now() + 60_000).toISOString();
    fs.writeFileSync(newer.manifestPath, JSON.stringify(newer.manifest, null, 2));
  } else if (newerOriginal === "pending-recovery") {
    const { runId } = createUpdateRun({ trigger: "cli" }, { env });
    finishUpdateRun(runId, { status: "failed" }, { env });
    const runtime = { root: stateDir, nodePath: process.execPath, version: "1.0.0", buildId: null };
    createRetainedUpdateRecovery({ runId, from: runtime, to: runtime }, { env });
    await closeOpenClawStateDatabaseAsync();
  } else if (newerOriginal === "pending-trial") {
    await writeTrial(
      {
        v: 2,
        runId: randomUUID(),
        target: "releases/next/openclaw",
        previous: "releases/current/openclaw",
        version: "2026.12.12",
        createdAt: Date.now(),
        attempts: 1,
        phase: "trial",
      },
      resolvePrefix(env),
    );
  } else if (newerOriginal === "unreadable-trial") {
    fs.mkdirSync(path.join(resolvePrefix(env), "releases"), { recursive: true });
    fs.writeFileSync(path.join(resolvePrefix(env), "releases", ".trial"), "{");
  } else if (newerOriginal === "captured-before-older-completed") {
    older.manifest.startedAt = new Date(Date.now() - 120_000).toISOString();
    older.manifest.completedAt = new Date(Date.now() + 10_000).toISOString();
    fs.writeFileSync(older.manifestPath, JSON.stringify(older.manifest, null, 2));
  }
  return outcomes(await inspectSessionSqliteRecovery({ cfg: {}, env }), archives).map((row) =>
    row.slice(0, 2),
  );
}

it("offers originals superseded by a later verified migration of the same database", async () => {
  expect(await previewAfterLaterMigration()).toEqual([
    ["candidate", "producer-verified-original"],
    ["protected", "awaiting-later-completed-update"],
  ]);
});

it.each(["missing", "truncated", "scoped", "reversed-clock"] as const)(
  "keeps the older original when the later original is %s",
  async (newerOriginal) => {
    expect((await previewAfterLaterMigration(newerOriginal))[0]).toEqual([
      "protected",
      "awaiting-later-completed-update",
    ]);
  },
);

it("keeps both originals while an update recovery is pending", async () => {
  expect(await previewAfterLaterMigration("pending-recovery")).toEqual([
    ["protected", "awaiting-later-completed-update"],
    ["protected", "awaiting-later-completed-update"],
  ]);
});

it("keeps both originals while a release trial without update history is unsettled", async () => {
  expect(await previewAfterLaterMigration("pending-trial")).toEqual([
    ["protected", "awaiting-later-completed-update"],
    ["protected", "awaiting-later-completed-update"],
  ]);
});

it("keeps both originals when the release trial cannot be read", async () => {
  expect(await previewAfterLaterMigration("unreadable-trial")).toEqual([
    ["protected", "awaiting-later-completed-update"],
    ["protected", "awaiting-later-completed-update"],
  ]);
});

it("orders migration originals by capture time, not completion time", async () => {
  expect(await previewAfterLaterMigration("captured-before-older-completed")).toEqual([
    ["protected", "awaiting-later-completed-update"],
    ["protected", "awaiting-later-completed-update"],
  ]);
});

it("keeps originals while the later release trial is unsettled", async () => {
  expect(await previewAfterAppTrial({ phase: "trial", offsetMs: 60_000 })).toEqual([
    ["protected", "awaiting-later-completed-update", undefined],
    ["protected", "awaiting-later-completed-update", undefined],
  ]);
});

it("keeps originals produced after the committed release trial started", async () => {
  expect(
    await previewAfterAppTrial({ phase: "committed", outcome: succeeded, offsetMs: -60_000 }),
  ).toEqual([
    ["protected", "awaiting-later-completed-update", undefined],
    ["protected", "awaiting-later-completed-update", undefined],
  ]);
});
