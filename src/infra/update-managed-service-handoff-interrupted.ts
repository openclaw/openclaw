import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  isPackageActivationComplete,
  openPackageActivationJournal,
  packageActivationIdentity,
  resolvePackageActivationAnchor,
  resolvePackageActivationJournalPath,
} from "./package-update-activation-journal.js";
import { createPublicationOwner } from "./package-update-publication-owner.js";
import { readBuiltGatewayBuildId } from "./update-git-runtime.js";
import { verifyPackageUpdateRecovery } from "./update-global.js";
import { resolveUpdateInstallRoot } from "./update-install-root.js";
import type { ManagedUpdateLeaseDatabaseIdentity } from "./update-managed-service-handoff-identity.js";
import type { UpdateRecovery } from "./update-recovery.js";
import { listUnverifiedDataAtRisk, readRecordedDataAtRisk } from "./update-run-data-at-risk.js";
import { findUpdateGatewayStop } from "./update-run-gateway-stop.js";
import { withUpdateRunRead } from "./update-run-read-admission.js";
import { readUpdateRunRecord, readUpdateRuns } from "./update-run-read.kernel.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { loadPluginCohortRecovery } from "./update-run-recovery-store.js";
import { readCurrentGitUpdateRecovery } from "./update-runner-git-recovery.js";

export function readManagedHandoffUpdateRun(runId: string) {
  return withUpdateRunRead(({ db }) => readUpdateRunRecord(db, runId), { allowNativeRead: true });
}

export function readManagedHandoffGatewayStop() {
  return withUpdateRunRead(({ db }) => findUpdateGatewayStop(readUpdateRuns(db, { limit: 100 })), {
    allowNativeRead: true,
  });
}

export async function recoverInterruptedManagedUpdate(params: {
  root: string;
  installedRoot: string;
  runId: string;
  owner: string;
  databaseIdentity: ManagedUpdateLeaseDatabaseIdentity;
  original: UpdateRecovery;
  originalIdentity: string;
  timeoutMs: number;
  assertCurrent: () => void;
  finalize: () => Promise<UpdateRunRecord | undefined>;
}) {
  const { root, installedRoot, assertCurrent } = params;
  const run = readManagedHandoffUpdateRun(params.runId);
  if (!run || run.status !== "running") {
    throw new Error("Interrupted updater has no current running record");
  }
  assertRunRestartSafe(readRecordedDataAtRisk(run));
  assertCurrent();
  const anchor = resolvePackageActivationAnchor(root);
  let publication;
  let publicationOwner: ReturnType<typeof createPublicationOwner> | undefined;
  if (fs.existsSync(resolvePackageActivationJournalPath(anchor))) {
    const journal = openPackageActivationJournal(anchor);
    const admission = await journal.readForRecovery();
    publication = admission.record;
    const { installKey, owner, ...identity } = publication.descriptor.authority;
    if (
      installKey !== root ||
      owner !== params.owner ||
      !isDeepStrictEqual(identity, params.databaseIdentity)
    ) {
      throw new Error("Package publication belongs to another update owner");
    }
    assertCurrent();
    admission.admit(assertCurrent);
    if (!isPackageActivationComplete(anchor, publication)) {
      publicationOwner = createPublicationOwner(anchor, journal, assertCurrent, publication);
      if (
        publication.phase === "prepared" &&
        !publication.intent &&
        !publication.publications.length
      ) {
        await publicationOwner.disarmRollback();
      } else if (
        !["aborted", "rolled-back", "retiring", "anchor-retired"].includes(publication.phase)
      ) {
        await publicationOwner.publish(true);
      }
    }
  }
  assertCurrent();
  const installed =
    params.original.serviceRestartSafe && params.original.buildId
      ? await readCurrentGitUpdateRecovery(installedRoot, params.timeoutMs)
      : {
          ...(await verifyPackageUpdateRecovery(installedRoot)),
          buildId: (await readBuiltGatewayBuildId(installedRoot)) ?? undefined,
        };
  assertCurrent();
  if (!installed.serviceRestartSafe || !installed.version) {
    throw new Error("Installed runtime identity could not be verified");
  }
  const installedIdentity = () => packageActivationIdentity(fs.realpathSync(installedRoot), true);
  const identity = installedIdentity();
  const original =
    identity === params.originalIdentity &&
    params.original.serviceRestartSafe &&
    installed.version === params.original.version &&
    (!params.original.buildId || installed.buildId === params.original.buildId);
  if (original) {
    await publicationOwner?.retireVerified();
    assertCurrent();
    let warning: string | undefined;
    if (loadPluginCohortRecovery(params.runId, { allowNativeRead: true })) {
      const repaired = await params.finalize().catch((error: unknown) => {
        warning = `Plugin recovery remains pending (${String(error)}); run openclaw update repair before the next update.`;
        return readManagedHandoffUpdateRun(params.runId);
      });
      assertCurrent();
      assertRestartSafe(repaired);
    }
    return { recovery: params.original, status: "rolled-back" as const, warning };
  }
  const candidate = publication?.descriptor.candidate;
  const release = run.origin.packageRelease;
  const expected = candidate
    ? candidate.identity === identity
      ? candidate
      : undefined
    : release && resolveUpdateInstallRoot(release.slot) === root
      ? release.to.identity === identity
        ? { version: release.to.version, buildId: release.to.build }
        : undefined
      : params.original.serviceRestartSafe && params.original.buildId && run.after.buildId
        ? run.after
        : installedRoot !== root && run.target.kind === "package" && run.target.version
          ? { version: run.target.version, buildId: run.after.buildId }
          : undefined;
  if (
    !expected?.version ||
    installed.version !== expected.version ||
    ("buildId" in expected && expected.buildId && installed.buildId !== expected.buildId)
  ) {
    throw new Error("Installed runtime does not match this update's recorded candidate");
  }
  const repaired = await params.finalize();
  assertCurrent();
  assertRestartSafe(repaired);
  if (installedIdentity() !== identity) {
    throw new Error("Installed generation changed during post-core repair");
  }
  await publicationOwner?.retireVerified();
  assertCurrent();
  return { recovery: installed, status: "succeeded" as const };
}

function assertRestartSafe(run: UpdateRunRecord | undefined) {
  let history: UpdateRunRecord[] | undefined;
  try {
    history = withUpdateRunRead(({ db }) => readUpdateRuns(db, { limit: 100 }), {
      allowNativeRead: true,
    });
  } catch {
    history = undefined;
  }
  assertRunRestartSafe(
    history ? listUnverifiedDataAtRisk(history)[0]?.mark : readRecordedDataAtRisk(run),
  );
}

function assertRunRestartSafe(dataAtRisk: string | undefined) {
  if (dataAtRisk) {
    throw new Error(
      `gateway left stopped: data at risk (${dataAtRisk}) recorded and not verified by repair`,
    );
  }
}
