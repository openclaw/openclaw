import fs from "node:fs";
import {
  inspectClientCredentialStoreHealth,
  repairDamagedClientCredentialStore,
} from "../infra/client-credential-repair.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import type { RuntimeEnv } from "../runtime.js";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { DoctorDatabasePreflight } from "./doctor-database-preflight.js";
import type { DoctorOptions, DoctorPrompter } from "./doctor-prompter.js";
import { preparePostgresClientCredentials } from "./startup-client-credentials.js";

/** Runs under Doctor's maintenance owner; startup never grants this identity change. */
export async function prepareDoctorClientCredentials(params: {
  runtime: RuntimeEnv;
  options: DoctorOptions;
  prompter: DoctorPrompter;
  maintenanceActive: boolean;
  schemas: DoctorDatabasePreflight;
}): Promise<boolean> {
  const storeHealth = inspectClientCredentialStoreHealth(process.env);
  if (storeHealth.status === "damaged") {
    params.runtime.log(
      `Client credentials at ${storeHealth.path} failed SQLite integrity verification. The damaged file set must be preserved before a replacement can be created.`,
    );
    const approved =
      params.maintenanceActive &&
      (params.options.repair === true || params.options.yes === true) &&
      (params.options.yes === true ||
        (await params.prompter.confirmRuntimeRepair({
          message: `Preserve the damaged client credentials at ${storeHealth.path} and create new local identities? Clients on this host must pair again.`,
          initialValue: false,
          requiresInteractiveConfirmation: true,
        })));
    if (!approved) {
      params.runtime.log(
        `Client credentials were not repaired. Stop the Gateway and run openclaw doctor --fix --yes. The damaged file has not been changed.`,
      );
      return false;
    }
    const repair = await repairDamagedClientCredentialStore({ env: process.env });
    if (repair.status === "refused") {
      params.runtime.error(`Client credentials could not be repaired: ${repair.reason}`);
      return false;
    }
    if (repair.status === "not-needed") {
      params.runtime.log("Client credentials changed during repair; rerun openclaw doctor --fix.");
      return false;
    }
    params.runtime.log(
      `Preserved the damaged client credential files: ${repair.quarantinedFiles.join(", ")}`,
    );
    params.runtime.log(`Repair diagnostic: ${repair.diagnosticPath}`);
    params.runtime.log(
      repair.status === "replaced"
        ? "Created a fresh local client credential store. Clients on this host have new identities and must pair again. Paired remote devices keep working; their pairing records stay in the shared database."
        : `Shared credentials remain authoritative; their migration will create the replacement local store. ${repair.reason}`,
    );
    const repairedHealth = inspectClientCredentialStoreHealth(process.env);
    const expected = repair.status === "replaced" ? "ready" : "missing";
    if (repairedHealth.status !== expected) {
      params.runtime.error(
        `Client credentials are not in the expected ${expected} state after repair at ${repairedHealth.path} (found ${repairedHealth.status}).`,
      );
      return false;
    }
  } else if (storeHealth.status === "index-damaged") {
    params.runtime.error(
      `Client credentials at ${storeHealth.path} have index-only corruption. Doctor does not replace identity-bearing credentials for index damage; restore a verified backup or use SQLite recovery, then rerun openclaw doctor. The file was left unchanged.`,
    );
    return false;
  } else if (
    storeHealth.status === "unsafe" ||
    storeHealth.status === "unreadable" ||
    storeHealth.status === "unsupported"
  ) {
    params.runtime.error(
      `Client credentials at ${storeHealth.path} cannot be repaired automatically: ${storeHealth.reason}. Doctor left the file unchanged.`,
    );
    return false;
  }
  if (!isStatePostgres() || !fs.existsSync(resolveOpenClawStateSqlitePath())) {
    return true;
  }
  // A missing local store before cutover is an identity-preserving migration.
  if (
    params.schemas.pendingMigrations?.some(
      (entry) =>
        entry.kind === "state" && entry.foundVersion < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
    )
  ) {
    if (params.maintenanceActive) {
      await preparePostgresClientCredentials(process.env, params.runtime);
    }
    return true;
  }
  let present: boolean;
  {
    using local = openClientCredentialCustody(process.env, { readOnly: true, migration: true });
    present = local !== undefined;
  }
  if (present) {
    if (params.maintenanceActive) {
      await preparePostgresClientCredentials(process.env, params.runtime);
    }
    return true;
  }
  params.runtime.log(
    "Local client credentials are missing. Repair gives clients on this host new identities, so they must re-pair. Paired remote devices keep working; their pairing records stay in PostgreSQL.",
  );
  const approved =
    params.maintenanceActive &&
    (params.options.repair === true || params.options.yes === true) &&
    (params.options.yes === true ||
      (await params.prompter.confirmRuntimeRepair({
        message: "Create new local client identities?",
        initialValue: false,
        requiresInteractiveConfirmation: true,
      })));
  if (!approved) {
    params.runtime.log("Local credentials were not repaired. Run openclaw doctor --fix --yes.");
    return false;
  }
  await preparePostgresClientCredentials(process.env, params.runtime, true);
  return true;
}
