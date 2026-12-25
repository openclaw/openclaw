import { isDeepStrictEqual } from "node:util";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Insertable, Selectable, Updateable } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  readLegacyMigrationReceiptFromDatabase,
  recordLegacyMigrationRun,
  recordLegacyMigrationSource,
} from "../../infra/state-migrations.receipts.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import type { SandboxPersistentExecWorkspaceBinding } from "./persistent-exec-store.types.js";
import { sandboxRegistryPublication } from "./registry-publication.js";
import type { SandboxBrowserRegistryEntry, SandboxRegistryEntry } from "./registry.types.js";
import type {
  SharedWorkspaceFilesMigration,
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";

export type SandboxRegistryInsert = Insertable<DB["sandbox_registry_entries"]>;
export type SandboxRegistryPrune = { now: number; idleHours: number; maxAgeDays: number };
export type SandboxRegistryCleanupOperations = {
  "sandboxRegistry.finishRemoval": { input: SandboxRegistryEntry; output: void };
  "sandboxRegistry.releaseLock": { input: SandboxRegistryLock; output: void };
};
export type SandboxRegistryLock = { containerName: string; owner: string };
type SandboxStatePathGuard = { stateOwnerPath?: SandboxStateOwnerPath };
export type SandboxRegistryOperations = {
  "sandboxRegistry.workspaceFilesMigration": {
    input: { migration: SharedWorkspaceFilesMigration } & SandboxStatePathGuard;
    output: void;
  };
  "sandboxRegistry.workspaceMigration": {
    input: {
      runtime: SharedWorkspaceRuntime;
      migration: SharedWorkspaceMigration;
      begin?: boolean;
    } & SandboxStatePathGuard;
    output: SharedWorkspaceMigration;
  };
  "sandboxRegistry.acquireLock": { input: SandboxRegistryLock; output: boolean };
  "sandboxRegistry.releaseLock": SandboxRegistryCleanupOperations["sandboxRegistry.releaseLock"];
  "sandboxRegistry.write": { input: SandboxRegistryWrite & SandboxStatePathGuard; output: void };
  "sandboxRegistry.reserve": {
    input: SandboxRegistryEntry & SandboxStatePathGuard;
    output: SandboxRegistryEntry;
  };
  "sandboxRegistry.beginRemoval": {
    input: {
      entry: SandboxRegistryEntry;
      reserveRuntime?: boolean;
      prune?: SandboxRegistryPrune;
      preservePersistentExecs?: boolean;
    } & SandboxStatePathGuard;
    output: SandboxRegistryEntry | null;
  };
};
export type SandboxRegistryWrite =
  | { operation: "update"; entry: SandboxRegistryEntry }
  | { operation: "updateBrowser"; entry: SandboxBrowserRegistryEntry }
  | { operation: "removeBrowser"; containerName: string }
  | {
      operation: "removeGeneration";
      kind: "container" | "browser";
      entry: SandboxRegistryEntry | SandboxBrowserRegistryEntry;
    }
  | { operation: "complete"; entry: SandboxRegistryEntry; retired: boolean }
  | { operation: "remove"; containerName: string; preserveRemovalIntent?: boolean };

type SandboxRegistryRow = Selectable<DB["sandbox_registry_entries"]>;
type SandboxRegistryDatabase = Pick<DB, "sandbox_registry_entries">;

function rowToUpdate(row: SandboxRegistryInsert): Updateable<DB["sandbox_registry_entries"]> {
  const { registry_kind: _registryKind, container_name: _containerName, ...update } = row;
  return update;
}

export function reserveSandboxRegistryInDatabase(
  db: EngineConnection,
  candidate: SandboxRegistryEntry,
): SandboxRegistryEntry {
  const rows = readRegistryRows(db, "container", {
    backendId: candidate.backendId ?? "docker",
    scopeKey: candidate.sessionKey,
  });
  const existing = rows.map((row) => rowToContainerEntry(row)).find((entry) => entry !== null);
  if (existing) {
    assertSandboxRegistryReservationCurrent(existing, candidate);
    if (!existing.runtimeState || !existing.workspaceDir) {
      existing.runtimeState ??= "pending";
      existing.workspaceDir ??= candidate.workspaceDir;
      insertSandboxRegistryRowInDatabase(db, containerEntryToRow(existing));
    }
    return existing;
  }
  if (readSandboxRegistryRowInDatabase(db, "container", candidate.containerName)) {
    throw new Error(`Sandbox runtime ID "${candidate.containerName}" is already registered.`);
  }
  const entry = { ...candidate, runtimeState: "pending" as const };
  insertSandboxRegistryRowInDatabase(db, containerEntryToRow(entry));
  return entry;
}

export function shouldPruneSandboxRegistryEntry(
  entry: Pick<SandboxRegistryEntry, "lastUsedAtMs" | "createdAtMs"> & { sessionKey?: string },
  prune: SandboxRegistryPrune,
): boolean {
  const now = asDateTimestampMs(prune.now) ?? 0;
  const lastUsed = asDateTimestampMs(entry.lastUsedAtMs) ?? 0;
  const created = asDateTimestampMs(entry.createdAtMs) ?? 0;
  return (
    entry.sessionKey?.startsWith("worktree-dependencies:") === true ||
    (prune.idleHours > 0 && now - lastUsed > prune.idleHours * 60 * 60 * 1000) ||
    (prune.maxAgeDays > 0 && now - created > prune.maxAgeDays * 24 * 60 * 60 * 1000)
  );
}

export function beginSandboxRegistryRemovalInDatabase(
  db: EngineConnection,
  {
    entry,
    reserveRuntime,
    prune,
  }: SandboxRegistryOperations["sandboxRegistry.beginRemoval"]["input"],
): SandboxRegistryEntry | null {
  const current = readSandboxRegistryEntryInDatabase(db, entry.containerName);
  if (
    !current ||
    current.backendId !== entry.backendId ||
    current.sessionKey !== entry.sessionKey ||
    current.createdAtMs !== entry.createdAtMs ||
    (prune && !shouldPruneSandboxRegistryEntry(current, prune))
  ) {
    return null;
  }
  if (!current.runtimeState && !reserveRuntime) {
    return current;
  }
  const next: SandboxRegistryEntry = {
    ...current,
    runtimeState:
      current.runtimeState === "pending" || current.runtimeState === "removing-pending"
        ? "removing-pending"
        : "removing",
  };
  insertSandboxRegistryRowInDatabase(db, containerEntryToRow(next, current));
  return next;
}

function insertSandboxRegistryRowInDatabase(
  db: EngineConnection,
  row: SandboxRegistryInsert,
): void {
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SandboxRegistryDatabase>(db)
      .insertInto("sandbox_registry_entries")
      .values(row)
      .onConflict((conflict) =>
        conflict.columns(["registry_kind", "container_name"]).doUpdateSet(rowToUpdate(row)),
      )
      .returningAll(),
  );
  sandboxRegistryPublication.stage(db, rows);
}

function assertSandboxRegistryReservationCurrent(
  current: SandboxRegistryEntry | null,
  expected: Pick<SandboxRegistryEntry, "backendId" | "sessionKey">,
): asserts current is SandboxRegistryEntry {
  if (
    !current ||
    current.runtimeState === "removing" ||
    current.runtimeState === "removing-pending" ||
    current.backendId !== expected.backendId ||
    current.sessionKey !== expected.sessionKey
  ) {
    throw new Error(
      "Sandbox runtime was removed or is being removed; retry after sandbox recreate completes.",
    );
  }
}

export function assertSandboxRegistryGenerationCurrent(
  current: SandboxRegistryEntry | null,
  expected: SandboxRegistryEntry,
): asserts current is SandboxRegistryEntry {
  assertSandboxRegistryReservationCurrent(current, expected);
  if (
    current.createdAtMs !== expected.createdAtMs ||
    current.workspaceDir !== expected.workspaceDir ||
    current.configHash !== expected.configHash ||
    !isDeepStrictEqual(current.backendTarget, expected.backendTarget)
  ) {
    throw new Error("Sandbox runtime generation changed");
  }
}

export function assertSandboxRegistryPersistentExecCurrentInDatabase(
  db: EngineConnection,
  containerName: string,
): SandboxRegistryEntry {
  const current = readSandboxRegistryEntryInDatabase(db, containerName);
  if (
    !current ||
    (current.backendId ?? "docker") !== "docker" ||
    current.runtimeState === "pending"
  ) {
    throw new Error(
      "Persistent execution requires the current ready Docker sandbox registry owner.",
    );
  }
  assertSandboxRegistryReservationCurrent(current, current);
  return current;
}

export function assertSandboxRegistryWorkspaceBinding(
  current: SandboxRegistryEntry | null,
  expected: SandboxPersistentExecWorkspaceBinding,
): asserts current is SandboxRegistryEntry {
  if (
    !current ||
    current.workspaceDir !== expected.workspaceDir ||
    (current.workspaceSource ?? null) !== expected.workspaceSource ||
    current.createdAtMs !== expected.registryCreatedAtMs
  ) {
    throw new Error(
      "The original sandbox workspace binding changed; stopped custody must be retained.",
    );
  }
}

function removeRegistryRowInDatabase(
  db: EngineConnection,
  kind: "container" | "browser",
  containerName: string,
): void {
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SandboxRegistryDatabase>(db)
      .deleteFrom("sandbox_registry_entries")
      .where("registry_kind", "=", kind)
      .where("container_name", "=", containerName)
      .returningAll(),
  );
  sandboxRegistryPublication.stage(db, rows, true);
}

export function writeSandboxRegistryInDatabase(
  db: EngineConnection,
  write: SandboxRegistryWrite,
): void {
  if (write.operation === "removeGeneration") {
    const { kind, entry } = write;
    const row = readSandboxRegistryRowInDatabase(db, kind, entry.containerName);
    const current = row && (kind === "browser" ? rowToBrowserEntry(row) : rowToContainerEntry(row));
    if (!current || !sameSandboxRegistryGeneration(current, entry)) {
      throw new Error("Sandbox runtime generation changed during retirement");
    }
    removeRegistryRowInDatabase(db, kind, entry.containerName);
    return;
  }
  if (write.operation === "updateBrowser") {
    const { entry } = write;
    const row = readSandboxRegistryRowInDatabase(db, "browser", entry.containerName);
    insertSandboxRegistryRowInDatabase(
      db,
      browserEntryToRow(entry, row ? rowToBrowserEntry(row) : null),
    );
    return;
  }
  if (write.operation === "removeBrowser") {
    removeRegistryRowInDatabase(db, "browser", write.containerName);
    return;
  }
  if (write.operation === "remove") {
    if (write.preserveRemovalIntent) {
      const row = readSandboxRegistryRowInDatabase(db, "container", write.containerName);
      const current = row ? rowToContainerEntry(row) : null;
      if (current?.runtimeState === "removing" || current?.runtimeState === "removing-pending") {
        return;
      }
    }
    removeRegistryRowInDatabase(db, "container", write.containerName);
    return;
  }
  const { entry } = write;
  const row = readSandboxRegistryRowInDatabase(db, "container", entry.containerName);
  const existing = row ? rowToContainerEntry(row) : null;
  if (write.operation === "update") {
    if (entry.runtimeState === "pending" && existing?.runtimeState !== undefined) {
      assertSandboxRegistryReservationCurrent(existing, entry);
    }
    insertSandboxRegistryRowInDatabase(db, containerEntryToRow(entry, existing));
    return;
  }
  assertSandboxRegistryGenerationCurrent(existing, entry);
  if (write.retired) {
    removeRegistryRowInDatabase(db, "container", entry.containerName);
  } else {
    insertSandboxRegistryRowInDatabase(
      db,
      containerEntryToRow(
        { ...entry, runtimeState: "ready" },
        {
          ...existing,
          image: existing.runtimeState === "pending" ? entry.image : existing.image,
        },
      ),
    );
  }
}

export function sameSandboxRegistryGeneration(
  current: SandboxRegistryEntry | SandboxBrowserRegistryEntry,
  expected: SandboxRegistryEntry | SandboxBrowserRegistryEntry,
): boolean {
  const { lastUsedAtMs: _currentUse, ...currentGeneration } = current;
  const { lastUsedAtMs: _expectedUse, ...expectedGeneration } = expected;
  return isDeepStrictEqual(currentGeneration, expectedGeneration);
}

function containerEntryToRow(entry: SandboxRegistryEntry, existing?: SandboxRegistryEntry | null) {
  const next: SandboxRegistryEntry = {
    ...entry,
    workspaceLayoutVersion: entry.workspaceLayoutVersion ?? existing?.workspaceLayoutVersion,
    backendId: entry.backendId ?? existing?.backendId,
    backendTarget: entry.backendTarget ?? existing?.backendTarget,
    runtimeLabel: entry.runtimeLabel ?? existing?.runtimeLabel,
    createdAtMs: existing?.createdAtMs ?? entry.createdAtMs,
    image: existing?.image ?? entry.image,
    configLabelKind: entry.configLabelKind ?? existing?.configLabelKind,
    configHash: entry.configHash ?? existing?.configHash,
    runtimeState: entry.runtimeState ?? existing?.runtimeState,
    workspaceDir: existing?.workspaceDir ?? entry.workspaceDir,
    workspaceSource: existing?.workspaceSource ?? entry.workspaceSource,
  };
  return registryEntryToRow({ kind: "container", next });
}

function browserEntryToRow(
  entry: SandboxBrowserRegistryEntry,
  existing?: SandboxBrowserRegistryEntry | null,
) {
  const next: SandboxBrowserRegistryEntry = {
    ...entry,
    workspaceLayoutVersion: entry.workspaceLayoutVersion ?? existing?.workspaceLayoutVersion,
    createdAtMs: existing?.createdAtMs ?? entry.createdAtMs,
    image: existing?.image ?? entry.image,
    configHash: entry.configHash ?? existing?.configHash,
    workspaceDir: entry.workspaceDir ?? existing?.workspaceDir,
  };
  return registryEntryToRow({ kind: "browser", next });
}

function registryEntryToRow({
  kind,
  next,
}:
  | { kind: "container"; next: SandboxRegistryEntry }
  | { kind: "browser"; next: SandboxBrowserRegistryEntry }) {
  return {
    registry_kind: kind,
    container_name: next.containerName,
    session_key: next.sessionKey,
    backend_id: kind === "container" ? (next.backendId ?? null) : null,
    runtime_label: kind === "container" ? (next.runtimeLabel ?? null) : null,
    image: next.image,
    created_at_ms: next.createdAtMs,
    last_used_at_ms: next.lastUsedAtMs,
    config_label_kind: kind === "container" ? (next.configLabelKind ?? null) : null,
    config_hash: next.configHash ?? null,
    cdp_port: kind === "browser" ? next.cdpPort : null,
    no_vnc_port: kind === "browser" ? (next.noVncPort ?? null) : null,
    entry_json: JSON.stringify(next),
    updated_at: Date.now(),
  } satisfies SandboxRegistryInsert;
}

export function insertSandboxRegistryRowIfMissingInDatabase(
  db: EngineConnection,
  row: SandboxRegistryInsert,
): void {
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SandboxRegistryDatabase>(db)
      .insertInto("sandbox_registry_entries")
      .values(row)
      .onConflict((conflict) => conflict.columns(["registry_kind", "container_name"]).doNothing())
      .returningAll(),
  );
  sandboxRegistryPublication.stage(db, rows);
}

function parseRegistryEntryJson(
  row: SandboxRegistryRow,
  workspaceDir?: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(row.entry_json) as unknown;
    return isRecord(parsed) && (workspaceDir === undefined || parsed.workspaceDir === workspaceDir)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function optionalPayloadString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function rowToContainerEntry(
  row: SandboxRegistryRow,
  workspaceDir?: string,
): SandboxRegistryEntry | null {
  if (row.registry_kind !== "container") {
    return null;
  }
  const payload = parseRegistryEntryJson(row, workspaceDir);
  if (!payload) {
    return null;
  }
  return normalizeSandboxRegistryEntry({
    ...payload,
    containerName: row.container_name,
    sessionKey: row.session_key ?? optionalPayloadString(payload.sessionKey),
    createdAtMs: row.created_at_ms ?? Number(payload.createdAtMs ?? 0),
    lastUsedAtMs: row.last_used_at_ms ?? Number(payload.lastUsedAtMs ?? 0),
    image: row.image ?? optionalPayloadString(payload.image),
    ...(row.backend_id != null ? { backendId: row.backend_id } : {}),
    ...(row.runtime_label != null ? { runtimeLabel: row.runtime_label } : {}),
    ...(row.config_label_kind != null ? { configLabelKind: row.config_label_kind } : {}),
    ...(row.config_hash != null ? { configHash: row.config_hash } : {}),
  });
}

export function rowToBrowserEntry(
  row: SandboxRegistryRow,
  workspaceDir?: string,
): SandboxBrowserRegistryEntry | null {
  if (row.registry_kind !== "browser") {
    return null;
  }
  const payload = parseRegistryEntryJson(row, workspaceDir);
  if (!payload) {
    return null;
  }
  return {
    ...payload,
    containerName: row.container_name,
    sessionKey: row.session_key ?? optionalPayloadString(payload.sessionKey),
    createdAtMs: row.created_at_ms ?? Number(payload.createdAtMs ?? 0),
    lastUsedAtMs: row.last_used_at_ms ?? Number(payload.lastUsedAtMs ?? 0),
    image: row.image ?? optionalPayloadString(payload.image),
    cdpPort: row.cdp_port ?? Number(payload.cdpPort ?? 0),
    ...(row.no_vnc_port != null ? { noVncPort: row.no_vnc_port } : {}),
    ...(row.config_hash != null ? { configHash: row.config_hash } : {}),
  };
}

function normalizeSandboxRegistryEntry(entry: SandboxRegistryEntry): SandboxRegistryEntry {
  if (entry.workspaceSource !== undefined && entry.workspaceSource !== "managed-worktree") {
    throw new Error("Invalid sandbox workspace ownership marker; runtime custody retained.");
  }
  return {
    ...entry,
    backendId: entry.backendId?.trim() || "docker",
    runtimeLabel: entry.runtimeLabel?.trim() || entry.containerName,
    configLabelKind: entry.configLabelKind?.trim() || "Image",
  };
}

function readRegistryRows(
  db: EngineConnection,
  kind: "container" | "browser",
  filter?: { backendId: string; scopeKey: string },
): SandboxRegistryRow[] {
  let query = getNodeSqliteKysely<SandboxRegistryDatabase>(db)
    .selectFrom("sandbox_registry_entries")
    .selectAll()
    .where("registry_kind", "=", kind);
  if (filter) {
    query = query
      .where("session_key", "=", filter.scopeKey)
      .where("backend_id", "=", filter.backendId);
  }
  return executeSqliteQuerySync(
    db,
    filter
      ? query
          .orderBy("last_used_at_ms", (order) => order.desc().nullsLast())
          .orderBy("container_name", "asc")
      : query.orderBy("container_name", "asc"),
  ).rows;
}

export function readSandboxRegistryEntryInDatabase(
  db: EngineConnection,
  containerName: string,
): SandboxRegistryEntry | null {
  const row = readSandboxRegistryRowInDatabase(db, "container", containerName);
  return row ? rowToContainerEntry(row) : null;
}

function readSandboxRegistryRowInDatabase(
  db: EngineConnection,
  kind: "container" | "browser",
  containerName: string,
): SandboxRegistryRow | null {
  return (
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<SandboxRegistryDatabase>(db)
        .selectFrom("sandbox_registry_entries")
        .selectAll()
        .where("registry_kind", "=", kind)
        .where("container_name", "=", containerName)
        .limit(1),
    ).rows[0] ?? null
  );
}

export function writeSharedWorkspaceFilesMigrationInDatabase(
  db: EngineConnection,
  { migration }: SandboxRegistryOperations["sandboxRegistry.workspaceFilesMigration"]["input"],
): void {
  const prior = readSharedWorkspaceFilesMigrationInDatabase(db, migration.key);
  if (prior && prior.phase !== "pending") {
    return;
  }
  const recorded = {
    ...(prior?.destinationWasEmpty === undefined
      ? {}
      : { destinationWasEmpty: prior.destinationWasEmpty }),
    ...migration,
    protectedPaths: [
      ...new Set([...(prior?.protectedPaths ?? []), ...(migration.protectedPaths ?? [])]),
    ],
  };
  recordSandboxMigration(db, recorded);
}

function recordSandboxMigration(
  db: EngineConnection,
  migration: SharedWorkspaceFilesMigration | SharedWorkspaceMigration,
): void {
  const now = Date.now();
  const reportJson = JSON.stringify(migration);
  const status = migration.phase;
  const runtime = "runtime" in migration;
  recordLegacyMigrationRun(db, {
    runId: migration.key,
    startedAt: now,
    finishedAt: status === "completed" ? now : null,
    status,
    reportJson,
    upsert: true,
  });
  recordLegacyMigrationSource(db, {
    sourceKey: migration.key,
    migrationKind: runtime ? SHARED_WORKSPACE_MIGRATION_KIND : "sandbox-shared-files-v1",
    sourcePath: migration.rootDir,
    targetTable: "sandbox_registry_entries",
    sourceSha256: null,
    sourceSizeBytes: null,
    sourceRecordCount: runtime ? 1 : null,
    runId: migration.key,
    status,
    importedAt: now,
    reportJson,
    upsert: true,
  });
}

function readSharedWorkspaceFilesMigrationInDatabase(
  db: EngineConnection,
  key: string,
): SharedWorkspaceFilesMigration | undefined {
  const receipt = readLegacyMigrationReceiptFromDatabase(db, key);
  if (!receipt) {
    return undefined;
  }
  return parseSharedWorkspaceFilesMigration(key, receipt.reportJson);
}

function parseSharedWorkspaceFilesMigration(
  key: string,
  reportJson: string,
): SharedWorkspaceFilesMigration {
  const value: unknown = JSON.parse(reportJson);
  if (
    !isRecord(value) ||
    value.key !== key ||
    typeof value.rootDir !== "string" ||
    typeof value.workspaceDir !== "string" ||
    (value.destinationWasEmpty !== undefined && typeof value.destinationWasEmpty !== "boolean") ||
    !Array.isArray(value.skipped) ||
    !value.skipped.every((item: unknown) => typeof item === "string") ||
    (value.phase !== "pending" && value.phase !== "completed") ||
    (value.protectedPaths !== undefined &&
      (!Array.isArray(value.protectedPaths) ||
        !value.protectedPaths.every((item: unknown) => typeof item === "string")))
  ) {
    throw new Error("Invalid shared workspace file migration receipt");
  }
  return {
    key,
    rootDir: value.rootDir,
    workspaceDir: value.workspaceDir,
    ...(typeof value.destinationWasEmpty === "boolean"
      ? { destinationWasEmpty: value.destinationWasEmpty }
      : {}),
    skipped: value.skipped,
    phase: value.phase,
    ...(Array.isArray(value.protectedPaths) ? { protectedPaths: value.protectedPaths } : {}),
  };
}

const SHARED_WORKSPACE_MIGRATION_KIND = "sandbox-shared-workspace-v1";

function isSharedWorkspaceMigration(value: unknown): value is SharedWorkspaceMigration {
  if (
    !isRecord(value) ||
    typeof value.key !== "string" ||
    (value.phase !== "pending" &&
      value.phase !== "recovered" &&
      value.phase !== "retained" &&
      value.phase !== "completed") ||
    typeof value.rootDir !== "string" ||
    (value.kind !== "container" && value.kind !== "browser") ||
    typeof value.containerName !== "string" ||
    typeof value.createdAtMs !== "number" ||
    typeof value.id !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.id) ||
    (value.engineId !== "docker" && value.engineId !== "podman") ||
    !isRecord(value.engineTarget) ||
    typeof value.engineTarget.key !== "string" ||
    !Array.isArray(value.engineTarget.globalArgs) ||
    !value.engineTarget.globalArgs.every((arg: unknown) => typeof arg === "string") ||
    (value.engineStore !== undefined && typeof value.engineStore !== "string") ||
    (value.retainedName !== undefined && typeof value.retainedName !== "string") ||
    (value.retainedAtMs !== undefined && typeof value.retainedAtMs !== "number") ||
    (value.replacementReadyAtMs !== undefined && typeof value.replacementReadyAtMs !== "number") ||
    !isRecord(value.runtime) ||
    value.runtime.kind !== value.kind ||
    !isRecord(value.runtime.entry) ||
    typeof value.runtime.entry.sessionKey !== "string" ||
    typeof value.runtime.entry.lastUsedAtMs !== "number" ||
    typeof value.runtime.entry.image !== "string" ||
    value.runtime.entry.containerName !== value.containerName ||
    value.runtime.entry.createdAtMs !== value.createdAtMs ||
    ((value.phase === "retained" || value.phase === "recovered") &&
      (value.retainedName !== `openclaw-recovery-${value.id.slice(0, 40)}` ||
        typeof value.retainedAtMs !== "number"))
  ) {
    return false;
  }
  return true;
}

function parseSharedWorkspaceMigration(raw: string): SharedWorkspaceMigration {
  const value: unknown = JSON.parse(raw);
  if (!isSharedWorkspaceMigration(value)) {
    throw new Error("Invalid shared workspace migration receipt; recovery retained");
  }
  return value;
}

export function writeSharedWorkspaceMigrationInDatabase(
  db: EngineConnection,
  input: SandboxRegistryOperations["sandboxRegistry.workspaceMigration"]["input"],
): SharedWorkspaceMigration {
  const { runtime } = input;
  let { migration } = input;
  if (!isSharedWorkspaceMigration(migration)) {
    throw new Error("Invalid shared workspace migration receipt; recovery retained");
  }
  const old = readLegacyMigrationReceiptFromDatabase(db, migration.key);
  const prior = old ? parseSharedWorkspaceMigration(old.reportJson) : undefined;
  if (
    prior &&
    (prior.id !== migration.id ||
      prior.containerName !== migration.containerName ||
      prior.createdAtMs !== migration.createdAtMs ||
      prior.rootDir !== migration.rootDir)
  ) {
    throw new Error("Shared workspace migration identity changed");
  }
  if (prior?.phase === "completed" || (input.begin && prior?.phase === "retained")) {
    return prior;
  }
  if (
    prior?.phase === "retained" &&
    ((migration.phase !== "retained" && migration.phase !== "completed") ||
      migration.retainedName !== prior.retainedName ||
      migration.retainedAtMs !== prior.retainedAtMs ||
      migration.engineId !== prior.engineId ||
      migration.engineStore !== prior.engineStore ||
      !isDeepStrictEqual(migration.engineTarget, prior.engineTarget) ||
      !isDeepStrictEqual(runtime, prior.runtime) ||
      !isDeepStrictEqual(migration.runtime, prior.runtime))
  ) {
    throw new Error("Retained sandbox identity changed");
  }
  if (prior?.phase === "retained" && prior.replacementReadyAtMs !== undefined) {
    migration = { ...migration, replacementReadyAtMs: prior.replacementReadyAtMs };
  }
  const row = readSandboxRegistryRowInDatabase(db, runtime.kind, runtime.entry.containerName);
  const current =
    row && (runtime.kind === "browser" ? rowToBrowserEntry(row) : rowToContainerEntry(row));
  if (
    prior?.phase !== "retained" &&
    (!current || !sameSandboxRegistryGeneration(current, runtime.entry))
  ) {
    throw new Error("Sandbox runtime generation changed during workspace migration");
  }
  if (input.begin && prior) {
    return prior;
  }
  recordSandboxMigration(db, migration);
  if (
    (migration.phase === "completed" || migration.phase === "retained") &&
    prior?.phase !== "retained"
  ) {
    removeRegistryRowInDatabase(db, runtime.kind, runtime.entry.containerName);
  }
  return migration;
}

function readSharedWorkspaceMigrationsInDatabase(
  db: EngineConnection,
  rootDir?: string,
  retained = false,
): SharedWorkspaceMigration[] {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "migration_sources">>(db)
      .selectFrom("migration_sources")
      .select("report_json")
      .where("migration_kind", "=", SHARED_WORKSPACE_MIGRATION_KIND)
      .$if(rootDir !== undefined, (query) => query.where("source_path", "=", rootDir!))
      .$if(retained, (query) => query.where("status", "=", "retained"))
      .$if(!retained, (query) => query.where("status", "not in", ["completed", "retained"])),
  ).rows.map((row) => parseSharedWorkspaceMigration(row.report_json));
}

function readSharedWorkspaceFilesMigrationStatusInDatabase(
  { key, checkLegacyRuntimes }: { key: string; checkLegacyRuntimes?: boolean },
  db: EngineConnection,
) {
  const migration = readSharedWorkspaceFilesMigrationInDatabase(db, key);
  const legacyRoots: Array<string | null> = [];
  if (checkLegacyRuntimes) {
    for (const pending of readSharedWorkspaceMigrationsInDatabase(db)) {
      legacyRoots.push(pending.rootDir);
    }
    const { rows } = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<SandboxRegistryDatabase>(db)
        .selectFrom("sandbox_registry_entries")
        .selectAll()
        .where((eb) => eb.or([eb("session_key", "=", "shared"), eb("session_key", "is", null)])),
    );
    for (const row of rows) {
      const entry = rowToContainerEntry(row) ?? rowToBrowserEntry(row);
      if (
        entry?.sessionKey === "shared" &&
        entry.workspaceLayoutVersion !== 1 &&
        (!("backendId" in entry) || entry.backendId === "docker" || entry.backendId === "podman")
      ) {
        legacyRoots.push(entry.workspaceDir ?? null);
      }
    }
  }
  return {
    type: "sandboxRegistry.workspaceFilesMigrated" as const,
    migration,
    candidates: migration ? [] : readSharedWorkspaceFilesMigrationsInDatabase(db),
    legacyRoots,
  };
}

function readSharedWorkspaceFilesMigrationsInDatabase(db: EngineConnection, completed = false) {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "migration_sources">>(db)
      .selectFrom("migration_sources")
      .select(["source_key", "report_json"])
      .where("migration_kind", "=", "sandbox-shared-files-v1")
      .$if(completed, (query) => query.where("status", "=", "completed")),
  ).rows.map((row) => parseSharedWorkspaceFilesMigration(row.source_key, row.report_json));
}

export const sandboxRegistryReadOperations = {
  "sandboxRegistry.workspaceFilesMigrated": readSharedWorkspaceFilesMigrationStatusInDatabase,
  "sandboxRegistry.workspaceFilesRecovery": (
    _input: Record<string, never>,
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.workspaceFilesRecovery" as const,
    migrations: readSharedWorkspaceFilesMigrationsInDatabase(db, true).filter(
      (migration) => migration.skipped.length > 0,
    ),
  }),
  "sandboxRegistry.workspaceMigrations": (
    { rootDir, retained }: { rootDir?: string; retained?: boolean },
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.workspaceMigrations" as const,
    migrations: readSharedWorkspaceMigrationsInDatabase(db, rootDir, retained),
  }),
  "sandboxRegistry.list": ({ workspaceDir }: { workspaceDir?: string }, db: EngineConnection) => ({
    type: "sandboxRegistry.list" as const,
    entries: readRegistryRows(db, "container")
      .map((row) => rowToContainerEntry(row, workspaceDir))
      .filter((entry): entry is SandboxRegistryEntry => entry !== null),
  }),
  "sandboxRegistry.get": ({ containerName }: { containerName: string }, db: EngineConnection) => ({
    type: "sandboxRegistry.get" as const,
    entry: readSandboxRegistryEntryInDatabase(db, containerName),
  }),
  "sandboxRegistry.runtimeIds": (
    filter: { backendId: string; scopeKey: string },
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.runtimeIds" as const,
    runtimeIds: readRegistryRows(db, "container", filter)
      .map((row) => rowToContainerEntry(row))
      .filter((entry): entry is SandboxRegistryEntry => entry !== null)
      .map((entry) => entry.containerName),
  }),
  "sandboxRegistry.browsers": (
    { workspaceDir }: { workspaceDir?: string },
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.browsers" as const,
    entries: readRegistryRows(db, "browser")
      .map((row) => rowToBrowserEntry(row, workspaceDir))
      .filter((entry): entry is SandboxBrowserRegistryEntry => entry !== null),
  }),
};
