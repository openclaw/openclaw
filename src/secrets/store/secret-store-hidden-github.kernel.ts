import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../../infra/sqlite-number.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { ensureSecretStoreSchema } from "../../state/openclaw-state-db-schema-additive.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../state/openclaw-state-db.generated.js";
import {
  assertHiddenGitHubSecretRecordName,
  classifyHiddenGitHubStoreName,
  GITHUB_DEVICE_STORE_MAX_AGE_MS,
  hiddenGitHubStoreKindFromPrefix,
  type HiddenGitHubStorePrefix,
} from "./secret-store-github-names.js";
import { withMissingSecretStoreFallback } from "./secret-store-sqlite.js";
import { SecretStoreValidationError } from "./secret-store-validation-error.js";
import { assertSecretStoreValueLength } from "./secret-store-value.js";
type HiddenGitHubStoreDatabase = Pick<OpenClawStateKyselyDatabase, "secret_store_entries">;
type HiddenGitHubStoreRow = Selectable<OpenClawStateKyselyDatabase["secret_store_entries"]>;
type GitHubIdentitySecretName = "github-connection" | "github-preview-connection";
export class PersonalGitHubStateError extends Error {
  constructor() {
    super("Personal GitHub state is invalid; disconnect and reconnect My GitHub.");
  }
}

export class GitHubPreviewStateError extends Error {
  constructor() {
    super("GitHub preview connection state is invalid.");
  }
}

export function readPersonalGitHubSecret(
  db: EngineConnection,
  profileId: string,
): string | undefined {
  return readGitHubIdentitySecret(db, profileId, "github-connection", PersonalGitHubStateError);
}

export function readGitHubPreviewSecret(
  db: EngineConnection,
  profileId: string,
): string | undefined {
  return readGitHubIdentitySecret(
    db,
    profileId,
    "github-preview-connection",
    GitHubPreviewStateError,
  );
}

function readGitHubIdentitySecret(
  db: EngineConnection,
  profileId: string,
  name: GitHubIdentitySecretName,
  StateError: new () => Error,
): string | undefined {
  return withMissingSecretStoreFallback(() => {
    const row = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<HiddenGitHubStoreDatabase>(db)
        .selectFrom("secret_store_entries")
        .select(["value", "kind", "allowed_hosts"])
        .where("scope_kind", "=", "identity")
        .where("scope_id", "=", profileId)
        .where("name", "=", name)
        .where("deleted_at_ms", "is", null),
    );
    if (row) {
      if (row.kind !== "secret" || row.allowed_hosts !== null) {
        throw new StateError();
      }
      try {
        assertSecretStoreValueLength(row.value, "secret");
      } catch (error) {
        if (error instanceof SecretStoreValidationError) {
          throw new StateError();
        }
        throw error;
      }
      registerSecretValueForRedaction(row.value);
    }
    return row?.value;
  }, undefined);
}

export function writePersonalGitHubSecret(
  db: EngineConnection,
  profileId: string,
  value: string | null,
): void {
  writeGitHubIdentitySecret(db, profileId, "github-connection", value);
}

export function writeGitHubPreviewSecret(
  db: EngineConnection,
  profileId: string,
  value: string | null,
): void {
  writeGitHubIdentitySecret(db, profileId, "github-preview-connection", value);
}

function writeGitHubIdentitySecret(
  db: EngineConnection,
  profileId: string,
  name: GitHubIdentitySecretName,
  value: string | null,
): void {
  const query = getNodeSqliteKysely<HiddenGitHubStoreDatabase>(db);
  if (value === null) {
    withMissingSecretStoreFallback(
      () =>
        executeSqliteQuerySync(
          db,
          query
            .deleteFrom("secret_store_entries")
            .where("scope_kind", "=", "identity")
            .where("scope_id", "=", profileId)
            .where("name", "=", name),
        ),
      undefined,
    );
    return;
  }
  assertSecretStoreValueLength(value, "secret");
  ensureSecretStoreSchema(db);
  const now = Date.now();
  upsertHiddenGitHubSecret(
    db,
    {
      scope_kind: "identity",
      scope_id: profileId,
      name,
      value,
      updated_by: null,
    },
    now,
  );
  registerSecretValueForRedaction(value);
}

function upsertHiddenGitHubSecret(
  db: EngineConnection,
  entry: Pick<HiddenGitHubStoreRow, "scope_kind" | "scope_id" | "name" | "value" | "updated_by">,
  now: number,
): void {
  const values = {
    value: entry.value,
    updated_by: entry.updated_by,
    kind: "secret",
    allowed_hosts: null,
    deleted_at_ms: null,
    updated_at_ms: now,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<HiddenGitHubStoreDatabase>(db)
      .insertInto("secret_store_entries")
      .values({ ...entry, ...values, created_at_ms: now })
      .onConflict((conflict) =>
        conflict.columns(["scope_kind", "scope_id", "name"]).doUpdateSet(values),
      ),
  );
}

function isLiveHiddenGitHubStoreRow(
  row: Pick<HiddenGitHubStoreRow, "created_at_ms" | "updated_at_ms">,
  kind: "device" | "oauth",
  now: number,
): boolean {
  const createdAtMs = normalizeSqliteNumber(row.created_at_ms);
  const updatedAtMs = normalizeSqliteNumber(row.updated_at_ms);
  return (
    createdAtMs !== undefined &&
    updatedAtMs !== undefined &&
    createdAtMs <= now &&
    (kind !== "device" || createdAtMs > now - GITHUB_DEVICE_STORE_MAX_AGE_MS)
  );
}

function selectHiddenGitHubSecretRecords(sqlite: EngineConnection) {
  return getNodeSqliteKysely<HiddenGitHubStoreDatabase>(sqlite)
    .selectFrom("secret_store_entries")
    .select(["name", "value", "created_at_ms", "updated_at_ms"])
    .where("scope_kind", "=", "team")
    .where("scope_id", "=", "")
    .where("kind", "=", "secret")
    .where("allowed_hosts", "is", null)
    .where("deleted_at_ms", "is", null);
}

export function writeHiddenGitHubSecretInDatabase(
  sqlite: EngineConnection,
  params: {
    name: string;
    value: string;
    expectedValue?: string;
    updatedBy?: string | null;
    now: number;
  },
): void {
  assertHiddenGitHubSecretRecordName(params.name);
  assertSecretStoreValueLength(params.value, "secret");
  if (
    params.expectedValue !== undefined &&
    readHiddenGitHubSecretInDatabase(sqlite, params.name, params.now) !== params.expectedValue
  ) {
    throw new Error("GitHub OAuth record changed before settlement");
  }
  ensureSecretStoreSchema(sqlite);
  upsertHiddenGitHubSecret(
    sqlite,
    {
      scope_kind: "team",
      scope_id: "",
      name: params.name,
      value: params.value,
      updated_by: params.updatedBy ?? null,
    },
    params.now,
  );
}

export function readHiddenGitHubSecretInDatabase(
  sqlite: EngineConnection,
  name: string,
  now: number,
): string | undefined {
  const kind = assertHiddenGitHubSecretRecordName(name);
  return withMissingSecretStoreFallback(() => {
    const row = executeSqliteQueryTakeFirstSync(
      sqlite,
      selectHiddenGitHubSecretRecords(sqlite).where("name", "=", name),
    );
    return row && isLiveHiddenGitHubStoreRow(row, kind, now) ? row.value : undefined;
  }, undefined);
}

export function listHiddenGitHubSecretsInDatabase(
  sqlite: EngineConnection,
  prefix: HiddenGitHubStorePrefix | undefined,
  now: number,
): Array<{ name: string; value: string }> {
  const kind = prefix === undefined ? undefined : hiddenGitHubStoreKindFromPrefix(prefix);
  return withMissingSecretStoreFallback(
    () =>
      executeSqliteQuerySync(
        sqlite,
        selectHiddenGitHubSecretRecords(sqlite)
          .where((eb) =>
            eb.or(
              (prefix === undefined ? ["github-device", "github-oauth"] : [prefix]).map(
                (selected) =>
                  eb.and([eb("name", ">=", `${selected}-`), eb("name", "<", `${selected}.`)]),
              ),
            ),
          )
          .orderBy("name", "asc"),
      ).rows.flatMap((row) => {
        const rowKind = classifyHiddenGitHubStoreName(row.name);
        return (rowKind === "device" || rowKind === "oauth") &&
          (kind === undefined || rowKind === kind) &&
          isLiveHiddenGitHubStoreRow(row, rowKind, now)
          ? [{ name: row.name, value: row.value }]
          : [];
      }),
    [],
  );
}

export function deleteHiddenGitHubSecretInDatabase(sqlite: EngineConnection, name: string): void {
  assertHiddenGitHubSecretRecordName(name);
  withMissingSecretStoreFallback(
    () =>
      executeSqliteQuerySync(
        sqlite,
        getNodeSqliteKysely<HiddenGitHubStoreDatabase>(sqlite)
          .deleteFrom("secret_store_entries")
          .where("scope_kind", "=", "team")
          .where("scope_id", "=", "")
          .where("name", "=", name),
      ),
    undefined,
  );
}
