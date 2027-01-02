import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Client } from "pg";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PortDescriptor } from "../infra/database-engine/port-descriptor.js";
import {
  admitDatabasePortDescriptor,
  materializeDatabasePort,
  inspectDatabasePort,
  readDatabasePortAllocations,
} from "../infra/database-engine/port.worker.js";
import type { PostgresCatalogFact } from "../infra/database-engine/postgres-catalog.js";
import { sha256File, syncDirectory } from "../infra/directory-durability.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { extractErrorCode } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { observePostgresAgentClaimRelease } from "../infra/update-postgres-agent-claim-release.js";
import {
  matchesRecoveryGatewayLease,
  observeGatewayLeaseRenewal,
  type GatewayLeaseRenewal,
  type CaptureGatewayOwner,
} from "../infra/update-postgres-gateway-release.js";
import { isPostgresUpdateRecoveryMetadata } from "../infra/update-postgres-recovery-metadata.js";
import {
  readSnapshotExportEnvelope,
  writePostgresExportEnvelope,
  type PostgresExportEnvelope,
} from "./export-envelope.js";
import type { GitBackupIdentity } from "./git-backup-codec.js";
import { createGitBackupRowTransform } from "./git-backup-sanitizer.js";
import {
  fingerprintPostgresGeneration,
  fingerprintPostgresUpdateContents,
  inspectPostgresGeneration,
  projectNativeStatePortMetadata,
  readPostgresConnectionIdentity,
} from "./postgres-generation.js";

type Anchor = Pick<PostgresExportEnvelope["source"], "engine" | "storeId" | "namespace">;

export async function captureDatabaseArtifact(file: string) {
  await using handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const stat = await handle.stat();
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Database artifact must be an unaliased regular file: ${file}`);
  }
  const { digest, bytes } = await sha256File(handle);
  return { path: file, sha256: digest, size: bytes };
}

async function artifact(file: string) {
  const { sha256, size } = await captureDatabaseArtifact(file);
  return { sha256, sizeBytes: size };
}

export async function assertDatabaseArtifact(
  expected: Awaited<ReturnType<typeof captureDatabaseArtifact>>,
) {
  if (!isDeepStrictEqual(await captureDatabaseArtifact(expected.path), expected)) {
    throw new Error(`Database artifact changed: ${expected.path}`);
  }
}

export async function exportPostgresBackup(params: {
  client: Client;
  descriptor: PortDescriptor;
  anchor: Anchor;
  sourcePath: string;
  directory: string;
  profile: PostgresExportEnvelope["profile"];
  assertCurrent: () => void;
  gitIdentity?: GitBackupIdentity;
}): Promise<PostgresExportEnvelope> {
  const { client, descriptor, anchor } = params;
  const raw = path.join(params.directory, ".export.sqlite");
  const image = path.join(params.directory, "database.sqlite");
  const anchorPath = path.join(params.directory, "anchor.sqlite");
  let verification;
  {
    params.assertCurrent();
    await fs.writeFile(raw, "", { flag: "wx", mode: 0o600 });
    using db = openNodeSqliteDatabase(raw, { readBigInts: true });
    const source = { engine: "postgres" as const, db: client, namespace: anchor.namespace };
    verification = await materializeDatabasePort({
      source,
      destination: { engine: "sqlite", db },
      descriptor,
      storeId: anchor.storeId,
      assertCurrent: params.assertCurrent,
      transformRow: params.gitIdentity
        ? createGitBackupRowTransform(
            params.gitIdentity,
            descriptor.id,
            new Set(descriptor.tables.map(({ name }) => name)),
          )
        : undefined,
    });
    verification.allocations = await readDatabasePortAllocations(source, descriptor);
  }
  const sanitizedDifferences: string[] = [];
  params.assertCurrent();
  if (params.profile === "exact") {
    await fs.rename(raw, image);
  } else {
    const { createVerifiedSqliteSnapshot } = await import("../infra/sqlite-snapshot.js");
    const { sanitizeOpenClawGlobalStateSnapshot } =
      await import("../state/openclaw-state-snapshot-sanitizer.js");
    await createVerifiedSqliteSnapshot({
      sourcePath: raw,
      targetPath: image,
      sourceAcquisition: {
        mode: "isolated-process",
        stagingRoot: params.directory,
        preserveSourceArtifacts: true,
      },
      preserveRowIds: true,
      async transform(db) {
        if (params.gitIdentity) {
          sanitizedDifferences.push("git-exclude-secrets");
        }
        const before = /* sqlite-allow-raw: count the sanitizer's native changes. */ db
          .prepare("SELECT total_changes() AS n")
          .get()?.n;
        sanitizeOpenClawGlobalStateSnapshot(db);
        const { embedSessionColdArchivesInSnapshotInWorker } =
          await import("../config/sessions/session-cold-storage-backup.worker.js");
        await embedSessionColdArchivesInSnapshotInWorker({
          database: db,
          sourceStorePath: params.sourcePath,
        });
        const after = /* sqlite-allow-raw: count the sanitizer's native changes. */ db
          .prepare("SELECT total_changes() AS n")
          .get()?.n;
        if (after !== before) {
          sanitizedDifferences.push("transient-state");
        }
        if (params.gitIdentity) {
          verification.tables = (
            await inspectDatabasePort({ engine: "sqlite", db }, descriptor)
          ).tables;
        }
      },
    });
    await fs.unlink(raw);
  }
  const manifest: PostgresExportEnvelope = {
    schemaVersion: 2,
    snapshotId: path.basename(params.directory),
    createdAt: new Date().toISOString(),
    profile: params.profile,
    source: { ...anchor, owner: descriptor.id, schemaVersion: descriptor.version },
    exportSchemaVersion: descriptor.version,
    activeFragments: [...descriptor.activeFragments!],
    verification,
    artifacts: {
      "database.sqlite": await artifact(image),
      "anchor.sqlite": await artifact(anchorPath),
    },
    sanitizedDifferences,
  };
  params.assertCurrent();
  await writePostgresExportEnvelope(params.directory, manifest);
  return manifest;
}

export async function clonePostgresSchema(params: {
  client: Client;
  descriptor: PortDescriptor;
  anchor: Anchor;
  assertCurrent: () => void;
  namespace?: string;
  deferFailureCleanup?: boolean;
}) {
  const namespace = params.namespace ?? `restore_${randomUUID().replaceAll("-", "")}`;
  try {
    const verification = await materializeDatabasePort({
      source: { engine: "postgres", db: params.client, namespace: params.anchor.namespace },
      destination: { engine: "postgres", db: params.client, namespace },
      descriptor: params.descriptor,
      storeId: params.anchor.storeId,
      assertCurrent: params.assertCurrent,
    });
    return { namespace, verification };
  } catch (error) {
    if (!params.deferFailureCleanup && !(isRecord(error) && error.code === "42P06")) {
      await discardPostgresNamespace(params.client, namespace);
    }
    throw error;
  }
}

export async function preparePostgresCaptureCatalog(client: Client) {
  await client.query("SET quote_all_identifiers = off");
}

export async function capturePostgresSchema(params: {
  client: Client;
  descriptor: PortDescriptor;
  anchor: Anchor;
  directory: string;
  prune?: {
    directoryPrefix: string;
    captureId: string;
    origin?: "standalone" | "startup" | "update";
  };
  assertCurrent: () => void;
}): Promise<PostgresExportEnvelope> {
  const { client, descriptor, anchor } = params;
  await preparePostgresCaptureCatalog(client);
  let schema: string | undefined;
  const marker = params.prune
    ? JSON.stringify({
        openclawCapture: {
          prefixHash: createHash("sha256").update(params.prune.directoryPrefix).digest("hex"),
          captureId: params.prune.captureId,
          ...(params.prune.origin === "update"
            ? { update: true }
            : { origin: params.prune.origin }),
        },
      })
    : undefined;
  try {
    const copied = await clonePostgresSchema({
      ...params,
      descriptor: {
        ...descriptor,
        postgresPostData: (namespace) =>
          `${descriptor.postgresPostData?.(namespace) ?? ""}\n;\n` +
          (marker ? `COMMENT ON SCHEMA "${namespace}" IS ${client.escapeLiteral(marker)}` : ""),
      },
    });
    schema = copied.namespace;
    const manifest: PostgresExportEnvelope = {
      schemaVersion: 2,
      snapshotId: path.basename(params.directory),
      createdAt: new Date().toISOString(),
      profile: "exact",
      source: { ...anchor, owner: descriptor.id, schemaVersion: descriptor.version },
      exportSchemaVersion: descriptor.version,
      activeFragments: [...descriptor.activeFragments!],
      verification: copied.verification,
      carrier: "postgres-schema",
      schema,
      artifacts: { "anchor.sqlite": await artifact(path.join(params.directory, "anchor.sqlite")) },
      sanitizedDifferences: [],
    };
    params.assertCurrent();
    await writePostgresExportEnvelope(params.directory, manifest);
    return manifest;
  } catch (error) {
    if (schema) {
      await discardPostgresNamespace(client, schema);
    }
    throw error;
  }
}

function assertPostgresRestoreVersion(
  descriptor: PortDescriptor,
  manifest: PostgresExportEnvelope,
) {
  if (
    descriptor.version !== manifest.exportSchemaVersion ||
    descriptor.version !== manifest.source.schemaVersion
  ) {
    throw new Error("PostgreSQL backup requires its matching family schema version.");
  }
}

export async function restorePostgresBackup(params: {
  client: Client;
  descriptor: PortDescriptor;
  manifest: PostgresExportEnvelope;
  directory: string;
  anchorPath: string;
  profile: PostgresExportEnvelope["profile"];
  assertCurrent: () => void;
}) {
  const { client, descriptor, manifest } = params;
  assertPostgresRestoreVersion(descriptor, manifest);
  const namespace = `restore_${randomUUID().replaceAll("-", "")}`;
  try {
    using image = manifest.schema
      ? undefined
      : openNodeSqliteDatabase(path.join(params.directory, "database.sqlite"), {
          readOnly: true,
          readBigInts: true,
        });
    params.assertCurrent();
    const verified = await materializeDatabasePort({
      source: image
        ? { engine: "sqlite", db: image }
        : { engine: "postgres", db: client, namespace: manifest.schema! },
      destination: { engine: "postgres", db: client, namespace },
      descriptor,
      storeId: manifest.source.storeId,
      sourceAllocations: manifest.verification.allocations,
      activeFragments: manifest.activeFragments,
      assertCurrent: params.assertCurrent,
      legacyDigest: !manifest.verification.digest,
    });
    if (params.profile === "exact" && !isDeepStrictEqual(verified, manifest.verification)) {
      throw new Error("Exact PostgreSQL export verification differs from its manifest.");
    }
    params.assertCurrent();
    await fs.copyFile(
      path.join(params.directory, "anchor.sqlite"),
      params.anchorPath,
      fs.constants.COPYFILE_EXCL,
    );
    if (
      !isDeepStrictEqual(await artifact(params.anchorPath), manifest.artifacts["anchor.sqlite"])
    ) {
      throw new Error("PostgreSQL restore anchor changed during preparation.");
    }
    {
      using anchor = openNodeSqliteDatabase(params.anchorPath);
      anchor.prepare("UPDATE openclaw_engine_anchor SET schema = ?").run(namespace);
    }
    return { namespace };
  } catch (error) {
    await discardPostgresNamespace(client, namespace);
    throw error;
  }
}

export async function discardPostgresNamespace(client: Client, namespace: string) {
  if (!/^restore_[a-f0-9]{32}$/.test(namespace)) {
    throw new Error("Refusing to discard a namespace not allocated by PostgreSQL restore.");
  }
  await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
}

export async function syncPostgresCaptureParent(parent: string) {
  const outcome = await syncDirectory(parent);
  if (outcome.status !== "synced") {
    const code = outcome.code ? ` (${outcome.code})` : "";
    throw Object.assign(
      new Error(`PostgreSQL capture retirement requires directory synchronization${code}.`),
      { code: outcome.code },
    );
  }
}

export type PostgresCleanupRetry = "capture" | "retirement" | "both";

type RetirementDeferral = "capacity" | "update";

const retirementDeferrals = {
  capacity:
    "Automatic PostgreSQL retirement deferred: a second connection is required for cancellation",
  update: "Automatic PostgreSQL retirement deferred during an update",
  standby:
    "Automatic PostgreSQL retirement deferred: check synchronous standby availability before retrying",
  "track-counts-disabled": "Enable PostgreSQL track_counts before retiring recovery captures",
  "directory-sync-unavailable":
    "Restore directory synchronization support before retiring recovery captures",
};

export class PostgresRetirementDeferredError extends Error {
  constructor(
    readonly reason: keyof typeof retirementDeferrals = "capacity",
    readonly retirementPath?: string,
  ) {
    super(retirementDeferrals[reason]);
  }
}

export async function verifyPostgresCaptureOnConnection(
  db: Client,
  manifest: PostgresExportEnvelope,
  config?: OpenClawConfig,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { schema, source, verification } = manifest;
  await preparePostgresCaptureCatalog(db);
  if (!schema) {
    throw new Error("Expected a PostgreSQL server capture.");
  }
  const { loadDatabasePortDescriptor } =
    await import("../infra/database-engine/port-provider-descriptor.js");
  const descriptor = await loadDatabasePortDescriptor(source.owner, config, {
    version: source.schemaVersion,
  });
  assertPostgresRestoreVersion(descriptor, manifest);
  const endpoint = { engine: "postgres" as const, db, namespace: schema };
  const admitted = await admitDatabasePortDescriptor(
    endpoint,
    descriptor,
    manifest.activeFragments,
  );
  signal?.throwIfAborted();
  const { catalog: _catalog, ...actual } = await inspectDatabasePort(
    endpoint,
    admitted,
    source.storeId,
    true,
    !verification.digest,
  );
  if (!isDeepStrictEqual(actual, verification)) {
    throw new Error("PostgreSQL capture data differs from its manifest.");
  }
}

const retirementFiles = ["manifest.json", "anchor.sqlite"];

export async function assertRetirementEntries(directory: string, requireComplete: boolean) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (
    (requireComplete && entries.length !== retirementFiles.length) ||
    entries.some((entry) => !entry.isFile() || !retirementFiles.includes(entry.name))
  ) {
    throw new Error("Unexpected entries in PostgreSQL recovery capture.");
  }
}

async function matchedCaptureManifest(
  capturePath: string,
  directory: string,
  schema: string,
  storeId: string,
) {
  const envelope = await readSnapshotExportEnvelope(capturePath, path.basename(directory));
  return envelope.engine === "postgres" &&
    envelope.manifest.schema === schema &&
    envelope.manifest.source.storeId === storeId &&
    isDeepStrictEqual(
      envelope.manifest.artifacts["anchor.sqlite"],
      await artifact(path.join(capturePath, "anchor.sqlite")),
    )
    ? envelope.manifest
    : undefined;
}

async function matchesDeferredStore(
  client: Client,
  schema: string,
  storeId: string,
  markedStoreId: unknown,
  capturePath: string | undefined,
  directory: string,
) {
  const table = `"${schema}".openclaw_schema_meta`;
  try {
    await client.query(`BEGIN READ ONLY; LOCK TABLE ${table} IN ACCESS SHARE MODE NOWAIT`);
    const { rows } = await client.query<{ store_id: string }>(
      `SELECT store_id FROM ${table} LIMIT 2`,
    );
    return rows.length === 1 && rows[0]!.store_id === storeId;
  } catch (error) {
    if (extractErrorCode(error) !== "55P03") {
      throw error;
    }
  } finally {
    await client.query("ROLLBACK");
  }
  if (typeof markedStoreId === "string") {
    return markedStoreId === storeId;
  }
  return capturePath
    ? matchedCaptureManifest(capturePath, directory, schema, storeId)
        .then(Boolean)
        .catch(() => undefined)
    : undefined;
}

export class PostgresCaptureStagingError extends Error {
  constructor(
    readonly directory: string,
    destination: string,
    captureId: string,
    cause: unknown,
  ) {
    const code = extractErrorCode(cause);
    const reason = typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? ` (${code})` : "";
    const parent = path.dirname(directory);
    const remedy =
      code === "EACCES" || code === "EPERM"
        ? `Restore write and search permissions on ${parent}`
        : `Check free space and write access on ${parent}`;
    super(
      `Cannot stage PostgreSQL capture at ${destination}${reason}. ${remedy}. ` +
        "Preview with openclaw backup cleanup-postgres --dry-run. " +
        `If still eligible, retry only this copy with openclaw backup cleanup-postgres --remove ${captureId} --yes.`,
      { cause },
    );
  }
}

export class PostgresCaptureDependencyError extends Error {
  constructor(
    readonly schema: string,
    readonly identity: string,
  ) {
    super(`Keeping PostgreSQL capture: external object ${identity} depends on it`);
  }
}

async function assertCaptureHasNoExternalDependents(client: Client, schema: string) {
  const { rows } = await client.query<{ identity: string }>(
    `WITH sources AS (
       SELECT 'pg_catalog.pg_namespace'::regclass AS classid, pg_catalog.to_regnamespace($1)::oid AS oid
       UNION ALL SELECT 'pg_catalog.pg_class'::regclass, oid FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.to_regnamespace($1)
       UNION ALL SELECT 'pg_catalog.pg_type'::regclass, oid FROM pg_catalog.pg_type WHERE typnamespace = pg_catalog.to_regnamespace($1)
       UNION ALL SELECT 'pg_catalog.pg_proc'::regclass, oid FROM pg_catalog.pg_proc WHERE pronamespace = pg_catalog.to_regnamespace($1)
       UNION ALL SELECT 'pg_catalog.pg_ts_config'::regclass, oid FROM pg_catalog.pg_ts_config WHERE cfgnamespace = pg_catalog.to_regnamespace($1)
     )
     SELECT dependent.identity
       FROM sources s
       JOIN pg_catalog.pg_depend d ON d.refclassid = s.classid AND d.refobjid = s.oid
       LEFT JOIN pg_catalog.pg_rewrite rule ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = rule.oid
       LEFT JOIN pg_catalog.pg_trigger trig ON d.classid = 'pg_catalog.pg_trigger'::regclass AND d.objid = trig.oid
       LEFT JOIN pg_catalog.pg_attrdef def ON d.classid = 'pg_catalog.pg_attrdef'::regclass AND d.objid = def.oid
       CROSS JOIN LATERAL pg_catalog.pg_identify_object(
         CASE WHEN coalesce(rule.ev_class, trig.tgrelid, def.adrelid) IS NULL THEN d.classid ELSE 'pg_catalog.pg_class'::regclass END,
         coalesce(rule.ev_class, trig.tgrelid, def.adrelid, d.objid), d.objsubid
       ) dependent
      WHERE d.deptype <> 'i' AND dependent.schema IS DISTINCT FROM pg_catalog.quote_ident($1)
      LIMIT 1`,
    [schema],
  );
  if (rows[0]) {
    throw new PostgresCaptureDependencyError(schema, rows[0].identity);
  }
}

async function dropRetiredCapture(
  client: Client,
  schema: string,
  automatic: boolean,
  assertCurrent: () => Promise<void>,
  verifyLocked: () => Promise<void>,
) {
  const { rows } = await client.query<{ kind: string; name: string }>(
    `SELECT relkind AS kind, relname AS name FROM pg_catalog.pg_class
       WHERE relnamespace = pg_catalog.to_regnamespace($1) AND relkind IN ('v', 'r')
     UNION ALL SELECT 'f', proname FROM pg_catalog.pg_proc WHERE pronamespace = pg_catalog.to_regnamespace($1)
     UNION ALL SELECT 'c', cfgname FROM pg_catalog.pg_ts_config WHERE cfgnamespace = pg_catalog.to_regnamespace($1)`,
    [schema],
  );
  const namespace = client.escapeIdentifier(schema);
  const members = (kind: string) =>
    rows
      .filter((row) => row.kind === kind)
      .map((row) => `${namespace}.${client.escapeIdentifier(row.name)}`);
  const tables = members("r");
  if (tables.length > 0) {
    await client.query(`LOCK TABLE ONLY ${tables.join(", ONLY ")} IN ACCESS EXCLUSIVE MODE`);
  }
  await assertCaptureHasNoExternalDependents(client, schema);
  await verifyLocked();
  for (const [kind, type] of [
    ["v", "VIEW"],
    ["r", "TABLE"],
    ["f", "FUNCTION"],
    ["c", "TEXT SEARCH CONFIGURATION"],
  ] as const) {
    const names = members(kind);
    if (names.length > 0) {
      await assertCurrent();
      await client.query(`DROP ${type} ${names.join(", ")} RESTRICT`);
    }
  }
  const drop = `DROP SCHEMA ${namespace} RESTRICT`;
  if (!automatic) {
    await assertCurrent();
    await assertCaptureHasNoExternalDependents(client, schema);
    await client.query(drop);
    return;
  }
  const deletionCounts = async () => {
    const result = await client.query<{ schemas: string; memberships: string }>(
      `SELECT pg_catalog.pg_stat_get_xact_tuples_deleted('pg_catalog.pg_namespace'::regclass)::text AS schemas,
              pg_catalog.pg_stat_get_xact_tuples_deleted('pg_catalog.pg_publication_namespace'::regclass)::text AS memberships`,
    );
    return result.rows[0]!;
  };
  const before = await deletionCounts();
  await assertCurrent();
  await client.query(`SAVEPOINT capture_schema; ${drop}`);
  const after = await deletionCounts();
  if (before.memberships !== after.memberships) {
    await client.query("ROLLBACK TO SAVEPOINT capture_schema");
    await assertCaptureHasNoExternalDependents(client, schema);
    throw new Error("Keeping PostgreSQL capture: publication membership changed during retirement");
  }
  if (BigInt(after.schemas) !== BigInt(before.schemas) + 1n) {
    throw new Error(
      "Keeping PostgreSQL capture: cannot verify schema retirement. Check PostgreSQL track_counts.",
    );
  }
}

async function checkRetirementDurability(client: Client) {
  const { rows } = await client.query<{ track_counts: string; standbys: string }>(
    "SELECT current_setting('track_counts') AS track_counts, current_setting('synchronous_standby_names') AS standbys",
  );
  if (rows[0]?.track_counts !== "on") {
    throw new PostgresRetirementDeferredError("track-counts-disabled");
  }
  if (!rows[0].standbys) {
    return false;
  }
  const replicas = await client.query<{ connected: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_replication) AS connected",
  );
  if (!replicas.rows[0]?.connected) {
    throw new PostgresRetirementDeferredError("standby");
  }
  return true;
}

async function commitReplicatedRetirement(
  client: Client,
  directory: string,
  abort: AbortController,
) {
  const deferred = new PostgresRetirementDeferredError("standby", directory);
  let unconfirmed = false;
  const onWarning = () => {
    unconfirmed = true;
  };
  await client.query("SET LOCAL client_min_messages = warning");
  client.on("notice", onWarning);
  const timer = setTimeout(() => {
    unconfirmed = true;
    abort.abort(deferred);
  }, 3000);
  try {
    await client.query("COMMIT");
  } catch (error) {
    throw unconfirmed ? deferred : error;
  } finally {
    clearTimeout(timer);
    client.off("notice", onWarning);
  }
  if (unconfirmed) {
    throw deferred;
  }
}

export async function listDoctorPostgresCaptures(
  client: Client,
  directoryPrefixes: readonly string[],
) {
  const marked = await client.query<{ schema: string; note: string }>(
    "SELECT nspname AS schema, obj_description(oid, 'pg_namespace') AS note FROM pg_namespace WHERE nspname ~ '^restore_[a-f0-9]{32}$' AND pg_has_role(nspowner, 'USAGE') AND obj_description(oid, 'pg_namespace') IS NOT NULL",
  );
  const entries = [];
  const prefixes = new Map(
    directoryPrefixes.map((prefix) => [createHash("sha256").update(prefix).digest("hex"), prefix]),
  );
  for (const { schema, note } of marked.rows) {
    let marker: unknown;
    try {
      marker = JSON.parse(note);
    } catch {
      continue;
    }
    if (!isRecord(marker)) {
      continue;
    }
    const capture = marker.openclawCapture;
    if (
      !isRecord(capture) ||
      typeof capture.prefixHash !== "string" ||
      typeof capture.captureId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(capture.captureId)
    ) {
      continue;
    }
    const directoryPrefix = prefixes.get(capture.prefixHash);
    if (!directoryPrefix) {
      continue;
    }
    const directory = `${directoryPrefix}${capture.captureId}.postgres.bak`;
    const legacy = Object.keys(capture).length === 2 && Object.keys(marker).length === 1;
    const origin =
      capture.update === true
        ? "update"
        : capture.update === undefined
          ? capture.origin
          : undefined;
    entries.push({
      schema,
      note,
      marker,
      capture,
      captureId: capture.captureId,
      directoryPrefix,
      directory,
      legacy,
      origin,
    });
  }
  return entries;
}

export async function inspectDoctorPostgresCapture(
  client: Client,
  schema: string,
  directory: string,
) {
  await assertRetirementEntries(directory, true);
  await assertCaptureHasNoExternalDependents(client, schema);
  const { rows } = await client.query<{ bytes: string }>(
    `SELECT coalesce(sum(pg_catalog.pg_total_relation_size(oid)), 0)::text AS bytes
       FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.to_regnamespace($1) AND relkind IN ('r','m')`,
    [schema],
  );
  return Number(rows[0]!.bytes);
}

export async function pruneOrphanedPostgresCaptures(
  client: Client,
  params: {
    storeId: string;
    namespace: string;
    directoryPrefix: string;
    signal?: AbortSignal;
    assertCurrent: () => void | Promise<void>;
    manualOnly?: RetirementDeferral | "startup";
    pendingOnly?: boolean;
    selected?: ReadonlyMap<string, string>;
    legacySelection?: ReadonlyMap<string, string>;
    onLegacyAttempt?: (directory: string) => void;
    dropped?: string[];
    retired?: string[];
    retained?: Map<string, { schema: string; excluded: boolean }>;
    protectedSchemas?: readonly string[];
    liveSchemas?: ReadonlySet<string>;
    warn?: (directory: string, error: unknown, retry: PostgresCleanupRetry) => void;
  },
  {
    config,
    reserveControl,
    commitAbort,
  }: {
    config?: OpenClawConfig;
    reserveControl?: () => Promise<boolean>;
    commitAbort?: AbortController;
  } = {},
) {
  const syncParent = async (parent: string) => {
    try {
      await syncPostgresCaptureParent(parent);
    } catch (error) {
      if (!params.legacySelection) {
        throw error;
      }
      const refusal = new PostgresRetirementDeferredError("directory-sync-unavailable");
      const code = extractErrorCode(error);
      if (typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code)) {
        refusal.message += " (" + code + ")";
      }
      throw refusal;
    }
  };
  let manualOnly = params.manualOnly;
  let hasControl: boolean | undefined;
  const checkCapacity = async () => {
    if (hasControl === undefined) {
      const available = reserveControl ? await reserveControl() : true;
      if (!available) {
        manualOnly ??= "capacity";
      } else if (!manualOnly) {
        await preparePostgresCaptureCatalog(client);
      }
      hasControl = available;
    }
    return hasControl;
  };
  const assertCurrent = async () => {
    await params.assertCurrent();
    params.signal?.throwIfAborted();
  };
  const commit = async (
    automatic: boolean,
    standbyPath: string | undefined,
    change: () => Promise<unknown>,
  ) => {
    await client.query(
      automatic
        ? `BEGIN ISOLATION LEVEL READ COMMITTED;
           SELECT pg_catalog.set_config('synchronous_commit', 'on', true)
           WHERE pg_catalog.current_setting('synchronous_commit') <> 'remote_apply'`
        : "BEGIN ISOLATION LEVEL READ COMMITTED",
    );
    try {
      await assertCurrent();
      await change();
      await assertCurrent();
      if (standbyPath && commitAbort) {
        await commitReplicatedRetirement(client, standbyPath, commitAbort);
      } else {
        await client.query("COMMIT");
      }
      params.signal?.throwIfAborted();
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  };
  const marked = await listDoctorPostgresCaptures(client, [params.directoryPrefix]);
  const dropped = params.dropped ?? [];
  const deferred = new Map<string, "capture" | "retirement">();
  const selected = params.legacySelection ?? params.selected;
  for (const { schema, note, marker, capture, captureId, directory, legacy, origin } of marked) {
    params.signal?.throwIfAborted();
    if (schema === params.namespace || params.liveSchemas?.has(schema)) {
      params.retained?.set(directory, { schema, excluded: true });
      continue;
    }
    if (params.legacySelection && !legacy) {
      continue;
    }
    if (selected && selected.get(directory) !== schema) {
      continue;
    }
    if (params.legacySelection) {
      params.onLegacyAttempt?.(directory);
    }
    let cleanupTarget = directory;
    try {
      const existing = await fs.lstat(directory).catch(ignoreMissingPath);
      if (selected ? !existing?.isDirectory() : existing && !params.retained) {
        continue;
      }
      if ((!existing || selected) && params.protectedSchemas?.includes(schema)) {
        continue;
      }
      const retired = `${directory}.retiring-${schema}`;
      const pending = existing ? undefined : await fs.lstat(retired).catch(ignoreMissingPath);
      if (pending) {
        cleanupTarget = retired;
      }
      const automatic = Boolean(selected || pending) || capture.retiring === true;
      if (params.pendingOnly && !automatic) {
        continue;
      }
      if (
        (existing && !params.legacySelection && origin !== "standalone") ||
        (automatic && (origin === "update" || origin === "startup"))
      ) {
        if (existing) {
          params.retained?.set(directory, { schema, excluded: true });
        }
        continue;
      }
      const needsAutomaticCleanup = Boolean(existing || automatic);
      if (!manualOnly || !needsAutomaticCleanup) {
        await checkCapacity();
      }
      if (manualOnly && needsAutomaticCleanup) {
        if (manualOnly === "startup") {
          continue;
        }
        const matches = await matchesDeferredStore(
          client,
          schema,
          params.storeId,
          capture.retiring === true ? capture.storeId : undefined,
          (existing ?? pending)?.isDirectory() ? cleanupTarget : undefined,
          directory,
        );
        const retry = pending || capture.retiring === true ? "retirement" : "capture";
        if (matches) {
          deferred.set(
            existing && params.retained ? path.dirname(directory) : cleanupTarget,
            retry,
          );
        } else if (matches === undefined && manualOnly === "update" && (await checkCapacity())) {
          deferred.set(`${cleanupTarget} (store identity unavailable)`, retry);
        }
        continue;
      }
      const meta = await client
        .query<{ store_id: string }>(`SELECT store_id FROM "${schema}".openclaw_schema_meta`)
        .catch((error: unknown) => {
          params.signal?.throwIfAborted();
          if (existing && params.retained) {
            return undefined;
          }
          throw error;
        });
      if (meta?.rows.length === 1 && meta.rows[0]!.store_id === params.storeId) {
        if (existing && params.retained) {
          params.retained.set(directory, { schema, excluded: false });
          continue;
        }
        const synchronousStandby = automatic && (await checkRetirementDurability(client));
        if (synchronousStandby && (!commitAbort || !reserveControl || !params.signal)) {
          throw new PostgresRetirementDeferredError();
        }
        const parent = path.dirname(directory);
        if (selected) {
          if (params.legacySelection) {
            await syncParent(parent);
            await assertRetirementEntries(directory, true);
            if (await fs.lstat(retired).catch(ignoreMissingPath)) {
              throw new Error("A staged retirement already exists for this PostgreSQL capture.");
            }
          }
          await assertCaptureHasNoExternalDependents(client, schema);
          await assertCurrent();
          try {
            await fs.rename(directory, retired);
          } catch (cause) {
            if (!params.legacySelection) {
              throw cause;
            }
            throw new PostgresCaptureStagingError(directory, retired, captureId, cause);
          }
          cleanupTarget = retired;
        }
        const anchor = { engine: "postgres" as const, namespace: schema, storeId: params.storeId };
        let captureFingerprint = capture.retirementGeneration;
        if (selected || pending) {
          if (pending && !pending.isDirectory()) {
            throw new Error(`Unexpected PostgreSQL retirement path: ${retired}`);
          }
          if (capture.retiring !== true) {
            await assertRetirementEntries(retired, true);
            const manifest = await matchedCaptureManifest(
              retired,
              directory,
              schema,
              params.storeId,
            );
            if (!manifest) {
              throw new Error("Staged PostgreSQL recovery files do not match the marked capture");
            }
            captureFingerprint = await fingerprintPostgresDatabase({ client, anchor });
            await verifyPostgresCaptureOnConnection(client, manifest, config, params.signal);
          }
          await syncParent(parent);
          if (capture.retiring !== true || synchronousStandby) {
            const retirementNote =
              capture.retiring === true
                ? note
                : JSON.stringify({
                    ...marker,
                    openclawCapture: {
                      ...capture,
                      retiring: true,
                      storeId: params.storeId,
                      retirementGeneration: captureFingerprint,
                    },
                  });
            await commit(automatic, synchronousStandby ? retired : undefined, async () => {
              await assertCaptureHasNoExternalDependents(client, schema);
              await assertRetirementEntries(retired, capture.retiring !== true);
              await assertCurrent();
              await client.query(
                `COMMENT ON SCHEMA "${schema}" IS ${client.escapeLiteral(retirementNote)}`,
              );
            });
          }
        }
        await commit(automatic, synchronousStandby ? cleanupTarget : undefined, async () => {
          await dropRetiredCapture(client, schema, automatic, assertCurrent, async () => {
            if (!automatic) {
              const { rows } = await client.query<{ store_id: string }>(
                `SELECT store_id FROM "${schema}".openclaw_schema_meta
                  WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
                    WHERE nspname = $1 AND pg_catalog.pg_has_role(nspowner, 'USAGE')
                      AND pg_catalog.obj_description(oid, 'pg_namespace') = $2)
                  LIMIT 2`,
                [schema, note],
              );
              if (rows.length !== 1 || rows[0]?.store_id !== params.storeId) {
                throw new Error(
                  "Cannot reclaim PostgreSQL capture: store ID, owner or marker mismatch.",
                );
              }
              return;
            }
            if (
              typeof captureFingerprint !== "string" ||
              captureFingerprint !==
                fingerprintPostgresGeneration(
                  anchor,
                  await inspectPostgresGeneration(client, anchor),
                )
            ) {
              throw new Error(
                "Cannot verify the retiring PostgreSQL capture against its saved generation",
              );
            }
            if (selected || pending) {
              const files = await fs.readdir(retired);
              if (
                files.includes("manifest.json") &&
                files.includes("anchor.sqlite") &&
                !(await matchedCaptureManifest(retired, directory, schema, params.storeId))
              ) {
                throw new Error("Staged PostgreSQL recovery files do not match the marked capture");
              }
            }
          });
          if (!automatic) {
            return;
          }
          if (selected || pending) {
            await assertRetirementEntries(retired, false);
            for (const file of retirementFiles) {
              await assertCurrent();
              await fs.unlink(path.join(retired, file)).catch(ignoreMissingPath);
            }
            await assertCurrent();
            await fs.rmdir(retired);
          }
          await syncParent(parent);
        });
        dropped.push(schema);
        if (automatic) {
          params.retired?.push(directory);
        }
      }
    } catch (error) {
      params.signal?.throwIfAborted();
      if (!params.warn) {
        throw error;
      }
      params.warn(
        cleanupTarget,
        error,
        cleanupTarget !== directory || capture.retiring === true ? "retirement" : "capture",
      );
    }
  }
  if (deferred.size > 0 && manualOnly !== "startup") {
    const error = new PostgresRetirementDeferredError(manualOnly);
    if (!params.warn) {
      throw error;
    }
    const retries = new Set(deferred.values());
    params.warn(
      [...deferred.keys()].join(", "),
      error,
      retries.size > 1 ? "both" : retries.has("retirement") ? "retirement" : "capture",
    );
  }
  return dropped;
}

export async function fingerprintPostgresDatabase(params: {
  client: Client;
  anchor: Anchor;
  databaseIdentity?: string;
}) {
  const { client, anchor } = params;
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let success = false;
  try {
    if (
      params.databaseIdentity &&
      (await readPostgresConnectionIdentity(client)) !== params.databaseIdentity
    ) {
      throw new Error("Prepared PostgreSQL recovery belongs to a different database connection");
    }
    const fingerprint = fingerprintPostgresGeneration(
      anchor,
      await inspectPostgresGeneration(client, anchor),
    );
    success = true;
    return fingerprint;
  } finally {
    await client.query(success ? "COMMIT" : "ROLLBACK");
  }
}

type PostgresUpdateScan = {
  client: Client;
  anchor: Anchor;
  includeImage?: boolean;
  captureOwner?: CaptureGatewayOwner;
};
export async function fingerprintPostgresUpdateDatabase(params: PostgresUpdateScan) {
  await params.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    return await inspectPostgresUpdateSnapshot(params);
  } finally {
    await params.client.query("ROLLBACK");
  }
}

export async function inspectPostgresUpdateSnapshot(params: PostgresUpdateScan) {
  const { client, anchor } = params;
  const owner = !params.includeImage && params.captureOwner;
  const otherLeases = owner ? createHash("sha256") : undefined;
  const agentClaims = owner ? observePostgresAgentClaimRelease(owner) : undefined;
  let renewal: GatewayLeaseRenewal | undefined;
  let matching = 0;
  let remaining = 0;
  let sourceCatalog: PostgresCatalogFact[] | undefined;
  const inspected = await inspectPostgresGeneration(
    client,
    anchor,
    undefined,
    !params.includeImage,
    (facts) => {
      sourceCatalog = facts;
    },
    owner && otherLeases
      ? (row) => {
          const value: unknown = JSON.parse(row);
          if (matchesRecoveryGatewayLease(value, owner, "live")) {
            matching++;
            renewal = observeGatewayLeaseRenewal(value);
          } else {
            otherLeases.update(row).update("\n");
            remaining++;
          }
        }
      : undefined,
    agentClaims?.read,
  );
  const generation = {
    ...inspected,
    tables: Object.fromEntries(
      Object.entries(inspected.tables).filter(
        ([table]) => !isPostgresUpdateRecoveryMetadata(inspected.store, table),
      ),
    ),
  };
  const releasedState =
    owner && otherLeases && matching === 1 && generation.tables.state_leases?.rows === remaining + 1
      ? {
          ...generation,
          tables: {
            ...generation.tables,
            state_leases: { rows: remaining, sha256: otherLeases.digest("hex") },
          },
        }
      : undefined;
  const agents = releasedState
    ? await agentClaims?.bind(
        client,
        anchor.namespace,
        generation.tables.agent_database_leases?.rows,
      )
    : undefined;
  return {
    generation: fingerprintPostgresGeneration(anchor, generation),
    ...(owner && releasedState
      ? {
          renewal,
          ownerRelease: {
            owner,
            afterReleaseGeneration: fingerprintPostgresGeneration(anchor, releasedState),
            ...(agents
              ? {
                  agentRelease: {
                    claims: agents.claims,
                    generation: fingerprintPostgresGeneration(anchor, {
                      ...releasedState,
                      tables: {
                        ...releasedState.tables,
                        agent_database_leases: agents.remaining,
                      },
                    }),
                  },
                }
              : {}),
          },
        }
      : {}),
    contents: fingerprintPostgresUpdateContents(
      anchor,
      sourceCatalog
        ? await projectNativeStatePortMetadata(client, anchor, generation, sourceCatalog)
        : generation,
    ),
    imageGeneration: params.includeImage
      ? fingerprintPostgresGeneration(anchor, inspected)
      : undefined,
    databaseIdentity: await readPostgresConnectionIdentity(client),
    refreshMetadata: generation.store === "state",
  };
}
