import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Insertable, Selectable, Updateable } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import type { SandboxPersistentExecWorkspaceBinding } from "./persistent-exec-store.types.js";
import { sandboxRegistryPublication } from "./registry-publication.js";
import type { SandboxBrowserRegistryEntry, SandboxRegistryEntry } from "./registry.types.js";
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
  "sandboxRegistry.acquireLock": { input: SandboxRegistryLock; output: boolean };
  "sandboxRegistry.releaseLock": SandboxRegistryCleanupOperations["sandboxRegistry.releaseLock"];
  "sandboxRegistry.write": { input: SandboxRegistryWrite & SandboxStatePathGuard; output: void };
  "sandboxRegistry.reserve": {
    input: SandboxRegistryEntry & SandboxStatePathGuard & { requireKnownWorkspace?: boolean };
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
  | { operation: "update"; entry: SandboxRegistryEntry; replaced?: SandboxRegistryEntry | null }
  | { operation: "updateBrowser"; entry: SandboxBrowserRegistryEntry }
  | { operation: "removeBrowser"; containerName: string }
  | {
      operation: "bindShared";
      binding:
        | { instanceId: string; dockerDaemonId: string }
        | { instanceId: string; retainedParent: true; containerName?: string };
      kind: "container" | "browser";
      entry: SandboxRegistryEntry | SandboxBrowserRegistryEntry;
    }
  | {
      operation: "removeGeneration";
      requireUnchangedUse?: boolean;
      kind: "container" | "browser";
      entry: SandboxRegistryEntry | SandboxBrowserRegistryEntry;
    }
  | { operation: "complete"; entry: SandboxRegistryEntry; retired: boolean }
  | { operation: "remove"; containerName: string; preserveRemovalIntent?: boolean };

type SandboxRegistryRow = Selectable<DB["sandbox_registry_entries"]>;
type SandboxRegistryDatabase = Pick<DB, "sandbox_registry_entries">;

function registryKinds(kind: string) {
  return [kind, `retained-${kind}`];
}

function logicalRegistryRow(row: SandboxRegistryRow): SandboxRegistryRow {
  return row.registry_kind.startsWith("retained-")
    ? { ...row, registry_kind: row.registry_kind.slice("retained-".length) }
    : row;
}

function rowToUpdate(row: SandboxRegistryInsert): Updateable<DB["sandbox_registry_entries"]> {
  const { registry_kind: _registryKind, container_name: _containerName, ...update } = row;
  return update;
}

export function reserveSandboxRegistryInDatabase(
  db: EngineConnection,
  {
    requireKnownWorkspace,
    ...candidate
  }: SandboxRegistryEntry & { requireKnownWorkspace?: boolean },
): SandboxRegistryEntry {
  const rows = readRegistryRows(db, ["container"], {
    backendId: candidate.backendId ?? "docker",
    scopeKey: candidate.sessionKey,
  });
  const existing = rows.map((row) => rowToContainerEntry(row)).find((entry) => entry !== null);
  if (existing) {
    assertSandboxRegistryReservationCurrent(existing, candidate);
    if (requireKnownWorkspace && !existing.workspaceDir) {
      return existing;
    }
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
  if (entry.sessionKey === "shared") {
    if (!sameSandboxRegistryGeneration(current, entry)) {
      throw new Error("Shared sandbox runtime generation changed. Removal canceled.");
    }
    if (
      (current.backendId === "ssh" || current.backendId === "openshell") &&
      (current.runtimeState === "pending" || current.runtimeState === "removing-pending")
    ) {
      if (prune) {
        return null;
      }
      throw new Error(
        "Shared remote setup is incomplete. Preserve the remote files before recovery.",
      );
    }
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
  previous?: SandboxRegistryRow,
): void {
  const database = getNodeSqliteKysely<SandboxRegistryDatabase>(db);
  const query = previous
    ? database
        .updateTable("sandbox_registry_entries")
        .set(row)
        .where("registry_kind", "in", registryKinds(previous.registry_kind))
        .where("container_name", "=", previous.container_name)
    : database
        .insertInto("sandbox_registry_entries")
        .values(row)
        .onConflict((conflict) =>
          conflict.columns(["registry_kind", "container_name"]).doUpdateSet(rowToUpdate(row)),
        );
  const { rows } = executeSqliteQuerySync(db, query.returningAll());
  if (previous && previous.container_name !== row.container_name) {
    sandboxRegistryPublication.stage(db, [previous], true);
  }
  sandboxRegistryPublication.stage(db, rows.map(logicalRegistryRow));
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
    current.dockerDaemonId !== expected.dockerDaemonId ||
    current.instanceId !== expected.instanceId ||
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
  includeRetained = false,
): void {
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SandboxRegistryDatabase>(db)
      .deleteFrom("sandbox_registry_entries")
      .where("registry_kind", "in", includeRetained ? registryKinds(kind) : [kind])
      .where("container_name", "=", containerName)
      .returningAll(),
  );
  sandboxRegistryPublication.stage(db, rows.map(logicalRegistryRow), true);
}

export function writeSandboxRegistryInDatabase(
  db: EngineConnection,
  write: SandboxRegistryWrite,
): void {
  if (write.operation === "removeGeneration" || write.operation === "bindShared") {
    const { kind, entry } = write;
    const row = readSandboxRegistryRowInDatabase(db, kind, entry.containerName);
    const current = row && (kind === "browser" ? rowToBrowserEntry(row) : rowToContainerEntry(row));
    if (
      !current ||
      !sameSandboxRegistryGeneration(current, entry) ||
      ((write.operation === "bindShared" || write.requireUnchangedUse) &&
        current.lastUsedAtMs !== entry.lastUsedAtMs)
    ) {
      throw new Error("Sandbox runtime generation changed during retirement");
    }
    if (write.operation === "bindShared") {
      if (
        current.sessionKey !== "shared" ||
        (current.instanceId && current.instanceId !== write.binding.instanceId)
      ) {
        throw new Error("Shared runtime identity changed.");
      }
      const name = "containerName" in write.binding ? write.binding.containerName : undefined;
      if (name) {
        if (
          !current.retainedParent ||
          current.retainedFrom ||
          readSandboxRegistryRowInDatabase(db, kind, name)
        ) {
          throw new Error("Shared sandbox recovery name is already in use.");
        }
      }
      const binding = name
        ? { ...write.binding, retainedFrom: current.containerName }
        : write.binding;
      const bound =
        "cdpPort" in current
          ? browserEntryToRow({ ...current, ...binding })
          : containerEntryToRow({ ...current, ...binding });
      insertSandboxRegistryRowInDatabase(db, bound, expectDefined(row, "shared registration"));
      return;
    }
    removeRegistryRowInDatabase(db, kind, entry.containerName, current.retainedParent);
    return;
  }
  if (write.operation === "updateBrowser") {
    const { entry } = write;
    const row = readSandboxRegistryRowInDatabase(db, "browser", entry.containerName);
    const existing = row ? rowToBrowserEntry(row) : null;
    if (existing?.retainedParent) {
      throw new Error("The original shared browser is retained for recovery.");
    }
    insertSandboxRegistryRowInDatabase(db, browserEntryToRow(entry, existing));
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
    if (existing?.retainedParent) {
      throw new Error("The original shared sandbox is retained for recovery.");
    }
    if (entry.runtimeState === "pending" && existing?.runtimeState !== undefined) {
      assertSandboxRegistryReservationCurrent(existing, entry);
    }
    if (write.replaced === null && existing) {
      throw new Error("Sandbox runtime generation changed");
    }
    if (write.replaced) {
      assertSandboxRegistryGenerationCurrent(existing, write.replaced);
      if (existing.runtimeState !== write.replaced.runtimeState) {
        throw new Error("Sandbox runtime generation changed");
      }
    }
    insertSandboxRegistryRowInDatabase(
      db,
      containerEntryToRow(entry, write.replaced ? null : existing),
    );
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
    backendId: entry.backendId ?? existing?.backendId,
    dockerDaemonId: entry.dockerDaemonId ?? existing?.dockerDaemonId,
    sharedWorkspaceAccess: entry.sharedWorkspaceAccess ?? existing?.sharedWorkspaceAccess,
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
    dockerDaemonId: entry.dockerDaemonId ?? existing?.dockerDaemonId,
    sharedWorkspaceAccess: entry.sharedWorkspaceAccess ?? existing?.sharedWorkspaceAccess,
    backendTarget: entry.backendTarget ?? existing?.backendTarget,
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
    registry_kind: next.retainedParent ? `retained-${kind}` : kind,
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
  if (readSandboxRegistryRowInDatabase(db, row.registry_kind, row.container_name)) {
    return;
  }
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
  kinds: ("container" | "browser")[],
  filter?: { backendId?: string; scopeKey: string },
): SandboxRegistryRow[] {
  let query = getNodeSqliteKysely<SandboxRegistryDatabase>(db)
    .selectFrom("sandbox_registry_entries")
    .selectAll()
    .where("registry_kind", "in", kinds.flatMap(registryKinds));
  if (filter?.backendId !== undefined) {
    query = query
      .where("session_key", "=", filter.scopeKey)
      .where("backend_id", "=", filter.backendId);
  } else if (filter) {
    query = query.where((eb) =>
      eb.or([eb("session_key", "=", filter.scopeKey), eb("session_key", "is", null)]),
    );
  }
  return executeSqliteQuerySync(
    db,
    filter?.backendId !== undefined
      ? query
          .orderBy("last_used_at_ms", (order) => order.desc().nullsLast())
          .orderBy("container_name", "asc")
      : query.orderBy("container_name", "asc"),
  ).rows.map(logicalRegistryRow);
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
  kind: string,
  containerName: string,
): SandboxRegistryRow | null {
  const { rows } = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SandboxRegistryDatabase>(db)
      .selectFrom("sandbox_registry_entries")
      .selectAll()
      .where("registry_kind", "in", registryKinds(kind))
      .where("container_name", "=", containerName),
  );
  if (rows.length > 1) {
    throw new Error("Conflicting sandbox registrations. Preserve both before recovery.");
  }
  return rows[0] ? logicalRegistryRow(rows[0]) : null;
}

export const sandboxRegistryReadOperations = {
  "sandboxRegistry.sharedMounts": (_input: Record<string, never>, db: EngineConnection) => {
    const rows = readRegistryRows(db, ["container", "browser"], { scopeKey: "shared" });
    const containers: SandboxRegistryEntry[] = [];
    const browsers: SandboxBrowserRegistryEntry[] = [];
    for (const row of rows) {
      if (row.registry_kind === "browser") {
        const entry = expectDefined(rowToBrowserEntry(row), "shared sandbox browser");
        if (entry.sessionKey === "shared") {
          browsers.push(entry);
        }
        continue;
      }
      const entry = expectDefined(rowToContainerEntry(row), "shared sandbox container");
      if (
        entry.sessionKey === "shared" &&
        (entry.backendId === "docker" || entry.backendId === "podman")
      ) {
        containers.push(entry);
      }
    }
    return { type: "sandboxRegistry.sharedMounts" as const, containers, browsers };
  },
  "sandboxRegistry.list": (
    { workspaceDir, scopeKey }: { workspaceDir?: string; scopeKey?: string },
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.list" as const,
    entries: readRegistryRows(db, ["container"], scopeKey === undefined ? undefined : { scopeKey })
      .map((row) => rowToContainerEntry(row, workspaceDir))
      .filter(
        (entry): entry is SandboxRegistryEntry =>
          entry !== null && (scopeKey === undefined || entry.sessionKey === scopeKey),
      ),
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
    runtimeIds: readRegistryRows(db, ["container"], filter)
      .map((row) => rowToContainerEntry(row))
      .filter((entry): entry is SandboxRegistryEntry => entry !== null)
      .map((entry) => entry.containerName),
  }),
  "sandboxRegistry.browsers": (
    { workspaceDir }: { workspaceDir?: string },
    db: EngineConnection,
  ) => ({
    type: "sandboxRegistry.browsers" as const,
    entries: readRegistryRows(db, ["browser"])
      .map((row) => rowToBrowserEntry(row, workspaceDir))
      .filter((entry): entry is SandboxBrowserRegistryEntry => entry !== null),
  }),
};
