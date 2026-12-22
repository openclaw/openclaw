import {
  getOrLoadSqliteDatabaseAdmissionForPath,
  prepareSqliteDatabaseAdmission,
} from "../infra/sqlite-database-admission.js";
import { schemaAdmission } from "../infra/sqlite-schema-admission.js";
import type { PreparedSchemaHeaders } from "./agent-database-startup.types.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
export function recordStateSchemaPreparation(
  prepared: PreparedSchemaHeaders | undefined,
  stopped: boolean,
  env: NodeJS.ProcessEnv,
): void {
  if (stopped || prepared?.statePath !== resolveOpenClawStateSqlitePath(env)) {
    return;
  }
  const schema = getOrLoadSqliteDatabaseAdmissionForPath(
    prepared.statePath,
    schemaAdmission,
    () => undefined,
  );
  const identity = prepareSqliteDatabaseAdmission(prepared.statePath);
  if (schema && identity) {
    prepared.state = { identity, schemaAdmissionId: schema.admissionId };
  }
}

export function stateSchemaCheck(
  prepared: PreparedSchemaHeaders | undefined,
  isStopped: () => boolean,
  env: NodeJS.ProcessEnv,
): (() => boolean) | undefined {
  const state = prepared?.state;
  if (!prepared || !state || prepared.statePath !== resolveOpenClawStateSqlitePath(env)) {
    return undefined;
  }
  return () => {
    const schema = getOrLoadSqliteDatabaseAdmissionForPath(
      prepared.statePath,
      schemaAdmission,
      () => undefined,
    );
    return (
      !isStopped() &&
      prepareSqliteDatabaseAdmission(prepared.statePath) === state.identity &&
      schema?.admissionId === state.schemaAdmissionId
    );
  };
}
