import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { readStateSchemaContentVersion } from "../state/openclaw-state-db-schema-version.js";
import { UPGRADE_WORK_PREFIX } from "../state/state-upgrade-receipts.js";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { resolveStateClientCredentialEnvironment } from "./client-credential-paths.js";
import { readClientCredentialReceipt } from "./client-credential-readiness.js";
import {
  isSameClientCredentialFile,
  readClientCredentialFileIdentity,
  type ClientCredentialFileIdentity,
} from "./client-credential-receipt.js";
import { CLIENT_CREDENTIAL_SOURCE_TABLES } from "./client-credential-schema.js";
import { hasClientCredentialStoreMigrationWork } from "./client-credential-store.js";
import { readEngineAnchor } from "./database-engine/open.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

export function hasAuthoritativeSharedClientCredentials(source: EngineConnection): boolean {
  return (
    readStateSchemaContentVersion(source) < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION ||
    CLIENT_CREDENTIAL_SOURCE_TABLES.slice(0, 3).some((table) => tableExists(source, table))
  );
}

function isStrandedUpgradeCopyBinding(
  recorded: ClientCredentialFileIdentity | null,
  recordedIdentity: string,
  live: ClientCredentialFileIdentity,
  createdAt: string,
  localPath: string | null,
): boolean {
  if (
    !recorded ||
    !localPath ||
    recorded.ino !== live.ino ||
    recordedIdentity !== `${recorded.path}:${createdAt}`
  ) {
    return false;
  }
  const stateDir = resolvePathViaExistingAncestorSync(path.dirname(path.dirname(localPath)));
  const [workDir, copyRoot, ...rest] = path.relative(stateDir, recorded.path).split(path.sep);
  return (
    workDir?.startsWith(UPGRADE_WORK_PREFIX) === true &&
    copyRoot === "state" &&
    rest.length > 0 &&
    path.join(stateDir, ...rest) === live.path &&
    !fs.lstatSync(recorded.path, { throwIfNoEntry: false })
  );
}

export function planClientCredentialReceiptRecovery(
  source: EngineConnection,
  database: DatabaseSync,
  sharedPath: string,
):
  | { kind: "complete" }
  | {
      kind: "rewrite";
      stored: NonNullable<ReturnType<typeof readClientCredentialReceipt>>;
      file: NonNullable<ReturnType<typeof readClientCredentialFileIdentity>>;
    } {
  const metadata = source
    .prepare("SELECT created_at FROM schema_meta WHERE meta_key = 'primary'")
    .get();
  const stored = readClientCredentialReceipt(database);
  if (!stored) {
    throw new Error("Local credential receipt is missing; restore its matching backup.");
  }
  const file = readClientCredentialFileIdentity(sharedPath);
  if (!file) {
    throw new Error("Shared credential source is missing; restore its matching backup.");
  }
  const provenance = stored.receipt.source;
  const original = stored.receipt.sharedFile;
  const sameFile = isSameClientCredentialFile(original, file);
  if (!provenance && !sameFile) {
    throw new Error(
      "Local credentials do not match the shared database; restore their matched backup.",
    );
  }
  if (provenance?.kind === "independent") {
    throw new Error(
      "Independent native credentials require copy admission, not canonical recovery.",
    );
  }
  const sameNativeBootstrap =
    provenance?.kind === "canonical" && provenance.engine === "native-v0" && sameFile;
  const createdAt = String(metadata?.created_at ?? 0);
  const localPath = database.location();
  const strandedUpgradeCopy =
    !sameFile &&
    provenance?.kind === "canonical" &&
    provenance.engine === "sqlite" &&
    !isPostgresSqlConnection(source) &&
    isStrandedUpgradeCopyBinding(original, provenance.identity, file, createdAt, localPath);
  if (provenance) {
    const identity = isPostgresSqlConnection(source)
      ? String(readEngineAnchor(source.anchor, "identity", true)?.[0]?.store_id)
      : `${file.path}:${createdAt}`;
    if (provenance.identity !== identity && !sameNativeBootstrap && !strandedUpgradeCopy) {
      throw new Error(
        "Local credentials do not match the shared database; restore their matched backup.",
      );
    }
    if (sameNativeBootstrap) {
      provenance.engine = isPostgresSqlConnection(source) ? "postgres" : "sqlite";
      provenance.identity = identity;
    }
    if (strandedUpgradeCopy) {
      provenance.identity = identity;
    }
  }
  if (
    stored.phase === "complete" &&
    sameFile &&
    original?.dev === file.dev &&
    !sameNativeBootstrap &&
    provenance
  ) {
    return { kind: "complete" };
  }
  return { kind: "rewrite", stored, file };
}

export function hasClientCredentialStoreRecoveryWork(
  source: DatabaseSync,
  options: { path: string; env: NodeJS.ProcessEnv },
): boolean {
  if (hasAuthoritativeSharedClientCredentials(source)) {
    return true;
  }
  const env = resolveStateClientCredentialEnvironment(options);
  if (!env) {
    return false;
  }
  return hasClientCredentialStoreMigrationWork(env, (database) => {
    try {
      return (
        planClientCredentialReceiptRecovery(source, database, options.path).kind !== "complete"
      );
    } catch {
      return true;
    }
  });
}
