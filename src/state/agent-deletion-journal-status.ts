import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  getOrLoadSqliteDatabaseAdmissionForPath,
  getSqliteDatabaseAdmission,
  peekSqliteDatabaseAdmissionForPath,
  prepareSqliteDatabaseAdmissionForPath,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "../infra/sqlite-database-admission.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  AgentDeletionJournalDisposition,
  AgentDeletionJournalStatus,
  RetainedAgentDeletion,
} from "./agent-deletion-journal.types.js";

type PreparedDeletionDiscovery = Exclude<
  AgentDeletionJournalDisposition,
  { status: "unavailable" }
>;

const discoveryKey: SqliteDatabaseAdmissionKey<PreparedDeletionDiscovery | null> = {
  name: "agent.deletion-discovery",
  schemaDependent: true,
  // SAFETY: These typed owner facts only cross the paired database admission transport.
  read: (value) => (isRecord(value) ? (value as PreparedDeletionDiscovery) : undefined),
};

const unfinishedKey: SqliteDatabaseAdmissionKey<ReadonlySet<string> | null> = {
  name: "agent.deletion-pending",
  read: (value) => (value instanceof Set ? value : undefined),
};

export function getAgentDeletionDiscovery(database: EngineConnection) {
  return getSqliteDatabaseAdmission(database, discoveryKey) ?? undefined;
}

export function getPreparedAgentDeletionDiscovery(statePath: string) {
  return peekSqliteDatabaseAdmissionForPath(statePath, discoveryKey) ?? undefined;
}

export function invalidateAgentDeletionDiscovery(database: EngineConnection): void {
  publishSqliteDatabaseAdmission(database, discoveryKey, null);
}

export function seedAgentDeletionDiscovery(
  statePath: string,
  disposition: AgentDeletionJournalDisposition,
): void {
  if (disposition.status !== "unavailable") {
    getOrLoadSqliteDatabaseAdmissionForPath(statePath, discoveryKey, () => disposition);
  }
  if (disposition.status === "present") {
    getOrLoadSqliteDatabaseAdmissionForPath(statePath, unfinishedKey, () => {
      const pending = disposition.entries.filter((entry) => !entry.cleanupCompleted);
      return pending.length ? new Set(pending.map((entry) => entry.agentId)) : undefined;
    });
  }
}

export function updateAgentDeletionDiscovery(
  database: EngineConnection,
  current: AgentDeletionJournalDisposition,
  agentId: string,
  update: (entry: RetainedAgentDeletion | undefined) => RetainedAgentDeletion | undefined,
): void {
  if (current.status === "unavailable") {
    publishSqliteDatabaseAdmission(database, discoveryKey, null);
    return;
  }
  const known = current.status === "present" ? current : undefined;
  const entries = (known?.entries ?? []).filter((entry) => entry.agentId !== agentId);
  const updated = update(known?.entries.find((entry) => entry.agentId === agentId));
  if (updated) {
    entries.push(updated);
    entries.sort((a, b) => a.agentId.localeCompare(b.agentId));
  }
  const held = known?.held ?? [];
  publishSqliteDatabaseAdmission(
    database,
    discoveryKey,
    entries.length || held.length ? { status: "present", entries, held } : { status: "empty" },
  );
}

function statusKey(agentId: string): SqliteDatabaseAdmissionKey<AgentDeletionJournalStatus | null> {
  return {
    name: `agent.deletion-status:${normalizeAgentId(agentId)}`,
    read: (value) =>
      value === "absent" || value === "pending" || value === "complete" ? value : undefined,
  };
}

export function publishAgentDeletionJournalStatus(
  database: EngineConnection,
  agentId: string,
  status: AgentDeletionJournalStatus,
): void {
  publishSqliteDatabaseAdmission(database, statusKey(agentId), status);
}

export function invalidateAgentDeletionJournalStatus(
  database: EngineConnection,
  agentId: string,
): void {
  publishSqliteDatabaseAdmission(database, statusKey(agentId), null);
  publishSqliteDatabaseAdmission(database, unfinishedKey, null);
  invalidateAgentDeletionDiscovery(database);
}

export function getAgentDeletionJournalStatus(
  database: EngineConnection,
  agentId: string,
): AgentDeletionJournalStatus | undefined {
  return getSqliteDatabaseAdmission(database, statusKey(agentId)) ?? undefined;
}

export function getOrLoadAgentDeletionJournalStatus(
  statePath: string,
  agentId: string,
  load: () => AgentDeletionJournalStatus | undefined,
): AgentDeletionJournalStatus | undefined {
  return getOrLoadSqliteDatabaseAdmissionForPath(statePath, statusKey(agentId), load) ?? undefined;
}

export function getPreparedAgentDeletionJournalStatus(
  statePath: string,
  agentId: string,
): AgentDeletionJournalStatus | undefined {
  const status = getOrLoadAgentDeletionJournalStatus(statePath, agentId, () => undefined);
  if (status) {
    return status;
  }
  const pending = peekSqliteDatabaseAdmissionForPath(statePath, unfinishedKey);
  return pending?.has(normalizeAgentId(agentId)) ? "pending" : undefined;
}

export function prepareAgentDeletionJournalStatus(statePath: string, agentId: string) {
  const key = statusKey(agentId);
  const readCommitted = prepareSqliteDatabaseAdmissionForPath(statePath, key);
  return (database?: EngineConnection): AgentDeletionJournalStatus | undefined =>
    (database ? getSqliteDatabaseAdmission(database, key) : readCommitted()) ?? undefined;
}

const pendingLoads = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDeletionJournalStatusLoads"),
  () => new Map<string, Promise<AgentDeletionJournalStatus>>(),
);

export async function loadAgentDeletionJournalStatus(
  statePath: string,
  agentId: string,
  load: () => Promise<AgentDeletionJournalStatus>,
): Promise<AgentDeletionJournalStatus> {
  const key = statusKey(agentId);
  const cached = getOrLoadAgentDeletionJournalStatus(statePath, agentId, () => undefined);
  if (cached) {
    return cached;
  }
  const pendingKey = JSON.stringify([statePath, key.name]);
  let pending = pendingLoads.get(pendingKey);
  if (!pending) {
    pending = (async () => {
      const loaded = await load();
      return getOrLoadAgentDeletionJournalStatus(statePath, agentId, () => loaded) ?? loaded;
    })();
    pendingLoads.set(pendingKey, pending);
  }
  try {
    return await pending;
  } finally {
    if (pendingLoads.get(pendingKey) === pending) {
      pendingLoads.delete(pendingKey);
    }
  }
}
