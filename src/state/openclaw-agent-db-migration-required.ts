import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";

export class OpenClawAgentDatabaseMediaMigrationRequiredError extends StartupMaintenanceRequiredError {
  constructor(
    readonly pathname: string,
    readonly schemaVersion: number,
    hasAgentMetadata = true,
  ) {
    super(
      "agent-media",
      hasAgentMetadata
        ? `OpenClaw agent database ${pathname} uses schema version ${schemaVersion}; run openclaw doctor --fix to migrate persisted media before using it.`
        : `The database at ${pathname} has no OpenClaw agent ownership metadata. Select the intended agent database or restore it from a known-good backup before attempting a migration.`,
    );
    this.name = "OpenClawAgentDatabaseMediaMigrationRequiredError";
  }
}
