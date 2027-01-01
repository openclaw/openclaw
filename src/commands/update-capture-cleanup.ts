import fs from "node:fs";
import path from "node:path";
import { readRootStructuredFileSync } from "@openclaw/fs-safe/json";
import { collectStandaloneDoctorCaptures } from "../infra/doctor-capture-retention.js";
import { hasErrnoCode, isMissingPathError } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hasSymbolicLinkInDirectoryPath } from "../infra/session-sqlite-migration-manifest.js";
import { resolveUpdateCaptureRoot } from "../infra/update-capture-paths.js";
import { UPDATE_CAPTURE_PRIVACY_MARKER } from "../infra/update-capture-privacy-marker.js";
import { captureScopes } from "../infra/update-recovery-backup-reader.js";
import { isNeverActivatedFailedUpdate } from "../infra/update-run-activation.js";
import { getUpdateRun, listUpdateRuns } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { isUpdateRecoveryPending } from "../infra/update-run-recovery-schema.js";
import { inspectUpdateRecoveries, loadUpdateRecovery } from "../infra/update-run-recovery.js";
import { isUpdateRunVerificationConfirmed } from "../infra/update-run-verification.js";
import {
  parseUpdateRecoveryBackupManifest,
  type UpdateRecoveryBackupManifest,
} from "./backup-verify-manifest.js";
import type { RecoveryInventoryScan } from "./recovery-inventory-scan.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";

type CaptureIdentity = { dev: bigint; ino: bigint };

export function isVerifiedSuccessfulUpdate(run: UpdateRunRecord): boolean {
  return (
    run.status === "succeeded" &&
    run.finishedAtMs !== null &&
    (isUpdateRunVerificationConfirmed(run.verification) || run.confirmedAtMs != null)
  );
}

export function isUnchangedUpdate(run: UpdateRunRecord): boolean {
  return run.status === "skipped" && run.reason === "already-current" && run.finishedAtMs !== null;
}

export function readCompletedUpdateHistory(env: NodeJS.ProcessEnv) {
  try {
    const completed = listUpdateRuns({ limit: 100, succeeded: true }, { env });
    const [latest] = completed;
    const verified = completed.find(
      (run) => run.finishedAtMs !== null && isUpdateRunVerificationConfirmed(run.verification),
    );
    const verifiedSuccess = completed.find(isVerifiedSuccessfulUpdate);
    const runs = listUpdateRuns({ limit: 100 }, { env });
    return {
      runs,
      latestCompletedStartedAt: latest && latest.finishedAtMs !== null ? latest.createdAtMs : 0,
      latestVerifiedStartedAt: verified?.createdAtMs ?? 0,
      latestVerifiedFinishedAt: verifiedSuccess?.finishedAtMs ?? 0,
      latestVerifiedSuccessStartedAt: verifiedSuccess?.createdAtMs ?? 0,
      hasUnfinishedRun: runs.some((run) => run.status === "running" || run.finishedAtMs === null),
      hasPendingRecovery: inspectUpdateRecoveries({ env }).some(({ record }) =>
        isUpdateRecoveryPending(record),
      ),
    };
  } catch {
    return undefined;
  }
}

export function logicalBytes(directory: string): number {
  let bytes = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    bytes += entry.isDirectory() ? logicalBytes(entryPath) : fs.lstatSync(entryPath).size;
  }
  return bytes;
}

function classifyCapture(
  directory: string,
  run: UpdateRunRecord,
  latestCompletedStartedAt: number,
  latestVerifiedStartedAt: number,
  latestVerifiedSuccessStartedAt: number,
  env: NodeJS.ProcessEnv,
): Pick<RecoveryCleanupArtifact, "outcome" | "reason"> {
  if (run.status === "running" || run.finishedAtMs === null) {
    return { outcome: "protected", reason: "unfinished-update-run" };
  }
  const recovery = loadUpdateRecovery(run.runId, { env });
  if (recovery && isUpdateRecoveryPending(recovery)) {
    return { outcome: "protected", reason: "pending-update-recovery" };
  }
  if (isNeverActivatedFailedUpdate(run)) {
    return { outcome: "candidate", reason: "never-activated-update-capture" };
  }
  if (isUnchangedUpdate(run)) {
    return { outcome: "candidate", reason: "unchanged-update-capture" };
  }
  const sealed =
    fs.existsSync(path.join(directory, "manifest.json")) &&
    !fs.existsSync(path.join(directory, "manifest.json.partial"));
  const capture = run.origin.updateRecoveryCapture;
  if (
    sealed &&
    (run.status === "failed" || run.status === "rolled-back") &&
    latestVerifiedSuccessStartedAt > run.createdAtMs &&
    latestVerifiedSuccessStartedAt >= run.finishedAtMs
  ) {
    return { outcome: "candidate", reason: "superseded-by-verified-update" };
  }
  if (
    sealed &&
    (run.status === "failed" || run.status === "rolled-back") &&
    !capture?.restored &&
    !capture?.forwardResolution &&
    !capture?.retirement
  ) {
    return { outcome: "protected", reason: "unresolved-failed-update" };
  }
  if ((sealed ? latestCompletedStartedAt : latestVerifiedStartedAt) > run.finishedAtMs) {
    return {
      outcome: "candidate",
      reason: sealed ? "superseded-update-capture" : "unsealed-update-capture",
    };
  }
  if (isVerifiedSuccessfulUpdate(run)) {
    return { outcome: "candidate", reason: "verified-update-capture" };
  }
  return {
    outcome: "protected",
    reason: sealed ? "awaiting-later-completed-update" : "awaiting-later-verified-update",
  };
}

export function collectUpdateCaptureInventory(params: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
  scan?: RecoveryInventoryScan;
  readHistory?: boolean;
  measureBytes?: boolean;
}) {
  const artifacts: RecoveryCleanupArtifact[] = [];
  const identities = new Map<string, CaptureIdentity>();
  const scopes = new Set([params.stateDir, ...captureScopes(params.env).keys()]);
  for (const stateDir of scopes) {
    if (params.scan && !params.scan.available()) {
      break;
    }
    const inventory = collectCaptureRootInventory({ ...params, stateDir });
    artifacts.push(...inventory.artifacts);
    for (const [directory, identity] of inventory.identities) {
      identities.set(directory, identity);
    }
  }
  return { artifacts, identities };
}

function collectCaptureRootInventory(params: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
  scan?: RecoveryInventoryScan;
  readHistory?: boolean;
  measureBytes?: boolean;
}) {
  const root = resolveUpdateCaptureRoot(params.stateDir);
  const artifacts: RecoveryCleanupArtifact[] = [];
  const identities = new Map<string, CaptureIdentity>();
  let rootStat: fs.Stats | undefined;
  try {
    rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  } catch (error) {
    if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
      artifacts.push({
        kind: "update-capture",
        path: root,
        runs: [],
        bytes: 0,
        outcome: "protected",
        reason: "unreadable-capture-root",
      });
      return { artifacts, identities };
    }
    throw error;
  }
  if (!rootStat) {
    return { artifacts, identities };
  }
  if (!rootStat.isDirectory() || hasSymbolicLinkInDirectoryPath(root)) {
    artifacts.push({
      kind: "update-capture",
      path: root,
      runs: [],
      bytes: 0,
      outcome: "blocked",
      reason: "capture-directory-alias",
    });
    return { artifacts, identities };
  }
  const history = params.readHistory === false ? undefined : readCompletedUpdateHistory(params.env);
  let rootEntries: readonly fs.Dirent[];
  try {
    rootEntries = params.scan
      ? [...params.scan.directory(root)]
      : fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
      artifacts.push({
        kind: "update-capture",
        path: root,
        runs: [],
        bytes: 0,
        outcome: "protected",
        reason: "unreadable-capture-root",
      });
      return { artifacts, identities };
    }
    throw error;
  }
  const doctorMetadataComplete =
    !params.scan ||
    rootEntries
      .filter((entry) => entry.name.startsWith("doctor-"))
      .every((entry) => params.scan!.metadata(path.join(root, entry.name, "manifest.json")));
  const standalone =
    params.readHistory === false || !doctorMetadataComplete || params.scan?.incomplete
      ? new Map<string, { eligible: boolean; reason: string }>()
      : collectStandaloneDoctorCaptures(params).captures;
  const entries = rootEntries
    .filter((entry) => entry.name !== UPDATE_CAPTURE_PRIVACY_MARKER)
    .toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (params.scan && !params.scan.available()) {
      break;
    }
    const directory = path.join(root, entry.name);
    const item: RecoveryCleanupArtifact = {
      kind: "update-capture",
      path: directory,
      runs: [],
      bytes: 0,
      outcome: "protected",
      reason: "unmanifested-update-capture",
    };
    artifacts.push(item);
    if (!entry.isDirectory()) {
      if (entry.isFile() && params.measureBytes !== false) {
        try {
          item.bytes = fs.lstatSync(directory).size;
        } catch (error) {
          if (!hasErrnoCode(error, "EACCES") && !hasErrnoCode(error, "EPERM")) {
            throw error;
          }
        }
      }
      continue;
    }
    item.bytes =
      params.measureBytes === false
        ? 0
        : params.scan
          ? params.scan.logicalBytes(directory)
          : logicalBytes(directory);
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(entry.name)) {
      continue;
    }
    let marked: boolean;
    try {
      marked =
        fs
          .lstatSync(path.join(directory, UPDATE_CAPTURE_PRIVACY_MARKER), {
            throwIfNoEntry: false,
          })
          ?.isFile() === true;
    } catch (error) {
      if (isMissingPathError(error)) {
        marked = false;
      } else if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
        item.captureSource = entry.name.startsWith("doctor-") ? "doctor" : "update";
        item.detail = formatErrorMessage(error);
        continue;
      } else {
        throw error;
      }
    }
    if (!marked) {
      continue;
    }
    item.captureSource = entry.name.startsWith("doctor-") ? "doctor" : "update";
    if (!history) {
      item.reason = "unreadable-update-history";
      continue;
    }
    try {
      const run =
        history.runs.find((candidate) => candidate.runId === entry.name) ??
        getUpdateRun(entry.name, { env: params.env });
      const doctor = standalone.get(directory);
      if (!run && !doctor) {
        const incomplete =
          !fs.existsSync(path.join(directory, "manifest.json")) ||
          fs.existsSync(path.join(directory, "manifest.json.partial"));
        if (incomplete) {
          item.detail =
            "No matching run; explicit retirement requires a later verified successful update and settled recovery.";
          if (
            !history.hasPendingRecovery &&
            history.latestVerifiedStartedAt > fs.lstatSync(directory).mtimeMs
          ) {
            item.reason = "superseded-unsealed-capture";
            item.detail =
              "Historical incomplete capture superseded by a later verified successful update. Retire only with an explicit --include-unmanifested path.";
          }
          continue;
        }
        if (entry.name.startsWith("doctor-")) {
          continue;
        }
        if (params.scan && !params.scan.metadata(path.join(directory, "manifest.json"))) {
          continue;
        }
        const manifest = readRootStructuredFileSync<UpdateRecoveryBackupManifest>({
          rootDir: directory,
          relativePath: "manifest.json",
          boundaryLabel: "update capture",
          rejectHardlinks: true,
          maxBytes: 128 * 1024 * 1024,
          parse: parseUpdateRecoveryBackupManifest,
        });
        if (manifest.ok && manifest.value.runId === entry.name) {
          item.reason = "orphan-update-capture";
          item.detail = `Sealed update capture created ${manifest.value.createdAt}; no matching update run. Retire only with an explicit --include-unmanifested path.`;
        }
        continue;
      }
      item.runs = [entry.name];
      Object.assign(
        item,
        doctor
          ? { outcome: doctor.eligible ? "candidate" : "protected", reason: doctor.reason }
          : classifyCapture(
              directory,
              run!,
              history.latestCompletedStartedAt,
              history.latestVerifiedStartedAt,
              history.latestVerifiedSuccessStartedAt,
              params.env,
            ),
      );
      if (item.outcome === "candidate") {
        item.detail = doctor ? "standalone Doctor capture" : `update ${run!.status}`;
        item.consequence =
          "Permanently deletes this original-state capture and any recovery generations inside it.";
        const stat = fs.lstatSync(directory, { bigint: true });
        identities.set(directory, { dev: stat.dev, ino: stat.ino });
      }
    } catch (error) {
      Object.assign(item, {
        outcome: "protected",
        reason: "unreadable-update-history",
        detail: String(error),
      });
    }
  }
  return { artifacts, identities };
}

export async function retireUpdateCaptures(params: {
  selected: RecoveryCleanupArtifact[];
  identities: ReadonlyMap<string, CaptureIdentity>;
  assertCurrent: () => void;
  beforeRemove?: (item: RecoveryCleanupArtifact) => Promise<void>;
  onProgress?: (item: RecoveryCleanupArtifact, index: number) => void;
}): Promise<void> {
  for (const [index, item] of params.selected.entries()) {
    try {
      params.onProgress?.(item, index);
      params.assertCurrent();
      const expected = params.identities.get(item.path);
      const current = fs.lstatSync(item.path, { bigint: true });
      if (
        !expected ||
        hasSymbolicLinkInDirectoryPath(item.path) ||
        !current.isDirectory() ||
        current.dev !== expected.dev ||
        current.ino !== expected.ino
      ) {
        throw new Error("directory changed after selection");
      }
      await params.beforeRemove?.(item);
      params.assertCurrent();
      for (const name of fs.readdirSync(item.path)) {
        if (name !== UPDATE_CAPTURE_PRIVACY_MARKER) {
          params.assertCurrent();
          await fs.promises.rm(path.join(item.path, name), { recursive: true });
        }
      }
      params.assertCurrent();
      await fs.promises.rm(item.path, { recursive: true });
      item.outcome = "removed";
      item.removedBytes = item.bytes;
      item.reason = `${item.kind}-retired`;
    } catch (error) {
      item.outcome = "failed";
      item.reason = `${item.kind}-retirement-failed`;
      item.detail = String(error);
    }
  }
}
