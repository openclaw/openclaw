import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Client } from "pg";
import type { PortDescriptor } from "../infra/database-engine/port-descriptor.js";
import {
  materializeDatabasePort,
  inspectDatabasePort,
  readDatabasePortAllocations,
} from "../infra/database-engine/port.worker.js";
import type { PostgresCatalogFact } from "../infra/database-engine/postgres-catalog.js";
import { sha256File } from "../infra/directory-durability.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { observePostgresAgentClaimRelease } from "../infra/update-postgres-agent-claim-release.js";
import {
  matchesRecoveryGatewayLease,
  observeGatewayLeaseRenewal,
  type GatewayLeaseRenewal,
  type CaptureGatewayOwner,
} from "../infra/update-postgres-gateway-release.js";
import { isPostgresUpdateRecoveryMetadata } from "../infra/update-postgres-recovery-metadata.js";
import { writePostgresExportEnvelope, type PostgresExportEnvelope } from "./export-envelope.js";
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

export async function capturePostgresSchema(params: {
  client: Client;
  descriptor: PortDescriptor;
  anchor: Anchor;
  directory: string;
  prune?: { directoryPrefix: string; captureId: string };
  assertCurrent: () => void;
}): Promise<PostgresExportEnvelope> {
  const { client, descriptor, anchor } = params;
  let schema: string | undefined;
  const marker = params.prune
    ? JSON.stringify({
        openclawCapture: {
          prefixHash: createHash("sha256").update(params.prune.directoryPrefix).digest("hex"),
          captureId: params.prune.captureId,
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
  if (
    descriptor.version !== manifest.exportSchemaVersion ||
    descriptor.version !== manifest.source.schemaVersion
  ) {
    throw new Error("PostgreSQL backup requires its matching family schema version.");
  }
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

export async function pruneOrphanedPostgresCaptures(
  client: Client,
  params: { storeId: string; directoryPrefix: string },
) {
  const marked = await client.query<{ schema: string; note: string }>(
    "SELECT nspname AS schema, obj_description(oid, 'pg_namespace') AS note FROM pg_namespace WHERE nspname ~ '^restore_[a-f0-9]{32}$' AND pg_has_role(nspowner, 'USAGE') AND obj_description(oid, 'pg_namespace') IS NOT NULL",
  );
  const dropped: string[] = [];
  const prefixHash = createHash("sha256").update(params.directoryPrefix).digest("hex");
  for (const { schema, note } of marked.rows) {
    let marker: unknown;
    try {
      marker = JSON.parse(note);
    } catch {
      continue;
    }
    const capture = isRecord(marker) ? marker.openclawCapture : undefined;
    if (
      !isRecord(capture) ||
      capture.prefixHash !== prefixHash ||
      typeof capture.captureId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(capture.captureId)
    ) {
      continue;
    }
    const directory = `${params.directoryPrefix}${capture.captureId}.postgres.bak`;
    if (await fs.lstat(directory).catch(ignoreMissingPath)) {
      continue;
    }
    const meta = await client.query<{ store_id: string }>(
      `SELECT store_id FROM "${schema}".openclaw_schema_meta`,
    );
    if (meta.rows.length === 1 && meta.rows[0]!.store_id === params.storeId) {
      await discardPostgresNamespace(client, schema);
      dropped.push(schema);
    }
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
  try {
    if (
      params.databaseIdentity &&
      (await readPostgresConnectionIdentity(client)) !== params.databaseIdentity
    ) {
      throw new Error("Prepared PostgreSQL recovery belongs to a different database connection");
    }
    return fingerprintPostgresGeneration(anchor, await inspectPostgresGeneration(client, anchor));
  } finally {
    await client.query("ROLLBACK");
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
