import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "../infra/errors.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { readSqliteUserVersion, readSqliteWriterAppVersion } from "../infra/sqlite-user-version.js";
import { readRetainedAgentDeletionsFromDatabase } from "./agent-deletion-journal.read.js";
import type {
  AgentDeletionJournalDisposition,
  AgentDeletionJournalPurpose,
} from "./agent-deletion-journal.types.js";
import { readAgentDatabasePreflightTargets } from "./openclaw-agent-db-registry.read.js";
import { describeDeferredStateSchemaPublication } from "./openclaw-database-preflight.messages.js";
import type { OpenClawDatabaseSchemaPreflight } from "./openclaw-database-preflight.types.js";
import { WITHDRAWN_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { getStateSchemaVersionAdmission } from "./openclaw-state-db-admission.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import {
  assertOpenClawStateDatabaseForMaintenance,
  openClawStateMigrationAssertions,
} from "./openclaw-state-db-maintenance.js";
import { normalizeOpenClawStateSchemaReadError } from "./openclaw-state-db-schema-migration-required.js";
import { assertCanonicalStateSchemaShape } from "./openclaw-state-db-schema-repair.js";
import {
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
  readStateSchemaMinReader,
} from "./openclaw-state-db-schema-version.js";
import { inspectOpenClawStateOwnershipFromDatabase } from "./openclaw-state-ownership.js";
import { inspectCurrentStateStartupSchema } from "./openclaw-state-schema-inspection.js";
import { readStateSchemaPublicationBlocker } from "./openclaw-state-schema-publication.js";

export type StateSchemaInspectionInput = {
  pathname: string;
  supportedVersion: number;
  requireStartupMigrationReadiness?: boolean;
  verifyCurrentSchemaShape?: boolean;
  scope?: "state";
  inspectInPlace?: true;
  preserveSourceArtifacts?: boolean;
  purpose: AgentDeletionJournalPurpose;
};

export type StateSchemaInspection = {
  schemas: OpenClawDatabaseSchemaPreflight;
  registeredDatabases?: { agentId: string; path: string }[];
  deletionJournal?: AgentDeletionJournalDisposition;
  inspectionErrors: unknown[];
};

function readFloorForRefusal(
  database: Parameters<typeof readStateSchemaMinReader>[0],
): number | undefined {
  try {
    return readStateSchemaMinReader(database);
  } catch (error) {
    if (error instanceof SqliteSchemaMismatchError) {
      return undefined;
    }
    throw error;
  }
}

export function inspectStateDatabaseSchema(
  database: DatabaseSync,
  input: StateSchemaInspectionInput,
): StateSchemaInspection {
  const { pathname, supportedVersion } = input;
  const runtime = input.purpose === "runtime" && supportedVersion === OPENCLAW_STATE_SCHEMA_VERSION;
  const schemas: OpenClawDatabaseSchemaPreflight = { incompatible: [], indeterminate: [] };
  const inspection: StateSchemaInspection = { schemas, inspectionErrors: [] };
  try {
    const admittedVersion =
      input.purpose === "maintenance" && input.verifyCurrentSchemaShape
        ? undefined
        : (getStateSchemaVersionAdmission(database)?.userVersion ??
          getAdmittedSqliteSchemaFacts(database)?.userVersion);
    const stateVersion = admittedVersion ?? readSqliteUserVersion(database);
    let contentVersion: number;
    try {
      contentVersion =
        stateVersion > supportedVersion && !runtime
          ? stateVersion
          : readStateSchemaContentVersion(database, stateVersion);
    } catch (error) {
      if (stateVersion > OPENCLAW_STATE_SCHEMA_VERSION) {
        assertSupportedStateSchemaVersion(database, pathname, {
          userVersion: stateVersion,
          contentVersion: stateVersion,
        });
      }
      throw error;
    }
    const withdrawn = contentVersion === WITHDRAWN_STATE_SCHEMA_VERSION;
    const readerVersion =
      runtime || withdrawn ? readStateSchemaMinReader(database) : contentVersion;
    if (withdrawn && input.scope === "state" && input.purpose === "maintenance") {
      schemas.withdrawnStateSchema = contentVersion;
    }
    if (readerVersion > supportedVersion) {
      const writerAppVersion = readSqliteWriterAppVersion(database);
      let readerFloor: number | undefined;
      if (withdrawn) {
        readerFloor = readerVersion;
      } else if (contentVersion <= OPENCLAW_STATE_SCHEMA_VERSION) {
        readerFloor = readFloorForRefusal(database);
      }
      schemas.incompatible.push({
        kind: "state",
        path: pathname,
        foundVersion: contentVersion,
        supportedVersion,
        ...(writerAppVersion ? { writerAppVersion } : {}),
        ...(readerFloor !== undefined && readerFloor < contentVersion ? { readerFloor } : {}),
      });
      if (contentVersion > OPENCLAW_STATE_SCHEMA_VERSION) {
        return inspection;
      }
    }
    const migrationVersion =
      stateVersion > supportedVersion
        ? readStateSchemaContentVersion(database, stateVersion)
        : contentVersion;
    if (migrationVersion < supportedVersion) {
      schemas.pendingMigrations = [
        { kind: "state", path: pathname, foundVersion: stateVersion, supportedVersion },
      ];
    }
    if (stateVersion < contentVersion && migrationVersion === contentVersion) {
      schemas.deferredSchemaPublications = [
        describeDeferredStateSchemaPublication(
          readStateSchemaPublicationBlocker(database),
          pathname,
          stateVersion,
          contentVersion,
        ),
      ];
    }
    if (
      input.requireStartupMigrationReadiness &&
      (runtime || contentVersion <= OPENCLAW_STATE_SCHEMA_VERSION)
    ) {
      assertCanonicalStateSchemaShape(database, pathname);
      inspectOpenClawStateOwnershipFromDatabase(database, pathname);
      if (migrationVersion >= OPENCLAW_STATE_SCHEMA_VERSION) {
        const { blockingIssues } = inspectCurrentStateStartupSchema(
          database,
          pathname,
          stateVersion,
        );
        if (blockingIssues.length > 0) {
          throw new SqliteSchemaMismatchError(
            `OpenClaw state database ${pathname} requires repair: ${blockingIssues.map((issue) => issue.message).join("; ")}; run openclaw doctor --fix.`,
          );
        }
      } else {
        openClawStateMigrationAssertions.get(migrationVersion)?.(database, { pathname });
      }
    } else if (
      input.verifyCurrentSchemaShape &&
      migrationVersion >= OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      try {
        assertOpenClawStateDatabaseForMaintenance(database, {
          pathname,
          schemaVersions: { userVersion: stateVersion, contentVersion: migrationVersion },
        });
      } catch (error) {
        inspection.inspectionErrors.push(error);
        schemas.indeterminate.push({
          kind: "state",
          path: pathname,
          reason: formatErrorMessage(error),
        });
      }
    }
    if (input.scope === "state") {
      return inspection;
    }
    try {
      inspection.registeredDatabases = readAgentDatabasePreflightTargets(database, pathname);
      inspection.deletionJournal = readRetainedAgentDeletionsFromDatabase(
        database,
        pathname,
        input.purpose,
      );
    } catch (error) {
      inspection.inspectionErrors.push(error);
      schemas.indeterminate.push({
        kind: "state",
        path: pathname,
        reason: `agent database registry query failed: ${formatErrorMessage(error)}`,
      });
    }
    return inspection;
  } catch (error) {
    if (input.requireStartupMigrationReadiness) {
      throw error;
    }
    const failure = normalizeOpenClawStateSchemaReadError(error, pathname);
    inspection.inspectionErrors.push(failure);
    schemas.indeterminate.push({
      kind: "state",
      path: pathname,
      reason: formatErrorMessage(failure),
    });
    return inspection;
  }
}
