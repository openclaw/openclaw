import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveRequiredHomeDir, resolveUserPath } from "../infra/home-dir.js";
import { hasSymbolicLinkInDirectoryPath } from "../infra/session-sqlite-migration-manifest.js";
import { readUpdateDatabaseSnapshotReceipt } from "../infra/update-database-snapshot-receipt.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { isUpdateRecoveryPending } from "../infra/update-run-recovery-schema.js";
import { loadUpdateRecovery } from "../infra/update-run-recovery.js";
import { isGitRuntimeStagingName } from "../infra/update-runtime-staging.js";
import type { RecoveryInventoryScan } from "./recovery-inventory-scan.js";
import { logicalBytes, readCompletedUpdateHistory } from "./update-capture-cleanup.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";

function isSnapshotName(name: string): boolean {
  return (
    /^\.openclaw\.package-backup-\d+-\d+\.databases$/u.test(name) ||
    (name.endsWith(".databases") && isGitRuntimeStagingName(name.slice(0, -".databases".length)))
  );
}

export function collectUpdateDatabaseSnapshots(params: {
  env: NodeJS.ProcessEnv;
  scan?: RecoveryInventoryScan;
  readHistory?: boolean;
}) {
  const artifacts: RecoveryCleanupArtifact[] = [];
  const identities = new Map<string, { dev: bigint; ino: bigint }>();
  const history = params.readHistory === false ? undefined : readCompletedUpdateHistory(params.env);
  if (!history) {
    return { artifacts, identities };
  }
  const owners = new Map<string, UpdateRunRecord>();
  const homes = new Set(
    [resolveRequiredHomeDir(params.env), params.env.HOME, params.env.USERPROFILE].flatMap((home) =>
      home ? [path.resolve(home)] : [],
    ),
  );
  for (const run of history.runs) {
    const recorded = readUpdateDatabaseSnapshotReceipt(run);
    const directory = !recorded?.startsWith("~")
      ? recorded
      : homes.size === 1
        ? resolveUserPath(recorded, params.env)
        : undefined;
    if (
      directory &&
      path.isAbsolute(directory) &&
      isSnapshotName(path.basename(directory)) &&
      !owners.has(directory)
    ) {
      owners.set(directory, run);
    }
  }
  const directories = new Set(owners.keys());
  for (const parent of new Set([...owners.keys()].map((directory) => path.dirname(directory)))) {
    try {
      if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
        continue;
      }
      for (const entry of params.scan?.directory(parent) ??
        fs.readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && isSnapshotName(entry.name)) {
          directories.add(path.join(parent, entry.name));
        }
      }
    } catch {}
  }
  for (const directory of [...directories].toSorted()) {
    if (params.scan && !params.scan.available()) {
      break;
    }
    let stat: fs.BigIntStats | undefined;
    let bytes: number;
    try {
      stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isDirectory() || hasSymbolicLinkInDirectoryPath(directory)) {
        continue;
      }
      bytes = params.scan ? params.scan.logicalBytes(directory) : logicalBytes(directory);
    } catch {
      continue;
    }
    const run = owners.get(directory);
    const item: RecoveryCleanupArtifact = {
      kind: "database-snapshot",
      path: directory,
      runs: run ? [run.runId] : [],
      bytes,
      outcome: "protected",
      reason: "orphan-database-snapshot",
    };
    artifacts.push(item);
    if (!run) {
      item.detail = "No listed update run recorded this snapshot directory.";
      continue;
    }
    if (run.status === "running" || run.finishedAtMs === null) {
      item.reason = "unfinished-update-run";
      continue;
    }
    try {
      const recovery = loadUpdateRecovery(run.runId, { env: params.env });
      if (recovery && isUpdateRecoveryPending(recovery)) {
        item.reason = "pending-update-recovery";
      } else if (
        history.latestVerifiedSuccessStartedAt > run.createdAtMs &&
        history.latestVerifiedSuccessStartedAt >= run.finishedAtMs
      ) {
        Object.assign(item, {
          outcome: "candidate",
          reason: "superseded-by-verified-update",
          detail: `update ${run.status}`,
          consequence:
            "Permanently deletes the pre-migration database copies this update kept for restoring its previous version.",
        });
        identities.set(directory, { dev: stat.dev, ino: stat.ino });
      } else {
        item.reason = "awaiting-later-verified-update";
      }
    } catch (error) {
      Object.assign(item, { reason: "unreadable-update-history", detail: String(error) });
    }
  }
  return { artifacts, identities };
}

export async function discardDatabaseSnapshotServerCaptures(
  directory: string,
  config: OpenClawConfig,
): Promise<void> {
  const exports: string[] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const child = path.join(current, entry.name);
      if (entry.name.endsWith(".postgres") && fs.existsSync(path.join(child, "manifest.json"))) {
        exports.push(child);
      } else {
        visit(child);
      }
    }
  };
  visit(directory);
  if (exports.length === 0) {
    return;
  }
  try {
    const { discardPostgresSchemaCaptures } = await import("../snapshot/database-backup.js");
    await discardPostgresSchemaCaptures(config, exports);
  } catch (error) {
    throw new Error(
      `PostgreSQL capture cleanup remains pending at ${directory}: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}
