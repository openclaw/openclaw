import fs from "node:fs";
import path from "node:path";
import { listAgentIds, resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import { resolveStateDir } from "../config/paths.js";
import { isMigrationArchiveArtifactName } from "../config/sessions/artifacts.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isPathInside } from "../infra/path-guards.js";
import {
  isPendingMigrationArtifactClaim,
  readMigrationArtifactIdentity,
  sameMigrationArtifact,
  statMigrationPath,
  type MigrationArtifact,
} from "../infra/session-sqlite-migration-artifact.js";
import { isSessionSqliteMigrationWarning } from "../infra/session-sqlite-migration-issues.js";
import {
  canonicalMigrationFilePath,
  collectRecordedConsumedArchives,
  hasSymbolicLinkInDirectoryPath,
  listSessionSqliteMigrationManifestPaths,
  readSessionSqliteMigrationManifest,
  resolveSessionSqliteMigrationRunsDir,
  uniqueRestoreMoves,
  type ActiveSessionSqliteMigrationRun,
  type SessionSqliteMigrationMove,
  type SessionSqliteMigrationTargetManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import {
  withArtifactPreservingStateReads,
  withOpenClawStateDatabaseReadSnapshot,
  getActiveOpenClawStateDatabaseReadSnapshotAsync,
  withCurrentOpenClawStateReadScope,
} from "../state/openclaw-state-db-readonly.js";
import { readTrial, resolvePrefix } from "../update/store.js";
import { classifyDoctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import type { RecoveryInventoryScan } from "./recovery-inventory-scan.js";
import {
  collectUpdateCaptureInventory,
  readCompletedUpdateHistory,
} from "./update-capture-cleanup.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";
import { collectUpdateDatabaseSnapshots } from "./update-database-snapshot-cleanup.js";
import {
  classifyDisplacedDatabases,
  scanDisplacedDatabases,
} from "./update-displaced-database-cleanup.js";
import {
  createUpdateRunArtifactOwnership,
  type IntactUpdateBackup,
  type UpdateRunArtifactOwnership,
} from "./update-run-artifact-ownership.js";

type Outcome = RecoveryCleanupArtifact["outcome"];
export type RecoveryCleanupReport = ReturnType<typeof summarizeRecoveryCleanup>;
export type RecoveryArtifactReference = {
  run: ActiveSessionSqliteMigrationRun;
  target: SessionSqliteMigrationTargetManifest;
  move: SessionSqliteMigrationMove;
  trusted: boolean;
  consumedByRestore: boolean;
};

export function resolveRecoveryArtifact(
  refs: RecoveryArtifactReference[],
): MigrationArtifact | undefined {
  return (
    refs.find((ref) => ref.move.artifact?.disposal.state === "pending-disposal")?.move.artifact ??
    refs[0]?.move.artifact
  );
}

export function isSettledInterruptedDisposal(move: SessionSqliteMigrationMove): boolean {
  const disposal = move.artifact?.disposal;
  return (
    disposal?.state === "pending-disposal" &&
    !statMigrationPath(move.archivePath) &&
    !statMigrationPath(disposal.claimPath)
  );
}

export function isRecoveryDestinationReplaced(
  { target, move }: Pick<RecoveryArtifactReference, "target" | "move">,
  live = statMigrationPath(target.sqlitePath, { bigint: true }),
): boolean {
  const recorded = target.databaseIdentity;
  const replaced = recorded && live?.isFile() && String(live.ino) !== recorded.ino;
  return Boolean(replaced) && !isSettledInterruptedDisposal(move);
}

export function collectRecoveryInventory(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  scan?: RecoveryInventoryScan;
  readHistory?: boolean;
  updateReceipts?: boolean;
  committedTrialAt?: number;
}) {
  const entries = (directory: string) =>
    params.scan?.directory(directory) ?? fs.readdirSync(directory, { withFileTypes: true });
  const stateDir = canonicalMigrationFilePath(path.join(resolveStateDir(params.env), "anchor"));
  const root = path.dirname(stateDir);
  const stores = new Set<string>();
  const archiveDirs = new Set<string>();
  const agentIds = new Set(listAgentIds(params.cfg));
  const agentsRoot = path.join(root, "agents");
  if (statMigrationPath(agentsRoot)?.isDirectory() && !hasSymbolicLinkInDirectoryPath(agentsRoot)) {
    for (const item of entries(agentsRoot)) {
      if (item.isDirectory()) {
        agentIds.add(item.name);
        stores.add(path.join(agentsRoot, item.name, "sessions", "sessions.json"));
      }
    }
  }
  for (const agentId of agentIds) {
    stores.add(
      canonicalMigrationFilePath(
        resolveSessionStorePathCore(params.cfg.session?.store, { agentId, env: params.env }),
      ),
    );
  }
  stores.add(path.join(root, "sessions", "sessions.json"));
  for (const store of stores) {
    if (isPathInside(root, store)) {
      archiveDirs.add(
        path.join(path.dirname(path.dirname(store)), "session-sqlite-import-archive"),
      );
    }
  }
  const references = new Map<string, RecoveryArtifactReference[]>();
  let manifestPaths: string[] = [];
  const artifacts: RecoveryCleanupArtifact[] = [];
  const missingOriginals = new Set<string>();
  const protectUnmanifested = (filePath: string, bytes: number, reason: string) => {
    artifacts.push({ path: filePath, runs: [], bytes, outcome: "protected", reason });
  };
  let supersededBefore = 0;
  const manifestsDir = resolveSessionSqliteMigrationRunsDir(params.env);
  if (hasSymbolicLinkInDirectoryPath(manifestsDir)) {
    artifacts.push({
      path: manifestsDir,
      runs: [],
      bytes: 0,
      outcome: "blocked",
      reason: "manifest-directory-alias",
    });
  } else {
    manifestPaths = params.scan
      ? [...params.scan.directory(manifestsDir)]
          .filter((entry) => entry.name.endsWith(".json") && !entry.name.endsWith(".failure.json"))
          .map((entry) => path.join(manifestsDir, entry.name))
      : listSessionSqliteMigrationManifestPaths(params.env);
    for (const manifestPath of manifestPaths) {
      if (params.scan && !params.scan.metadata(manifestPath)) {
        continue;
      }
      const stat = statMigrationPath(manifestPath);
      const manifest =
        stat?.isFile() && stat.nlink === 1
          ? readSessionSqliteMigrationManifest(manifestPath)
          : undefined;
      if (!manifest) {
        artifacts.push({
          path: manifestPath,
          runs: [],
          bytes: stat?.size ?? 0,
          outcome: "blocked",
          reason: "unreadable-manifest",
        });
        continue;
      }
      const run = { manifest, manifestPath };
      const consumed = collectRecordedConsumedArchives(manifest);
      for (const target of manifest.targets) {
        if (params.scan && !params.scan.available()) {
          break;
        }
        const expected = resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath);
        const trusted =
          isPathInside(root, target.sqlitePath) &&
          isPathInside(root, target.storePath) &&
          !hasSymbolicLinkInDirectoryPath(path.dirname(target.storePath)) &&
          !hasSymbolicLinkInDirectoryPath(path.dirname(target.sqlitePath)) &&
          (target.databaseIdentity ||
            (stores.has(target.storePath) &&
              (expected.agentId
                ? target.sqlitePath === expected.path && target.agentId === expected.agentId
                : path.dirname(target.sqlitePath) === path.dirname(expected.path))));
        for (const move of uniqueRestoreMoves(target)) {
          const refs = references.get(move.archivePath) ?? [];
          refs.push({
            run,
            target,
            move,
            trusted: Boolean(trusted),
            consumedByRestore: consumed.has(move.archivePath),
          });
          references.set(move.archivePath, refs);
        }
      }
    }
  }
  const updateRunIdOf = (ref: RecoveryArtifactReference) =>
    ref.target.databaseIdentity ? ref.run.manifest.updateRunId : undefined;
  let ownership: UpdateRunArtifactOwnership | undefined;
  if (
    params.readHistory !== false &&
    ([...references.values()].some((refs) => refs.some((ref) => ref.target.databaseIdentity)) ||
      params.updateReceipts)
  ) {
    const history = readCompletedUpdateHistory(params.env);
    supersededBefore = Math.max(
      history?.latestCompletedStartedAt ?? 0,
      history?.latestVerifiedFinishedAt ?? 0,
      params.committedTrialAt ?? 0,
    );
    ownership = createUpdateRunArtifactOwnership(
      history,
      [...references.entries()].flatMap(([archivePath, refs]) => {
        const current = statMigrationPath(archivePath, { bigint: true });
        const identity = refs[0]?.move.artifact?.identity;
        const intact =
          refs.every(
            (ref) =>
              classifyDoctorMigrationBackupPath(ref.target.sqlitePath, archivePath) === "full",
          ) &&
          current?.isFile() === true &&
          current.nlink === 1n &&
          identity !== undefined &&
          refs.every(
            (ref) =>
              ref.move.artifact !== undefined &&
              sameMigrationArtifact(ref.move.artifact.identity, identity),
          ) &&
          (["ino", "mtimeNs", "size"] as const).every(
            (key) => String(current[key]) === String(identity[key]),
          );
        const verify = () => {
          if (params.scan) {
            return false;
          }
          try {
            return sameMigrationArtifact(readMigrationArtifactIdentity(archivePath), identity!);
          } catch {
            return false;
          }
        };
        return intact
          ? refs.flatMap((ref): IntactUpdateBackup[] => {
              const runId = updateRunIdOf(ref);
              return runId ? [{ runId, database: ref.target.sqlitePath, verify }] : [];
            })
          : [];
      }),
      params.env,
    );
  }
  // A Doctor startup migration outside any update never gains a later completed update, so
  // its originals would wait forever. A newer verified full image of the same, unchanged
  // live database supersedes an older one; the newest one stays as the rollback point.
  const newestStartupBackups = new Map<string, { completedAt: number; verify: () => boolean }>();
  const startupBackupKey = (target: SessionSqliteMigrationTargetManifest) =>
    target.databaseIdentity
      ? `${target.sqlitePath}\0${target.databaseIdentity.dev}:${target.databaseIdentity.ino}`
      : undefined;
  // An older original whose release was interrupted still records its pending disposal, and
  // must stay releasable so the next run finishes it; only a retained original can be the newest.
  const startupBackupCompletedAt = (ref: RecoveryArtifactReference, resumable = false) => {
    const completedAt = Date.parse(ref.run.manifest.completedAt ?? "");
    const live = statMigrationPath(ref.target.sqlitePath, { bigint: true });
    const disposal = ref.move.artifact?.disposal.state;
    return ref.trusted &&
      ref.run.manifest.updateRunId === undefined &&
      Number.isFinite(completedAt) &&
      ref.target.validationBeforeArchive === "passed" &&
      ref.target.issues.every((issue) => isSessionSqliteMigrationWarning(issue)) &&
      ref.move.artifact?.classification === "repair-original" &&
      (disposal === "retained" || (resumable && disposal === "pending-disposal")) &&
      live?.isFile() === true &&
      String(live.dev) === ref.target.databaseIdentity?.dev &&
      String(live.ino) === ref.target.databaseIdentity?.ino
      ? completedAt
      : undefined;
  };
  for (const [archivePath, refs] of references) {
    const identity = refs[0]?.move.artifact?.identity;
    const current = statMigrationPath(archivePath, { bigint: true });
    if (
      !identity ||
      current?.isFile() !== true ||
      current.nlink !== 1n ||
      (["ino", "mtimeNs", "size"] as const).some(
        (key) => String(current[key]) !== String(identity[key]),
      )
    ) {
      continue;
    }
    for (const ref of refs) {
      const key = startupBackupKey(ref.target);
      const completedAt = startupBackupCompletedAt(ref);
      // Only a full image can stand in for an older one; a scoped image holds some tables.
      if (
        key === undefined ||
        completedAt === undefined ||
        classifyDoctorMigrationBackupPath(ref.target.sqlitePath, archivePath) !== "full" ||
        !sameMigrationArtifact(ref.move.artifact!.identity, identity)
      ) {
        continue;
      }
      if ((newestStartupBackups.get(key)?.completedAt ?? -Infinity) < completedAt) {
        let verified: boolean | undefined;
        newestStartupBackups.set(key, {
          completedAt,
          // Releasing an older image re-proves the newer one's content first. Each proof reads
          // the whole image, so it runs once per inventory however many older images it
          // supersedes, and every new inventory proves it afresh. Bounded status scans never
          // hash a backup, so eligibility stays unproven there.
          verify: () => {
            if (params.scan) {
              return false;
            }
            if (verified === undefined) {
              try {
                verified = sameMigrationArtifact(
                  readMigrationArtifactIdentity(archivePath),
                  identity,
                );
              } catch {
                verified = false;
              }
            }
            return verified;
          },
        });
      }
    }
  }
  const supersededByNewerStartupBackup = (refs: RecoveryArtifactReference[]) =>
    refs.every((ref) => {
      const key = startupBackupKey(ref.target);
      const completedAt = startupBackupCompletedAt(ref, true);
      const newest = key === undefined ? undefined : newestStartupBackups.get(key);
      return completedAt !== undefined && newest !== undefined && newest.completedAt > completedAt;
    }) && refs.every((ref) => newestStartupBackups.get(startupBackupKey(ref.target)!)!.verify());
  for (const [archivePath, refs] of references) {
    const evidence = resolveRecoveryArtifact(refs);
    const stat = refs.every((ref) => ref.trusted)
      ? statMigrationPath(archivePath, { bigint: true })
      : undefined;
    const claim =
      refs.every((ref) => ref.trusted) && evidence?.disposal.state === "pending-disposal"
        ? statMigrationPath(evidence.disposal.claimPath, { bigint: true })
        : undefined;
    const current = stat ?? claim;
    if (
      refs.every((ref) => ref.trusted) &&
      !current &&
      evidence?.disposal.state !== "pending-disposal"
    ) {
      missingOriginals.add(archivePath);
    }
    const item: RecoveryCleanupArtifact = {
      path: archivePath,
      runs: [...new Set(refs.map((ref) => ref.run.manifest.runId))],
      bytes: current?.isFile() ? Number(current.size) : 0,
      outcome: "candidate",
      reason: "producer-verified-original",
      consequence:
        "Permanently loses rollback to this original, including pre-repair branches and metadata.",
    };
    const classify = (outcome: Outcome, reason: string) => {
      item.outcome = outcome;
      item.reason = reason;
    };
    const ownerRunIds = [...new Set(refs.map(updateRunIdOf))];
    const runOutcome = ownerRunIds.some((runId) => runId !== undefined)
      ? ownerRunIds.length === 1
        ? (ownership?.classify(ownerRunIds[0]!, refs[0]!.target.sqlitePath) ?? {
            outcome: "protected" as const,
            reason: "unreadable-update-history",
          })
        : { outcome: "protected" as const, reason: "conflicting-update-run-owners" }
      : undefined;
    item.runs.push(...ownerRunIds.filter((runId): runId is string => runId !== undefined));
    if (runOutcome?.outcome === "candidate") {
      item.reason = runOutcome.reason;
    }
    const awaitsLaterUpdate =
      !runOutcome &&
      refs.some(
        ({ target, run }) =>
          target.databaseIdentity && !(supersededBefore > Date.parse(run.manifest.completedAt!)),
      );
    const superseded = awaitsLaterUpdate && supersededByNewerStartupBackup(refs);
    if (refs.some((ref) => !ref.trusted)) {
      classify("protected", "unsupported-target-ownership");
    } else if (refs.every((ref) => ref.move.artifact?.disposal.state === "disposed")) {
      classify(
        stat ? "protected" : "disposed",
        stat ? "recreated-after-disposal" : "intentionally-disposed",
      );
    } else if (refs.some((ref) => ref.consumedByRestore)) {
      classify("protected", "archive-consumed-by-restore");
    } else if (
      hasSymbolicLinkInDirectoryPath(path.dirname(archivePath)) ||
      (stat &&
        (!stat.isFile() ||
          (stat.nlink !== 1n && !isPendingMigrationArtifactClaim(archivePath, evidence))))
    ) {
      classify("blocked", "artifact-alias-or-nonregular");
    } else if (runOutcome && runOutcome.outcome !== "candidate") {
      classify(runOutcome.outcome, runOutcome.reason);
    } else if (
      refs.some(
        ({ run, target }) =>
          (!runOutcome &&
            (!run.manifest.completedAt || target.validationBeforeArchive !== "passed")) ||
          target.issues.some((issue) => !isSessionSqliteMigrationWarning(issue)),
      )
    ) {
      classify("protected", "incomplete-recovery-operation");
    } else if (refs.some(({ move }) => move.artifact?.classification === "protected")) {
      classify(
        "protected",
        refs.find((ref) => ref.move.artifact?.classification === "protected")!.move.artifact!
          .reason,
      );
    } else if (awaitsLaterUpdate && !superseded) {
      classify("protected", "awaiting-later-completed-update");
    } else if (refs.some(({ move }) => !move.artifact)) {
      classify("verification-required", "historical-manifest-without-import-proof");
    } else if (
      current &&
      evidence &&
      (["ino", "mtimeNs", "size"] as const).some(
        (key) => String(current[key]) !== String(evidence.identity[key]),
      )
    ) {
      classify("blocked", "artifact-metadata-changed");
    } else if (
      refs.some(({ move }) => !sameMigrationArtifact(move.artifact!.identity, evidence!.identity))
    ) {
      classify("blocked", "conflicting-artifact-identities");
    } else if (
      refs.some(({ move }) => {
        const receipt = move.artifact?.disposal;
        return (
          receipt?.state === "pending-disposal" &&
          evidence?.disposal.state === "pending-disposal" &&
          receipt.claimPath !== evidence.disposal.claimPath
        );
      })
    ) {
      classify("blocked", "conflicting-disposal-claims");
    } else if (
      !stat &&
      !refs.every(
        ({ move }) =>
          move.artifact?.disposal.state === "pending-disposal" ||
          move.artifact?.disposal.state === "disposed",
      )
    ) {
      classify("blocked", "unexpectedly-missing-artifact");
    } else if (!runOutcome && refs.some((ref) => isRecoveryDestinationReplaced(ref))) {
      classify("protected", "destination-replaced");
    } else if (refs.some(({ move }) => move.artifact?.disposal.state === "pending-disposal")) {
      item.reason = "resume-pending-disposal";
    }
    if (superseded && item.outcome === "candidate") {
      item.reason = "superseded-by-newer-verified-backup";
    }
    artifacts.push(item);
  }
  const recoveryDirectories = new Set([
    path.join(root, "state"),
    ...[...stores].flatMap((store) => [
      path.dirname(store),
      path.dirname(resolveUnsuffixedSqliteTargetFromSessionStorePath(store).path),
    ]),
    ...[...references.values()].flatMap((refs) =>
      refs.filter((ref) => ref.trusted).map((ref) => path.dirname(ref.target.sqlitePath)),
    ),
  ]);
  for (const directory of recoveryDirectories) {
    if (
      !isPathInside(root, directory) ||
      !statMigrationPath(directory)?.isDirectory() ||
      hasSymbolicLinkInDirectoryPath(directory)
    ) {
      continue;
    }
    for (const entry of entries(directory)) {
      if (
        !isMigrationArchiveArtifactName(entry.name) &&
        !entry.name.includes(".pre-doctor-") &&
        !/^.+\.pre-startup-migration-.+\.bak$/.test(entry.name) &&
        !(
          directory === path.join(root, "state") &&
          /^openclaw\.sqlite\.doctor-cron-\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.bak$/.test(
            entry.name,
          )
        )
      ) {
        continue;
      }
      const filePath = path.join(directory, entry.name);
      if (references.has(filePath)) {
        continue;
      }
      protectUnmanifested(
        filePath,
        entry.isFile() ? fs.lstatSync(filePath).size : 0,
        "unmanifested-recovery-original",
      );
    }
  }
  const knownArchivePaths = new Set(artifacts.map((item) => item.path));
  const pendingClaims = new Set<string>();
  for (const refs of references.values()) {
    for (const { move } of refs) {
      if (move.artifact?.disposal.state === "pending-disposal") {
        pendingClaims.add(move.artifact.disposal.claimPath);
      }
    }
  }
  for (const directory of archiveDirs) {
    if (!statMigrationPath(directory)?.isDirectory() || hasSymbolicLinkInDirectoryPath(directory)) {
      continue;
    }
    for (const item of entries(directory)) {
      const filePath = path.join(directory, item.name);
      if (knownArchivePaths.has(filePath) || pendingClaims.has(filePath)) {
        continue;
      }
      knownArchivePaths.add(filePath);
      protectUnmanifested(
        filePath,
        item.isFile() ? fs.lstatSync(filePath).size : 0,
        "unmanifested-artifact",
      );
    }
  }
  if (
    artifacts.some(
      (item) => item.reason === "unreadable-manifest" || item.reason === "manifest-directory-alias",
    )
  ) {
    for (const item of artifacts) {
      if (item.outcome === "candidate" || item.outcome === "verification-required") {
        item.outcome = "blocked";
        item.reason = "unreadable-recovery-dependencies";
      }
    }
  }
  if (params.scan?.incomplete) {
    for (const item of artifacts) {
      if (item.outcome === "candidate" || item.outcome === "verification-required") {
        item.outcome = "protected";
        item.reason = "incomplete-recovery-inventory";
      }
    }
  }
  protectRecoveryDependencies(artifacts, references);
  return {
    artifacts,
    references,
    manifestPaths,
    ...(ownership ? { ownership } : {}),
    report: summarizeRecoveryCleanup(
      root,
      artifacts.filter((item) => !missingOriginals.has(item.path)),
      "preview",
      missingOriginals.size,
    ),
  };
}

export function protectRecoveryDependencies(
  artifacts: RecoveryCleanupArtifact[],
  refs: Map<string, RecoveryArtifactReference[]>,
  adoptions?: ReadonlyMap<RecoveryArtifactReference, MigrationArtifact>,
): void {
  const active = (ref: RecoveryArtifactReference) =>
    (!ref.consumedByRestore || statMigrationPath(ref.move.archivePath) !== undefined) &&
    ref.move.artifact?.disposal.state !== "disposed";
  const bySource = new Map<string, string[]>();
  const dependents = new Map<string, Set<string>>();
  for (const [archive, references] of refs) {
    for (const ref of references.filter(active)) {
      const paths = bySource.get(ref.move.sourcePath) ?? [];
      paths.push(archive);
      bySource.set(ref.move.sourcePath, paths);
    }
  }
  const connect = (from: string, to: string) => {
    const paths = dependents.get(from) ?? new Set<string>();
    paths.add(to);
    dependents.set(from, paths);
  };
  const backupGroups = new Map<string, string>();
  for (const [archive, references] of refs) {
    for (const ref of references.filter(active)) {
      if (ref.target.databaseIdentity) {
        const sibling = backupGroups.get(ref.run.manifestPath);
        if (sibling) {
          connect(archive, sibling);
          connect(sibling, archive);
        } else {
          backupGroups.set(ref.run.manifestPath, archive);
        }
      }
      const dependencies =
        (ref.move.artifact ?? adoptions?.get(ref))?.dependencies ??
        (ref.move.kind === "legacy-store"
          ? uniqueRestoreMoves(ref.target)
              .filter((move) => move.kind === "transcript")
              .map((move) => move.sourcePath)
          : []);
      for (const source of dependencies) {
        for (const dependency of bySource.get(source) ?? []) {
          connect(archive, dependency);
          if (ref.move.kind === "legacy-store") {
            connect(dependency, archive);
          }
        }
      }
    }
  }
  const byPath = new Map(artifacts.map((item) => [item.path, item]));
  const retained = artifacts.filter(
    (item) =>
      item.outcome !== "candidate" &&
      item.outcome !== "verification-required" &&
      item.outcome !== "disposed" &&
      item.outcome !== "removed",
  );
  for (const item of retained) {
    for (const dependency of dependents.get(item.path) ?? []) {
      const candidate = byPath.get(dependency);
      if (candidate?.outcome !== "candidate" && candidate?.outcome !== "verification-required") {
        continue;
      }
      candidate.outcome = "protected";
      candidate.reason = "retained-recovery-dependency";
      retained.push(candidate);
    }
  }
}

export function summarizeRecoveryCleanup(
  stateDir: string,
  artifacts: RecoveryCleanupArtifact[],
  status: "preview" | "refused" | "complete" | "blocked",
  missingOriginals = 0,
) {
  const totals = {
    candidateBytes: 0,
    verificationRequiredBytes: 0,
    protectedBytes: 0,
    blockedBytes: 0,
    removedBytes: 0,
    removedFiles: 0,
  };
  const byteTotals: Partial<Record<Outcome, keyof typeof totals>> = {
    candidate: "candidateBytes",
    "verification-required": "verificationRequiredBytes",
    protected: "protectedBytes",
    blocked: "blockedBytes",
    failed: "blockedBytes",
  };
  for (const item of artifacts) {
    const total = byteTotals[item.outcome];
    if (total) {
      totals[total] += item.bytes;
    }
    if (item.removedBytes !== undefined) {
      totals.removedBytes += item.removedBytes;
      totals.removedFiles += 1;
    }
  }
  return { stateDir, artifacts, totals, status, missingOriginals };
}

function readUpdateCleanupInventory(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  scan?: RecoveryInventoryScan;
  readHistory?: boolean;
  committedTrialAt?: number;
}) {
  const stateDir = path.dirname(
    canonicalMigrationFilePath(path.join(resolveStateDir(params.env), "anchor")),
  );
  const agentDirectories = listAgentIds(params.cfg).map((agentId) =>
    resolveEffectiveAgentDir(params.cfg, agentId, { env: params.env }),
  );
  const families = scanDisplacedDatabases(stateDir, params.scan, agentDirectories);
  const inventory = collectRecoveryInventory({
    ...params,
    updateReceipts: families.some((family) => family.receipt !== undefined),
  });
  const captures = collectUpdateCaptureInventory({
    stateDir: inventory.report.stateDir,
    env: params.env,
    scan: params.scan,
    readHistory: params.readHistory,
  });
  const snapshots = collectUpdateDatabaseSnapshots(params);
  const displaced = classifyDisplacedDatabases(families, inventory.ownership);
  if (params.scan?.incomplete) {
    for (const item of displaced.artifacts) {
      if (item.outcome === "candidate") {
        item.outcome = "protected";
        item.reason = "incomplete-recovery-inventory";
        displaced.retirement.delete(item.path);
      }
    }
  }
  return {
    ...inventory,
    captureIdentities: new Map([...captures.identities, ...snapshots.identities]),
    displacedRetirement: displaced.retirement,
    report: summarizeRecoveryCleanup(
      inventory.report.stateDir,
      [
        ...inventory.report.artifacts,
        ...captures.artifacts,
        ...snapshots.artifacts,
        ...displaced.artifacts,
      ],
      "preview",
      inventory.report.missingOriginals,
    ),
  };
}

export async function collectUpdateCleanupInventoryAsync(
  params: Parameters<typeof readUpdateCleanupInventory>[0] & { current?: true },
) {
  if (params.readHistory === false) {
    return readUpdateCleanupInventory(params);
  }
  const prefix = resolvePrefix(params.env);
  const admitted = params.scan?.metadata(path.join(prefix, "releases", ".trial")) ?? true;
  const trial = admitted ? await readTrial(prefix).catch(() => null) : null;
  const committed = trial?.phase === "committed" && trial.outcome?.status === "succeeded";
  const committedTrialAt = committed && Number.isFinite(trial.createdAt) ? trial.createdAt : 0;
  const read = () =>
    withArtifactPreservingStateReads(() =>
      withOpenClawStateDatabaseReadSnapshot(
        async () => {
          await getActiveOpenClawStateDatabaseReadSnapshotAsync({ env: params.env });
          return readUpdateCleanupInventory({ ...params, committedTrialAt });
        },
        { env: params.env },
      ),
    );
  return params.current ? withCurrentOpenClawStateReadScope({ env: params.env }, read) : read();
}

export async function inspectSessionSqliteRecovery(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<RecoveryCleanupReport> {
  return (await collectUpdateCleanupInventoryAsync({ ...params, current: true })).report;
}
