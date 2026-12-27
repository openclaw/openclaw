import fsSync, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "./errors.js";
import { retainMutationAuthority } from "./mutation-authority.js";
import { isLegacyPackageBackupName } from "./package-update-backup-paths.js";
import {
  assertPackagePathIdentity,
  discardPackageUpdateBackup,
  discardPackageLauncherBackup,
  type PackageLauncherBackup,
} from "./package-update-filesystem.js";
import type { PackageRootIntegrityFingerprint } from "./package-update-integrity.js";
import type { createNpmPackageRootLinkLifecycle } from "./package-update-npm-root.js";
import type { createPublicationOwner } from "./package-update-publication-owner.js";
import { PackageUpdateActivationError } from "./package-update-swap-contract.js";
import { UPDATE_CLEANUP_BUDGET_MS } from "./update-maintenance.js";
import type { UpdateStepResult } from "./update-step-result.js";
import {
  createSystemPackageOwnershipInspection,
  PKG_INSPECTION_TIMEOUT_MS,
} from "./update-system-package-ownership.js";

type RetireLegacyPackageBackups = (
  assertCurrent: () => void,
  cleanupDeadlineAtMs: number,
) => Promise<string[]>;

export async function captureLegacyPackageBackupRetirement(
  globalRoot: string,
  assertCaller = () => {},
): Promise<RetireLegacyPackageBackups> {
  const assertCurrent = retainMutationAuthority(assertCaller);
  const warnings: string[] = [];
  let captured:
    | { root: string; parent: BigIntStats; entries: Array<{ path: string; identity: BigIntStats }> }
    | undefined;
  try {
    assertCurrent();
    const root = fsSync.realpathSync(globalRoot);
    const parent = fsSync.lstatSync(root, { bigint: true });
    const names = await fs.readdir(root);
    assertCurrent();
    assertPackagePathIdentity(root, parent);
    const entries = names.filter(isLegacyPackageBackupName).flatMap((name) => {
      const entry = path.join(root, name);
      const identity = fsSync.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      return identity && (identity.isDirectory() || identity.isSymbolicLink())
        ? [{ path: entry, identity }]
        : [];
    });
    captured = { root, parent, entries };
  } catch (error) {
    assertCurrent();
    warnings.push(
      `Historical package backups were not inspected in ${globalRoot}; retained for later cleanup: ${formatErrorMessage(error)}`,
    );
  }
  return async (assertRetirementOwner: () => void, cleanupDeadlineAtMs: number) => {
    const assertOwner = retainMutationAuthority(assertRetirementOwner);
    assertOwner();
    const messages = [...warnings];
    if (!captured) {
      return messages;
    }
    const { root, parent, entries } = captured;
    const inspectionDeadlineAtMs = Math.min(
      cleanupDeadlineAtMs,
      performance.now() + resolveTimeoutMs("infra.pkg-inspection", PKG_INSPECTION_TIMEOUT_MS),
    );
    for (const entry of entries) {
      try {
        assertOwner();
        const remainingMs = Math.floor(inspectionDeadlineAtMs - performance.now());
        if (remainingMs <= 0) {
          messages.push(
            `Historical package backups retained in ${root}: system package inspection budget expired`,
          );
          break;
        }
        const inspection = createSystemPackageOwnershipInspection(remainingMs);
        if (entry.identity.isSymbolicLink()) {
          await inspection.assertEntryUnowned(entry.path);
        } else {
          await inspection.assertUnowned(entry.path);
        }
        const message = await discardPackageUpdateBackup(
          entry.path,
          "historical package backup",
          root,
          () => {
            assertOwner();
            if (fsSync.realpathSync(globalRoot) !== root) {
              throw new Error("Global package directory changed before historical backup cleanup");
            }
            assertPackagePathIdentity(root, parent);
            if (fsSync.lstatSync(entry.path, { throwIfNoEntry: false })) {
              assertPackagePathIdentity(entry.path, entry.identity);
            }
          },
          cleanupDeadlineAtMs,
        );
        if (message) {
          messages.push(message);
        }
      } catch (error) {
        assertOwner();
        messages.push(
          `Historical package backup retained at ${entry.path}: ${formatErrorMessage(error)}`,
        );
      }
    }
    assertOwner();
    return messages;
  };
}

export async function retireRefusedPackageSwap(
  activation: Pick<ReturnType<typeof createPublicationOwner>, "disarmRollback" | "retireVerified">,
  refusal: unknown,
  onWarning: (message: string | undefined) => void,
): Promise<void> {
  try {
    await activation.disarmRollback();
    onWarning(await activation.retireVerified());
  } catch (retirementError) {
    throw new PackageUpdateActivationError(
      new AggregateError(
        [refusal, retirementError],
        "Package activation was refused and its prepared publication could not be retired.",
        { cause: refusal },
      ),
    );
  }
}

export async function retireVerifiedPackageSwap(params: {
  activation: { retireVerified: () => Promise<string | undefined> } | undefined;
  rootLink: Awaited<ReturnType<typeof createNpmPackageRootLinkLifecycle>> | undefined;
  hadPackage: boolean;
  previousRoot: PackageRootIntegrityFingerprint | undefined;
  backupRoot: string;
  databaseBackupRoot: string | undefined;
  discardDatabaseCaptures?: () => Promise<void>;
  retireLegacyBackups?: RetireLegacyPackageBackups;
  launchers: PackageLauncherBackup;
  packageBackedUp: boolean;
  globalRoot: string;
  assertCurrent: () => void;
  step: (
    exitCode: number,
    stdoutTail: string | null,
    stderrTail: string | null,
  ) => UpdateStepResult;
}): Promise<UpdateStepResult | undefined> {
  const {
    activation,
    rootLink,
    hadPackage,
    previousRoot,
    backupRoot,
    launchers,
    packageBackedUp,
    assertCurrent,
    step,
  } = params;
  const messages: string[] = [];
  const assertRetirementCurrent = retainMutationAuthority(assertCurrent);
  const cleanupStartedAt = performance.now();
  const cleanupDeadlineAtMs =
    cleanupStartedAt + resolveTimeoutMs("infra.update-cleanup-budget", UPDATE_CLEANUP_BUDGET_MS);
  const pendingCleanup = (retained: string[]): UpdateStepResult => ({
    ...step(1, null, retained.join("\n")),
    name: "package-backup-retention",
    durationMs: Math.round(performance.now() - cleanupStartedAt),
    advisory: {
      kind: "recoverable-maintenance" as const,
      message: `Installation verification succeeded; backup cleanup remains pending. ${retained.join("\n")}. Inspect retained paths before removing obsolete backups manually.`,
    },
  });
  if (activation) {
    const retained = await activation.retireVerified();
    if (retained) {
      messages.push(retained);
    }
    assertRetirementCurrent();
  } else {
    const linkRetention =
      rootLink && packageBackedUp ? await rootLink.retire(assertRetirementCurrent) : null;
    assertRetirementCurrent();
    if (linkRetention?.obsolete) {
      const alsoRetained = (label: string, target: string | undefined) =>
        target && fsSync.existsSync(target) ? [`${label} also retained at ${target}`] : [];
      return pendingCleanup([
        `${linkRetention.message} (a link to a checkout: remove the link itself, never recursively)`,
        ...alsoRetained("shim backup", launchers.backupDir),
        ...alsoRetained(
          "pre-migration database snapshots",
          params.databaseBackupRoot && `${params.databaseBackupRoot}.databases`,
        ),
      ]);
    }
    if (linkRetention) {
      return { ...step(1, null, linkRetention.message), name: "package-backup-retention" };
    }
    if (hadPackage && previousRoot?.kind !== "link") {
      const message = await discardPackageUpdateBackup(
        backupRoot,
        "old package",
        params.globalRoot,
        assertRetirementCurrent,
        cleanupDeadlineAtMs,
      );
      if (message) {
        messages.push(message);
      }
    }
    const launcherCleanup = await discardPackageLauncherBackup(
      launchers,
      params.globalRoot,
      assertRetirementCurrent,
      cleanupDeadlineAtMs,
    );
    if (launcherCleanup) {
      messages.push(launcherCleanup);
    }
  }
  if (params.databaseBackupRoot) {
    const snapshots = `${params.databaseBackupRoot}.databases`;
    const pending = await params.discardDatabaseCaptures?.().then(
      () => undefined,
      (error: unknown) =>
        `PostgreSQL capture cleanup remains pending at ${snapshots}: ${formatErrorMessage(error)}`,
    );
    assertRetirementCurrent();
    const message =
      pending ??
      (await discardPackageUpdateBackup(
        snapshots,
        "pre-migration database snapshots",
        params.globalRoot,
        assertRetirementCurrent,
        cleanupDeadlineAtMs,
      ));
    if (message) {
      messages.push(message);
    }
  }
  if (params.retireLegacyBackups) {
    messages.push(
      ...(await params.retireLegacyBackups(assertRetirementCurrent, cleanupDeadlineAtMs)),
    );
  }
  assertRetirementCurrent();
  return messages.length ? pendingCleanup(messages) : undefined;
}
