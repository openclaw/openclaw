import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { registerNodeSqliteDisposeCallback } from "../infra/kysely-sync-cache-state.js";
import { isPathInside } from "../infra/path-guards.js";
import { sqlPublicationAnchor, type EngineConnection } from "../infra/sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
} from "../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import { registerSqliteSchemaMutationListener } from "../infra/sqlite-schema-facts.js";
import {
  readDatabasePathIdentity,
  resolveDatabasePathKey,
  resolveDatabasePathKeyAsync,
} from "../infra/sqlite-worker-identity.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  AgentDatabaseSchemaAdmissionChangedError,
  AgentDatabaseSchemaAdmissionInvalidError,
} from "./agent-database-admission-error.js";
import {
  clearPersistedOpenClawAgentCanonicalValidation,
  hasPersistedOpenClawAgentCanonicalValidation,
  loadOpenClawAgentCanonicalValidationReceipt,
} from "./openclaw-agent-canonical-validation-receipt.js";
import { assertCanonicalSessionValidationSchema } from "./openclaw-agent-canonical-validation-schema.js";
import { CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import {
  findOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
} from "./openclaw-agent-db-identity.js";
import {
  matchesAgentDatabaseReadCandidatePath,
  type OpenClawAgentDatabaseReadCandidateResource,
} from "./openclaw-agent-db-resources.js";
import { readAgentDatabaseSchemaVersion } from "./openclaw-agent-db-schema-read.js";
import {
  agentDatabaseValidationKey,
  type AgentValidationRevoker,
  createOpenClawAgentDatabaseValidationReceipt,
  matchesAgentDatabaseValidation as matchesValidation,
  type OpenClawAgentDatabaseValidation,
  revokeAgentDatabaseValidation,
} from "./openclaw-agent-db-validation-facts.js";
import { createAgentValidationObservation } from "./openclaw-agent-db-validation-observation.js";
import {
  adoptAgentValidationSchema,
  matchesValidationSchema,
  publishAgentValidationSchema,
} from "./openclaw-agent-db-validation-schema.js";

export type { OpenClawAgentDatabaseValidation } from "./openclaw-agent-db-validation-facts.js";

export type OpenClawAgentDatabaseReadValidation = Omit<OpenClawAgentDatabaseValidation, "schema">;
type ValidationDatabase = { db: EngineConnection; path: string; agentId: string };
type ValidationSource = Pick<ValidationDatabase, "agentId" | "path"> & { canonicalPath?: string };
type ValidationPath = string | { canonicalPath: string };
type CanonicalValidationDatabase = { db: EngineConnection; path?: string; agentId: string };
type ValidationEntry = {
  agentId?: string;
  validation?: OpenClawAgentDatabaseValidation;
  integrityVerified: boolean;
  revoked?: true;
};

const validatedPaths = resolveGlobalSingleton<Map<string, ValidationEntry>>(
  Symbol.for("openclaw.agentDatabaseValidatedPaths"),
  () => new Map(),
  () => clearOpenClawAgentDatabaseValidationCache(),
);
const validationObservation = createAgentValidationObservation(
  (pathname) => validatedPaths.get(pathname)?.validation,
  (pathname, identity) =>
    invalidatePathValidation(pathname, "a database file identity change", identity),
);

const validationBindings = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseValidationBindings"),
  () =>
    new WeakMap<
      EngineConnection,
      { validation: OpenClawAgentDatabaseValidation; unregister: () => void }
    >(),
);

function bindValidationLifetime(
  database: ValidationDatabase,
  validation: OpenClawAgentDatabaseValidation,
): void {
  const current = validationBindings.get(database.db);
  if (!database.db.isOpen || current?.validation === validation) {
    return;
  }
  current?.unregister();
  const key = readOpenClawAgentDatabaseIdentity(database).canonicalPath;
  const anchor = sqlPublicationAnchor(database.db);
  const unobserve = registerSqliteSchemaMutationListener(anchor, (observed) => {
    const revoke = (schema: OpenClawAgentDatabaseValidation["schema"]) => {
      if (
        schema &&
        (!observed ||
          schema.postgres ||
          schema.facts.schemaVersion !== observed.schemaVersion ||
          schema.facts.userVersion !== observed.userVersion)
      ) {
        Atomics.store(new Int32Array(schema.valid), 0, 0);
      }
    };
    revoke(validation.schema);
    const published = validatedPaths.get(key)?.validation;
    if (
      published?.schema &&
      published.agentId === validation.agentId &&
      published.identity === validation.identity
    ) {
      revoke(published.schema);
    }
  });
  const unregister = registerNodeSqliteDisposeCallback(anchor, (reason) => {
    if (reason === "replace") {
      revokeAgentDatabaseValidation(validation, "connection replacement");
    }
    validationBindings.delete(database.db);
    unobserve();
    unregister();
  });
  validationBindings.set(database.db, {
    validation,
    unregister: () => {
      unobserve();
      unregister();
    },
  });
}

export function invalidateOpenClawAgentDatabaseSchema(database: ValidationDatabase): void {
  const schema = getOpenClawAgentDatabaseValidation(database)?.schema;
  if (schema) {
    Atomics.store(new Int32Array(schema.valid), 0, 0);
  }
}

export function adoptOpenClawAgentDatabaseSchema(
  database: ValidationDatabase,
  reuseIntegrity = true,
  required = false,
): boolean {
  return adoptAgentValidationSchema(
    database,
    getOpenClawAgentDatabaseValidation(database),
    reuseIntegrity,
    required,
  );
}

export function hasRevokedOpenClawAgentDatabaseValidation(
  pathname: ValidationPath,
  received?: OpenClawAgentDatabaseValidation,
): boolean {
  const previous = validatedPaths.get(
    typeof pathname === "string" ? resolveDatabasePathKey(pathname) : pathname.canonicalPath,
  );
  return (
    (received !== undefined && Atomics.load(new Int32Array(received.valid), 0) !== 1) ||
    previous?.revoked === true ||
    (previous?.validation !== undefined &&
      Atomics.load(new Int32Array(previous.validation.valid), 0) !== 1)
  );
}

export function getOpenClawAgentDatabaseValidation(
  database: ValidationDatabase,
): OpenClawAgentDatabaseValidation | undefined {
  const pathname = readOpenClawAgentDatabaseIdentity(database).canonicalPath;
  let entry = validatedPaths.get(pathname);
  if (entry?.revoked) {
    return undefined;
  }
  if (
    !entry?.integrityVerified ||
    !entry.validation ||
    (entry.validation.schema &&
      Atomics.load(new Int32Array(entry.validation.schema.valid), 0) !== 1) ||
    !matchesValidation(database, entry.validation)
  ) {
    const validation = getSqliteDatabaseAdmission(database.db, agentDatabaseValidationKey);
    if (validation && matchesValidation(database, validation)) {
      if (
        entry &&
        (entry.agentId === undefined || entry.agentId === database.agentId) &&
        (!entry.validation || matchesValidation(database, entry.validation))
      ) {
        entry.agentId = database.agentId;
        if (entry.validation && entry.validation.receiptId === validation.receiptId) {
          entry.validation.schema = validation.schema;
        } else {
          entry.validation = validation;
        }
        entry.integrityVerified = true;
      } else {
        entry = { agentId: database.agentId, validation, integrityVerified: true };
        validatedPaths.set(pathname, entry);
      }
    }
  }
  if (
    !entry?.integrityVerified ||
    !entry.validation ||
    !matchesValidation(database, entry.validation)
  ) {
    return undefined;
  }
  bindValidationLifetime(database, entry.validation);
  return entry.validation;
}

export function getOpenClawAgentDatabaseValidationForTransfer(
  database: ValidationSource,
): OpenClawAgentDatabaseValidation | undefined {
  const pathname =
    database.canonicalPath ??
    (validatedPaths.has(database.path) ? database.path : resolveDatabasePathKey(database.path));
  return readPathValidation(pathname, database.agentId);
}

function readPathValidation(pathname: string, agentId: string) {
  const entry = validatedPaths.get(pathname);
  if (
    !entry?.integrityVerified ||
    entry.validation?.agentId !== agentId ||
    Atomics.load(new Int32Array(entry.validation.valid), 0) !== 1
  ) {
    return undefined;
  }
  return entry.validation;
}

export async function captureOpenClawAgentDatabaseReadValidation(
  database: Pick<ValidationDatabase, "agentId" | "path">,
  mode: "retained" | "admission" = "retained",
) {
  let canonicalPath = validatedPaths.has(database.path)
    ? database.path
    : await resolveDatabasePathKeyAsync(database.path);
  const current = readPathValidation(canonicalPath, database.agentId);
  if (!current) {
    return undefined;
  }
  if (canonicalPath === database.path) {
    const preparation = validationObservation.observe(canonicalPath, mode === "admission");
    if (preparation) {
      await preparation;
    }
  } else {
    const capturedIdentity = await readDatabasePathIdentity(database.path);
    if (
      capturedIdentity.key !== `file:${current.identity}` ||
      capturedIdentity.birthtime !== current.birthtime
    ) {
      return undefined;
    }
    canonicalPath = capturedIdentity.canonicalPath;
  }
  if (readPathValidation(canonicalPath, database.agentId) !== current) {
    return undefined;
  }
  const { agentId, identity, birthtime, receiptId, valid, revokedBy, canonicalReady } = current;
  const validation: OpenClawAgentDatabaseReadValidation = {
    agentId,
    identity,
    birthtime,
    receiptId,
    valid,
    revokedBy,
    canonicalReady,
  };
  return {
    canonicalPath,
    validation,
    inputBytes:
      JSON.stringify(validation).length * 2 +
      valid.byteLength +
      revokedBy.byteLength +
      canonicalReady.byteLength,
    assertCurrent() {
      const retained =
        canonicalPath === database.path
          ? readPathValidation(canonicalPath, database.agentId)
          : getOpenClawAgentDatabaseValidationForTransfer(database);
      if (retained !== current) {
        throw new Error("Session reader validation is no longer current");
      }
    },
  };
}

export function retireReplacedAgentValidation(
  agentId: string,
  pathname: string,
  expectedIdentity?: { physicalIdentity: string },
): void {
  if (!expectedIdentity) {
    return;
  }
  const retainedValidation = getOpenClawAgentDatabaseValidationForTransfer({
    agentId,
    path: pathname,
    canonicalPath: pathname,
  });
  if (retainedValidation && retainedValidation.identity !== expectedIdentity.physicalIdentity) {
    invalidatePathValidation(
      pathname,
      "a database file identity change",
      retainedValidation.identity,
    );
  }
}

export function captureOpenClawAgentDatabaseValidationTransfer(
  database: Pick<ValidationDatabase, "agentId" | "path">,
): (identity: string, received: unknown) => boolean {
  const receive = captureValidationTransfer(database, false);
  return (identity, received) => receive(identity, received) === "accepted";
}

function captureValidationTransfer(
  database: ValidationSource,
  schemaRequired: boolean,
): (identity: string, received: unknown) => "accepted" | "stale" | "invalid" {
  const pathname = database.canonicalPath ?? resolveDatabasePathKey(database.path);
  const existing = validatedPaths.get(pathname);
  const captured: ValidationEntry =
    existing && (existing.agentId ?? existing.validation?.agentId) === database.agentId
      ? existing
      : {
          ...existing,
          agentId: database.agentId,
          integrityVerified: existing?.integrityVerified ?? false,
        };
  validatedPaths.set(pathname, captured);
  const capturedValidation = captured.validation;
  const wasValid = capturedValidation
    ? Atomics.load(new Int32Array(capturedValidation.valid), 0)
    : undefined;
  return (identity, value) => {
    const received = agentDatabaseValidationKey.read(value);
    if (
      !received ||
      received.agentId !== database.agentId ||
      received.identity !== identity ||
      typeof received.birthtime !== "string" ||
      typeof received.receiptId !== "string" ||
      received.receiptId.length === 0
    ) {
      return "invalid";
    }
    const schema = received.schema;
    const valid = Atomics.load(new Int32Array(received.valid), 0);
    const schemaValid = schema && Atomics.load(new Int32Array(schema.valid), 0);
    if (
      (valid !== 0 && valid !== 1) ||
      (schemaRequired && (!schema || (schemaValid !== 0 && schemaValid !== 1)))
    ) {
      return "invalid";
    }
    if (
      (schemaRequired && schemaValid !== 1) ||
      validatedPaths.get(pathname) !== captured ||
      (capturedValidation &&
        wasValid === 1 &&
        Atomics.load(new Int32Array(capturedValidation.valid), 0) !== 1) ||
      (captured.validation !== capturedValidation &&
        captured.validation &&
        (captured.validation.identity !== identity ||
          Atomics.load(new Int32Array(captured.validation.valid), 0) !== 1)) ||
      Atomics.load(new Int32Array(received.valid), 0) !== 1
    ) {
      if (schemaRequired && validatedPaths.get(pathname)?.revoked) {
        revokeAgentDatabaseValidation(received, "a refused admission handoff");
      }
      return "stale";
    }
    if (
      captured.integrityVerified &&
      captured.validation?.agentId === database.agentId &&
      captured.validation.identity === identity &&
      captured.validation.birthtime === received.birthtime &&
      Atomics.load(new Int32Array(captured.validation.valid), 0) === 1
    ) {
      captured.validation.integrityVerifiedAt ??= received.integrityVerifiedAt;
      const currentSchema = captured.validation.schema;
      if (
        currentSchema &&
        schema &&
        schemaValid === 1 &&
        Atomics.load(new Int32Array(currentSchema.valid), 0) === 1 &&
        matchesValidationSchema(currentSchema, schema)
      ) {
        return "accepted";
      }
      if (currentSchema) {
        Atomics.store(new Int32Array(currentSchema.valid), 0, 0);
      }
      captured.validation.schema = schema;
      return "accepted";
    }
    if (hasRevokedOpenClawAgentDatabaseValidation({ canonicalPath: pathname })) {
      Atomics.store(new Int32Array(received.canonicalReady), 0, 0);
    }
    const aliases =
      captured.validation?.identity === identity
        ? [...validatedPaths].flatMap(([candidate, entry]) =>
            candidate !== pathname &&
            entry.validation?.agentId === database.agentId &&
            entry.validation.identity === identity
              ? [candidate]
              : [],
          )
        : [];
    if (wasValid !== 0 && captured.integrityVerified) {
      invalidatePathValidation(pathname, "a successor receipt");
    } else if (wasValid === 0) {
      for (const alias of aliases) {
        const superseded = validatedPaths.get(alias)?.validation;
        if (superseded && superseded.receiptId !== received.receiptId) {
          revokeAgentDatabaseValidation(superseded, "a superseded alias");
        }
      }
    }
    Object.assign(captured, { validation: received, integrityVerified: true, revoked: undefined });
    validatedPaths.set(pathname, captured);
    for (const alias of aliases) {
      validatedPaths.set(alias, { validation: received, integrityVerified: true });
    }
    return "accepted";
  };
}

export function captureOpenClawAgentDatabaseAdmissionPublication(
  database: ValidationSource,
): (identity: string, received: unknown) => void {
  const receive = captureValidationTransfer(database, true);
  return (identity, received) => {
    const result = receive(identity, received);
    if (result === "invalid") {
      throw new AgentDatabaseSchemaAdmissionInvalidError();
    }
    const schema = getOpenClawAgentDatabaseValidationForTransfer(database)?.schema;
    if (result === "stale" || !schema || Atomics.load(new Int32Array(schema.valid), 0) !== 1) {
      throw new AgentDatabaseSchemaAdmissionChangedError();
    }
  };
}

export function captureOpenClawAgentDatabaseAliasPublication(
  database: ValidationSource,
): (identity: string, received: unknown) => void {
  const publish = captureOpenClawAgentDatabaseAdmissionPublication(database);
  return (identity, received) => {
    const current = getOpenClawAgentDatabaseValidationForTransfer(database);
    if (
      isRecord(received) &&
      received.agentId === database.agentId &&
      received.identity === identity &&
      current?.identity === identity &&
      typeof received.receiptId === "string" &&
      received.receiptId.length > 0 &&
      current.receiptId === received.receiptId &&
      current.valid === received.valid &&
      current.schema &&
      isRecord(received.schema) &&
      current.schema.valid === received.schema.valid &&
      Atomics.load(new Int32Array(current.schema.valid), 0) === 1
    ) {
      return;
    }
    publish(identity, received);
  };
}

function canonicalValidationReceipt(
  database: CanonicalValidationDatabase,
): OpenClawAgentDatabaseValidation | undefined {
  const pathname = findOpenClawAgentDatabaseIdentity(database)?.canonicalPath;
  if (!database.db.isOpen || !pathname) {
    return undefined;
  }
  const validation = validatedPaths.get(pathname)?.validation;
  if (!validation || !matchesValidation(database, validation)) {
    return undefined;
  }
  bindValidationLifetime({ ...database, path: pathname }, validation);
  return validation;
}

export function hasOpenClawAgentCanonicalValidation(
  database: CanonicalValidationDatabase,
): boolean {
  const validation = canonicalValidationReceipt(database);
  if (validation) {
    return (
      Atomics.load(new Int32Array(validation.canonicalReady), 0) === 1 &&
      Atomics.load(new Int32Array(validation.valid), 0) === 1
    );
  }
  const pathname = findOpenClawAgentDatabaseIdentity(database)?.canonicalPath;
  if (
    !pathname ||
    database.db.isTransaction ||
    validatedPaths.get(pathname)?.validation !== undefined ||
    hasRevokedOpenClawAgentDatabaseValidation(pathname) ||
    !hasPersistedOpenClawAgentCanonicalValidation(database)
  ) {
    return false;
  }
  const canonical = createOpenClawAgentDatabaseValidationReceipt(database, true);
  const entry: ValidationEntry = validatedPaths.get(pathname) ?? {
    integrityVerified: false,
  };
  entry.validation = canonical;
  validatedPaths.set(pathname, entry);
  bindValidationLifetime({ ...database, path: pathname }, canonical);
  return true;
}

export function invalidateOpenClawAgentCanonicalValidation(
  database: CanonicalValidationDatabase,
): void {
  const validation = canonicalValidationReceipt(database);
  if (validation) {
    Atomics.store(new Int32Array(validation.canonicalReady), 0, 0);
    const pathname = findOpenClawAgentDatabaseIdentity(database)?.canonicalPath;
    if (pathname && validatedPaths.get(pathname)?.integrityVerified) {
      publishSqliteDatabaseAdmission(database.db, agentDatabaseValidationKey, validation);
    }
  }
  clearPersistedOpenClawAgentCanonicalValidation(database);
}

export function markOpenClawAgentCanonicalValidation(
  database: CanonicalValidationDatabase,
): boolean {
  const validation = canonicalValidationReceipt(database);
  if (!validation) {
    return false;
  }
  const publish = () => {
    if (Atomics.load(new Int32Array(validation.valid), 0) === 1) {
      Atomics.store(new Int32Array(validation.canonicalReady), 0, 1);
    }
  };
  if (database.db.isTransaction) {
    return stageSqliteTransactionState(database.db, {
      stage: () => {},
      rollback: () => {},
      commit: publish,
    });
  }
  publish();
  return Atomics.load(new Int32Array(validation.valid), 0) === 1;
}

export function adoptOpenClawAgentDatabaseValidation(
  database: ValidationDatabase,
  validation: OpenClawAgentDatabaseValidation,
): boolean {
  if (!matchesValidation(database, validation)) {
    return false;
  }
  if (getOpenClawAgentDatabaseValidation(database)) {
    return true;
  }
  const pathname = readOpenClawAgentDatabaseIdentity(database).canonicalPath;
  if (hasRevokedOpenClawAgentDatabaseValidation(pathname)) {
    Atomics.store(new Int32Array(validation.canonicalReady), 0, 0);
  }
  invalidateOpenClawAgentDatabaseValidation(pathname, "a successor receipt");
  validatedPaths.set(pathname, { validation, integrityVerified: true });
  bindValidationLifetime(database, validation);
  return true;
}

function readOpenClawAgentCanonicalStore(database: {
  db: EngineConnection;
}): "empty" | "settled" | "unsettled" {
  if (
    database.db.isTransaction ||
    readAgentDatabaseSchemaVersion(database.db) < CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION
  ) {
    return "unsettled";
  }
  assertCanonicalSessionValidationSchema(database.db);
  // sqlite-allow-raw -- One admission snapshot proves an empty verified store without reading payloads.
  const row = database.db
    .prepare(`SELECT
    EXISTS(SELECT 1 FROM session_nodes) AS populated,
    EXISTS(SELECT 1 FROM session_canonical_validation_pending) AS pending`)
    .get();
  if (row?.pending !== 0) {
    return "unsettled";
  }
  return row.populated === 0 ? "empty" : "settled";
}

export function setOpenClawAgentDatabaseValidation(
  database: ValidationDatabase,
): OpenClawAgentDatabaseValidation {
  const pathname = readOpenClawAgentDatabaseIdentity(database).canonicalPath;
  const revoked = hasRevokedOpenClawAgentDatabaseValidation(pathname);
  const store = readOpenClawAgentCanonicalStore(database);
  const canonicalReady =
    store === "empty" ||
    (!revoked &&
      !database.db.isTransaction &&
      loadOpenClawAgentCanonicalValidationReceipt(database));
  let validation = createOpenClawAgentDatabaseValidationReceipt(database, canonicalReady);
  const entry = validatedPaths.get(pathname);
  if (
    !revoked &&
    entry &&
    (entry.agentId === undefined || entry.agentId === database.agentId) &&
    (!entry.validation || matchesValidation(database, entry.validation))
  ) {
    if (entry.validation) {
      if (validation.integrityVerifiedAt !== undefined) {
        entry.validation.integrityVerifiedAt = validation.integrityVerifiedAt;
      }
      if (canonicalReady || store !== "settled") {
        Atomics.store(new Int32Array(entry.validation.canonicalReady), 0, Number(canonicalReady));
      }
      validation = entry.validation;
    }
    entry.validation = validation;
    entry.integrityVerified = true;
  } else {
    invalidateOpenClawAgentDatabaseValidation(pathname, "a successor receipt");
    validatedPaths.set(pathname, { validation, integrityVerified: true });
  }
  bindValidationLifetime(database, validation);
  publishOpenClawAgentDatabaseSchema(database);
  return validation;
}

export function publishOpenClawAgentDatabaseSchema(database: ValidationDatabase): void {
  publishAgentValidationSchema(database, getOpenClawAgentDatabaseValidation(database));
}

export function invalidateOpenClawAgentDatabaseValidation(
  pathname: ValidationPath,
  revoker: AgentValidationRevoker,
  identity?: string,
): void {
  invalidatePathValidation(
    typeof pathname === "string" ? resolveDatabasePathKey(pathname) : pathname.canonicalPath,
    revoker,
    identity,
  );
}

function invalidatePathValidation(
  resolved: string,
  revoker: AgentValidationRevoker,
  identity = validatedPaths.get(resolved)?.validation?.identity,
): void {
  const paths = new Set([resolved]);
  if (identity) {
    for (const [candidate, entry] of validatedPaths) {
      if (entry.validation?.identity === identity) {
        paths.add(candidate);
      }
    }
  }
  for (const candidate of paths) {
    validationObservation.release(candidate);
    const entry = validatedPaths.get(candidate);
    const validation = entry?.validation;
    if (validation) {
      revokeAgentDatabaseValidation(validation, revoker);
    }
    validatedPaths.set(candidate, {
      agentId: entry?.agentId,
      validation,
      integrityVerified: false,
      revoked: true,
    });
  }
}

export function invalidateOpenClawAgentDatabaseValidationsForAgent(
  agentId: string,
  removedPaths: readonly string[],
): void {
  for (const pathname of removedPaths) {
    invalidateOpenClawAgentDatabaseValidation(pathname, "agent removal");
  }
  for (const [pathname, entry] of validatedPaths) {
    if (entry.validation?.agentId === agentId || entry.agentId === agentId) {
      invalidateOpenClawAgentDatabaseValidation(pathname, "agent removal");
    }
  }
}

export function clearOpenClawAgentDatabaseValidationCache(rootPath?: string): void {
  const rootKey = rootPath === undefined ? undefined : resolveDatabasePathKey(rootPath);
  for (const pathname of validatedPaths.keys()) {
    if (rootKey === undefined || isPathInside(rootKey, pathname)) {
      invalidateOpenClawAgentDatabaseValidation(pathname, "a validation cache reset");
      validatedPaths.delete(pathname);
    }
  }
}

export function releaseOpenClawAgentDatabaseReadValidation(
  candidates: readonly Pick<OpenClawAgentDatabaseReadCandidateResource, "path" | "scope">[],
  retainedPaths: readonly string[] = [],
): void {
  for (const pathname of validatedPaths.keys()) {
    if (
      !retainedPaths.some((retained) =>
        matchesAgentDatabaseReadCandidatePath({ path: retained }, pathname),
      ) &&
      candidates.some((candidate) => matchesAgentDatabaseReadCandidatePath(candidate, pathname))
    ) {
      validationObservation.release(pathname);
      validatedPaths.delete(pathname);
    }
  }
}
