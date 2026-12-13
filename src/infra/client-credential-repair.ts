import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { readStateSchemaContentVersion } from "../state/openclaw-state-db-schema-version.js";
import { readClientCredentialBootstrapSource } from "./client-credential-migration.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import {
  readClientCredentialReceipt,
  writeClientCredentialReceipt,
} from "./client-credential-readiness.js";
import {
  CLIENT_CREDENTIAL_LEGACY_KEYS,
  readClientCredentialFileIdentity,
  type ClientCredentialFileIdentity,
} from "./client-credential-receipt.js";
import { hasAuthoritativeSharedClientCredentials } from "./client-credential-recovery-plan.js";
import {
  CLIENT_CREDENTIAL_SCHEMA_SQL,
  CLIENT_CREDENTIAL_SCHEMA_VERSION,
} from "./client-credential-schema.js";
import {
  inspectClientCredentialDirectoryAdmission,
  openClientCredentialCustody,
  type ClientCredentialCustody,
} from "./client-credential-store.js";
import { openNodeSqliteDatabase, resolveReadOnlyShmSqliteFileUri } from "./node-sqlite.js";
import {
  isSqliteCorruptionError,
  isSqliteLockError,
  sqliteExtendedResultCode,
} from "./sqlite-error-diagnostics.js";
import { resolveSqliteDatabaseFilePaths } from "./sqlite-files.js";
import {
  assertSqliteIntegrity,
  isTerminalSqliteIntegrityError,
  SqliteIntegrityError,
} from "./sqlite-integrity.js";
import { moveSqliteFilesAside, restoreSqliteFilesAside } from "./sqlite-recovery-files.js";
import { assertSqliteSchemaContains } from "./sqlite-schema-contract.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";

export type ClientCredentialStoreHealth =
  | { status: "missing"; path: string }
  | { status: "empty"; path: string }
  | { status: "ready"; path: string }
  | { status: "damaged"; path: string; findings: readonly unknown[]; detail: string }
  | { status: "index-damaged"; path: string; findings: readonly unknown[]; detail: string }
  | { status: "busy"; path: string; reason: string }
  | { status: "unsafe"; path: string; reason: string }
  | { status: "unreadable"; path: string; reason: string }
  | { status: "unsupported"; path: string; reason: string };

export type ClientCredentialStoreRepairResult =
  | { status: "not-needed"; health: ClientCredentialStoreHealth }
  | {
      status: "replaced";
      path: string;
      quarantinedFiles: string[];
      diagnosticPath: string;
    }
  | {
      status: "preserved";
      path: string;
      quarantinedFiles: string[];
      diagnosticPath: string;
      reason: string;
    }
  | { status: "refused"; path: string; reason: string };

type SharedCredentialSource = {
  authoritative: boolean;
  contentVersion: number;
  file: ClientCredentialFileIdentity;
  bootstrap: ReturnType<typeof readClientCredentialBootstrapSource> | null;
};

function readStoreStat(pathname: string): fs.BigIntStats | undefined {
  return fs.lstatSync(pathname, { bigint: true, throwIfNoEntry: false });
}

function isOwnedPrivateRegularFile(stat: fs.BigIntStats): boolean {
  return (
    stat.isFile() &&
    (process.getuid === undefined || stat.uid === BigInt(process.getuid())) &&
    (process.platform === "win32" || (stat.mode & 0o077n) === 0n)
  );
}

function formatDamageReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDamagingIntegrityFailure(error: unknown): boolean {
  return (
    isSqliteCorruptionError(error) ||
    (error instanceof SqliteIntegrityError && isTerminalSqliteIntegrityError(error))
  );
}

function readFindings(error: unknown): readonly unknown[] {
  if (!(error instanceof SqliteIntegrityError) || !error.findings) {
    return [];
  }
  return error.findings
    .slice(0, 32)
    .map((finding) =>
      typeof finding === "string" ? finding.slice(0, 512) : "non-text integrity finding",
    );
}

function isIndexOnlyIntegrityFindings(findings: readonly unknown[]): boolean {
  return (
    findings.length > 0 &&
    findings.every(
      (finding) =>
        typeof finding === "string" &&
        (finding.includes(" missing from index ") ||
          finding.startsWith("wrong # of entries in index ") ||
          finding.includes(" non-unique entry in index ")),
    )
  );
}

export function inspectClientCredentialStoreHealth(
  env: NodeJS.ProcessEnv,
): ClientCredentialStoreHealth {
  const pathname = resolveClientCredentialStorePath(env);
  try {
    inspectClientCredentialDirectoryAdmission(path.dirname(pathname));
  } catch (error) {
    return { status: "unsafe", path: pathname, reason: formatDamageReason(error) };
  }
  let stat: fs.BigIntStats | undefined;
  try {
    stat = readStoreStat(pathname);
  } catch (error) {
    return { status: "unreadable", path: pathname, reason: formatDamageReason(error) };
  }
  if (!stat) {
    return { status: "missing", path: pathname };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: "unsafe", path: pathname, reason: "not a regular file" };
  }
  if (!isOwnedPrivateRegularFile(stat)) {
    return {
      status: "unsafe",
      path: pathname,
      reason: "file is not owned by this user or is readable by other users",
    };
  }
  let database: DatabaseSync | undefined;
  try {
    database = openNodeSqliteDatabase(resolveReadOnlyShmSqliteFileUri(pathname), {
      readOnly: true,
      timeout: 1_000,
    });
    const version = readSqliteUserVersion(database);
    if (version === 0) {
      const catalog = // sqlite-allow-raw -- Read the native catalog before classifying an empty file.
        database.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get();
      if (catalog) {
        return {
          status: "unreadable",
          path: pathname,
          reason: "has schema objects but no credential schema version",
        };
      }
      assertSqliteIntegrity(database, "Client credentials", { allFindings: true });
      return { status: "empty", path: pathname };
    }
    if (version !== CLIENT_CREDENTIAL_SCHEMA_VERSION) {
      return {
        status: "unsupported",
        path: pathname,
        reason: `unsupported credential schema version ${String(version)}`,
      };
    }
    assertSqliteSchemaContains(database, "Client credentials", CLIENT_CREDENTIAL_SCHEMA_SQL);
    assertSqliteIntegrity(database, "Client credentials", { allFindings: true });
    return { status: "ready", path: pathname };
  } catch (error) {
    if (isDamagingIntegrityFailure(error)) {
      const findings = readFindings(error);
      return {
        status: isIndexOnlyIntegrityFindings(findings) ? "index-damaged" : "damaged",
        path: pathname,
        findings,
        detail: formatDamageReason(error).slice(0, 2_000),
      };
    }
    if (isSqliteLockError(error) || sqliteExtendedResultCode(error) === 776) {
      return { status: "busy", path: pathname, reason: formatDamageReason(error) };
    }
    return { status: "unreadable", path: pathname, reason: formatDamageReason(error) };
  } finally {
    database?.close();
  }
}

function removeCreatedCredentialStore(pathname: string, assertCurrent: () => void): void {
  for (const candidate of resolveSqliteDatabaseFilePaths(pathname)) {
    assertCurrent();
    fs.rmSync(candidate, { force: true });
  }
}

export async function repairDamagedClientCredentialStore(options: {
  env: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
}): Promise<ClientCredentialStoreRepairResult> {
  const health = inspectClientCredentialStoreHealth(options.env);
  if (health.status !== "damaged") {
    return { status: "not-needed", health };
  }
  const assertCurrent = options.assertCurrent ?? (() => {});
  const assertAdmissibleDirectory = (): void => {
    inspectClientCredentialDirectoryAdmission(path.dirname(health.path));
  };
  try {
    assertAdmissibleDirectory();
  } catch (error) {
    return {
      status: "refused",
      path: health.path,
      reason: `the credential directory is not admitted for repair (${formatDamageReason(error)})`,
    };
  }
  let source: SharedCredentialSource | undefined;
  try {
    source = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db, path: sharedPath }) => {
        const authoritative = hasAuthoritativeSharedClientCredentials(db);
        const file = readClientCredentialFileIdentity(sharedPath);
        if (!file) {
          throw new Error("shared state database is missing its file identity");
        }
        return {
          authoritative,
          contentVersion: readStateSchemaContentVersion(db),
          file,
          bootstrap: authoritative ? null : readClientCredentialBootstrapSource(db, file.path),
        };
      },
      { env: options.env },
    );
  } catch (error) {
    return {
      status: "refused",
      path: health.path,
      reason: `shared state database cannot be read (${formatDamageReason(error)})`,
    };
  }
  if (!source) {
    return {
      status: "refused",
      path: health.path,
      reason: "shared state database is missing; restore it before replacing local credentials",
    };
  }
  if (source.authoritative && source.contentVersion >= CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION) {
    return {
      status: "refused",
      path: health.path,
      reason:
        "shared credential tables are still present after the cutover; restore a verified backup instead of replacing the local store",
    };
  }
  assertCurrent();
  let quarantinedFiles: string[];
  try {
    quarantinedFiles = moveSqliteFilesAside(health.path, () => {
      assertCurrent();
      assertAdmissibleDirectory();
    }).movedFiles;
  } catch (error) {
    return {
      status: "refused",
      path: health.path,
      reason: `could not preserve the damaged store (${formatDamageReason(error)})`,
    };
  }
  let diagnosticPath: string;
  try {
    diagnosticPath = writeCredentialDamageDiagnostic({
      path: health.path,
      movedFiles: quarantinedFiles,
      findings: health.findings,
      detail: health.detail,
    });
  } catch (error) {
    try {
      restoreSqliteFilesAside(health.path, quarantinedFiles, assertCurrent);
    } catch (restoreError) {
      return {
        status: "refused",
        path: health.path,
        reason:
          `damaged files were preserved at ${quarantinedFiles.join(", ")} but their diagnostic could not be written (${formatDamageReason(error)}); ` +
          `the damaged store could not be restored (${formatDamageReason(restoreError)}). To retry, stop the Gateway, rename the preserved files back to their original names, and rerun openclaw doctor --fix --yes`,
      };
    }
    return {
      status: "refused",
      path: health.path,
      reason:
        `diagnostic could not be written (${formatDamageReason(error)}); the damaged store was restored to ${health.path}. ` +
        `Free disk space if needed and rerun openclaw doctor --fix --yes`,
    };
  }
  if (source.authoritative) {
    return {
      status: "preserved",
      path: health.path,
      quarantinedFiles,
      diagnosticPath,
      reason:
        "shared credentials are still authoritative; their migration will create the replacement local store",
    };
  }
  if (!source.bootstrap) {
    return {
      status: "refused",
      path: health.path,
      reason: "shared credentials are authoritative but their bootstrap identity is unavailable",
    };
  }
  let replacement: ClientCredentialCustody | undefined;
  try {
    replacement = openClientCredentialCustody(options.env, {
      createIfMissing: true,
      migration: true,
    });
    if (!replacement?.created) {
      return {
        status: "refused",
        path: health.path,
        reason: "a local credential store appeared during repair; retry the repair",
      };
    }
    const receipt = {
      format: 1 as const,
      source: source.bootstrap,
      sharedFile: source.file,
      legacyImports: Object.fromEntries(
        CLIENT_CREDENTIAL_LEGACY_KEYS.map((key) => [key, { sha256: null }]),
      ) as Record<(typeof CLIENT_CREDENTIAL_LEGACY_KEYS)[number], { sha256: null }>,
    };
    replacement.transaction(() => {
      writeClientCredentialReceipt(replacement!.database, receipt, "complete");
      if (readClientCredentialReceipt(replacement!.database)?.phase !== "complete") {
        throw new Error("replacement client credential receipt was not published");
      }
    });
    return { status: "replaced", path: health.path, quarantinedFiles, diagnosticPath };
  } catch (error) {
    let rollbackError: unknown;
    try {
      if (replacement?.created) {
        replacement.close();
        replacement = undefined;
        removeCreatedCredentialStore(health.path, assertCurrent);
      }
      restoreSqliteFilesAside(health.path, quarantinedFiles, assertCurrent);
    } catch (rollbackFailure) {
      rollbackError = rollbackFailure;
    }
    const rollbackDetail = rollbackError
      ? `; replacement rollback failed (${formatDamageReason(rollbackError)})`
      : "; the damaged store was restored so the repair can be retried";
    return {
      status: "refused",
      path: health.path,
      reason:
        `damaged store was preserved, but the replacement could not be published (${formatDamageReason(error)})` +
        rollbackDetail,
    };
  } finally {
    replacement?.close();
  }
}

function writeCredentialDamageDiagnostic(params: {
  path: string;
  movedFiles: readonly string[];
  findings: readonly unknown[];
  detail: string;
}): string {
  const main = params.movedFiles.find(
    (candidate) =>
      candidate.startsWith(`${params.path}.corrupt-`) && !/-(?:wal|shm|journal)$/u.test(candidate),
  );
  const base = main ?? `${params.path}.corrupt-${Date.now()}`;
  const payload = {
    format: 1,
    createdAt: new Date().toISOString(),
    storePath: params.path,
    movedFiles: params.movedFiles,
    integrityFindings: params.findings,
    integrityDetail: params.detail,
    recovery:
      "The damaged SQLite file set was preserved byte-for-byte. To retry, stop the Gateway, remove the replacement store, rename these files back to their original names, and restore a verified backup or use SQLite recovery. Repair creates new local identities; clients on this host must pair again.",
  };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate =
      attempt === 0 ? `${base}.diagnostic.json` : `${base}.diagnostic.${attempt}.json`;
    try {
      fs.writeFileSync(candidate, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  throw new Error(`Could not write a credential repair diagnostic beside ${base}`);
}
