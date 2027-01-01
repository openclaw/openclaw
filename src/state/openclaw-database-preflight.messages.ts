import { SqliteReadOnlyInspectionContentionError } from "../infra/sqlite-readonly-worker-protocol.js";
import { isSqliteSnapshotCapacityError } from "../infra/sqlite-snapshot-capacity-error.js";
import {
  describeRunningOpenClawBuild,
  isNewerSqliteWriterVersion,
  SqliteSchemaVersionError,
} from "../infra/sqlite-user-version.js";
import { VERSION } from "../version.js";
import type {
  DeferredStateSchemaPublication,
  IncompatibleOpenClawDatabase,
  IndeterminateOpenClawDatabase,
  OpenClawDatabaseSchemaPreflightOperation,
} from "./openclaw-database-preflight.types.js";
import {
  NEWER_DATABASE_SCHEMA_DOCS_URL,
  OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
} from "./openclaw-state-db-contract.js";
import type { StateSchemaPublicationBlocker } from "./openclaw-state-schema-publication.js";

export class OpenClawDatabaseSchemaPreflightError extends SqliteSchemaVersionError {
  constructor(
    readonly incompatibleDatabases: readonly IncompatibleOpenClawDatabase[],
    options: { operation?: OpenClawDatabaseSchemaPreflightOperation } = {},
  ) {
    const operation = options.operation ?? "gateway-startup";
    super(formatIncompatibleDatabaseSchemas(incompatibleDatabases, operation));
    this.name = "OpenClawDatabaseSchemaPreflightError";
  }
}

function isReadableByThisBuild(database: IncompatibleOpenClawDatabase): boolean {
  return database.readerFloor !== undefined && database.readerFloor <= database.supportedVersion;
}

export function dropReadableDatabases(schemas: {
  incompatible: IncompatibleOpenClawDatabase[];
}): string {
  schemas.incompatible = schemas.incompatible.filter(
    (database) => !isReadableByThisBuild(database),
  );
  const needed = (["state", "agent"] as const).flatMap((kind) => {
    const floors = schemas.incompatible
      .filter((database) => database.kind === kind)
      .map((database) => database.readerFloor ?? database.foundVersion);
    return floors.length > 0 ? [`${kind} schema ${Math.max(...floors)}`] : [];
  });
  return needed.length > 0
    ? `\nGoing back needs a version that supports at least ${needed.join(" and ")}. The schema history pages list the release for each schema.`
    : "";
}

function formatIncompatibleDatabase(database: IncompatibleOpenClawDatabase): string {
  const agent = database.agentId ? ` for agent ${database.agentId}` : "";
  const writer = isNewerSqliteWriterVersion(database.writerAppVersion)
    ? `It was written by OpenClaw ${database.writerAppVersion}; it is newer than this Gateway (${VERSION}).`
    : `writer build ${database.writerAppVersion ?? "unknown"}.`;
  const floor = isReadableByThisBuild(database)
    ? ` Its reader floor is schema ${database.readerFloor}, which this build can read.`
    : "";
  return `${database.kind} database${agent} ${database.path} uses schema ${database.foundVersion}; this build supports ${database.supportedVersion}; ${writer}${floor}`;
}

function formatIncompatibleDatabaseSchemas(
  incompatibleDatabases: readonly IncompatibleOpenClawDatabase[],
  operation: OpenClawDatabaseSchemaPreflightOperation,
): string {
  const prefix =
    operation === "doctor"
      ? "Doctor refused to continue"
      : operation === "gateway-restart"
        ? "Gateway refused restart"
        : "Gateway refused startup";
  const newerWriter = incompatibleDatabases.some((database) =>
    isNewerSqliteWriterVersion(database.writerAppVersion),
  );
  const newerState =
    newerWriter && incompatibleDatabases.some((database) => database.kind === "state");
  return (
    `${prefix} because ${incompatibleDatabases.length} OpenClaw database schema(s) are newer than this build. ` +
    `${incompatibleDatabases.map(formatIncompatibleDatabase).join(" ")} ` +
    `Refused by ${describeRunningOpenClawBuild()}. ` +
    (operation === "doctor" && incompatibleDatabases.every(isReadableByThisBuild)
      ? "Doctor maintenance needs a build that supports these schemas. No backup restore is needed: use the newer install, or run openclaw update, then run Doctor again. "
      : newerWriter
        ? `Use the newer install that supports these schemas${newerState ? "" : ", or run openclaw update to update this Gateway service before restarting"}. To use an older build, stop the service and restore your pre-upgrade backup created with openclaw backup create. `
        : "Use a build that supports these schemas with this state directory, or stop the service and restore your pre-upgrade backup created with openclaw backup create. ") +
    `See ${newerState ? NEWER_DATABASE_SCHEMA_DOCS_URL : OPENCLAW_DATABASE_SCHEMA_DOCS_URL}.`
  );
}

export function createIndeterminateDatabaseReadinessError(
  indeterminate: readonly IndeterminateOpenClawDatabase[],
  operation: OpenClawDatabaseSchemaPreflightOperation,
  causes: WeakMap<IndeterminateOpenClawDatabase, unknown>,
): unknown {
  const failures = indeterminate.flatMap((row) => (causes.has(row) ? [causes.get(row)] : []));
  if (operation === "gateway-startup" && indeterminate.length === 1 && failures.length === 1) {
    return failures[0];
  }
  const shown = indeterminate
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .map((database) => {
      const guidance =
        operation !== "doctor"
          ? ""
          : causes.get(database) instanceof SqliteReadOnlyInspectionContentionError
            ? " Wait a moment for write activity to settle, then retry the inspection."
            : isSqliteSnapshotCapacityError(causes.get(database))
              ? " Free snapshot disk space or quota, then retry the inspection."
              : " Stop OpenClaw processes, then restore the affected database from a verified backup.";
      return `${database.kind}${database.agentId ? ` ${database.agentId}` : ""} ${database.path}: ${database.reason}${guidance}`;
    });
  const action =
    operation === "doctor"
      ? "Doctor could not complete repair"
      : operation === "gateway-startup"
        ? "Gateway refused startup"
        : "Gateway refused restart";
  return new Error(
    `${action} because persisted database readiness could not be verified:\n${shown.join("\n")}${operation === "doctor" ? "" : "\nStop the Gateway and other OpenClaw processes, run openclaw doctor --fix, then retry."}`,
    { cause: new AggregateError(failures) },
  );
}

export function describeDeferredStateSchemaPublication(
  blocker: StateSchemaPublicationBlocker | undefined,
  databasePath: string,
  foundVersion: number,
  contentVersion: number,
): DeferredStateSchemaPublication {
  return {
    kind: "state",
    path: databasePath,
    foundVersion,
    contentVersion,
    ...(blocker ? { runId: blocker.runId, publishAfterMs: blocker.publishAfterMs } : {}),
    message: blocker
      ? `Schema content applied; version publication deferred until update run ${blocker.runId} finishes and its five-minute grace expires (or the running driver is abandoned for 30 minutes).`
      : "Schema content applied; version publication will complete on the next writable database open.",
  };
}
