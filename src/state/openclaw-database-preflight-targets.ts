import { statSync } from "node:fs";
import { resolveStateDir } from "../config/paths.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import {
  isConfiguredAgentDatabaseTarget,
  resolveConfiguredAgentDatabaseCandidatePaths,
  resolveConfiguredSessionStoreTargets,
} from "../config/sessions/targets.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hasNodeErrorCode } from "../infra/path-guards.js";
import {
  discoverAgentDatabaseMigrationTargets,
  type PreparedAgentDatabaseMigrationDiscovery,
} from "../infra/state-migrations.media-persistence-targets.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { createAgentDatabaseDeletionClassifier } from "./agent-deletion-discovery.js";
import type {
  AgentDeletionJournalDisposition,
  AgentDeletionJournalPurpose,
} from "./agent-deletion-journal.types.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  isPersistentOpenClawAgentDatabasePath,
} from "./openclaw-agent-db.paths.js";
import type { AgentSchemaInspection } from "./openclaw-agent-schema-inspection.js";
import type { OpenClawDatabasePreflightOptions } from "./openclaw-database-preflight.types.js";

type AgentTarget = { agentId: string; path: string };

export function selectAgentDatabaseInspectionTargets(
  options: OpenClawDatabasePreflightOptions & { purpose: AgentDeletionJournalPurpose },
  candidates: ReturnType<typeof collectAgentDatabasePreflightTargets>["candidates"],
  configuredTargets: readonly AgentTarget[],
) {
  const admissionTargets =
    options.agentAdmissionConfig &&
    (options.purpose === "runtime" ||
      options.requireStartupMigrationReadiness ||
      options.reuseStartupSchemaPreparation)
      ? [
          ...configuredTargets,
          ...(
            options.configuredAgentDatabaseCandidatePaths ??
            resolveConfiguredAgentDatabaseCandidatePaths(options.agentAdmissionConfig, {
              env: options.env,
            })
          ).map((pathname) => ({ path: pathname })),
        ]
      : undefined;
  const skipped = new Set<string>();
  const inspectionTargets = candidates
    .filter((row) => {
      if (
        !admissionTargets ||
        isConfiguredAgentDatabaseTarget(admissionTargets, row.agentId, row.path)
      ) {
        return true;
      }
      if (options.requireStartupMigrationReadiness && !skipped.has(row.path)) {
        createSubsystemLogger("state/agent-admission").warn(
          `Skipped ${row.path}${row.agentId ? ` (agent ${row.agentId})` : ""}: database is not a configured target; run openclaw doctor to inspect retained data.`,
        );
        skipped.add(row.path);
      }
      return false;
    })
    .map((row) => Object.assign({}, row, { presence: inspectDatabaseCandidatePresence(row.path) }))
    .filter((row) => row.presence.status !== "absent");
  return { admissionTargets, inspectionTargets };
}

export function inspectDatabaseCandidatePresence(
  databasePath: string,
): { status: "present" | "absent" } | { status: "indeterminate"; reason: string } {
  try {
    statSync(databasePath);
    return { status: "present" };
  } catch (error) {
    return hasNodeErrorCode(error, "ENOENT")
      ? { status: "absent" }
      : { status: "indeterminate", reason: formatErrorMessage(error) };
  }
}

/** An inspected custom path supplies recovery ownership, never migration admission. */
export function recordAgentDatabaseRecoveryInspection(
  prepared: PreparedAgentDatabaseMigrationDiscovery | undefined,
  pathname: string,
  realPath: string,
  inspection: AgentSchemaInspection,
): void {
  const metadata = inspection.agentSchemaMeta;
  if (
    inspection.failure ||
    inspection.reason ||
    metadata?.role !== "agent" ||
    !metadata.agentId ||
    !isValidAgentId(metadata.agentId)
  ) {
    prepared?.discovery.failures.push({
      path: pathname,
      reason: "Could not verify the owner of a held custom session store.",
    });
  } else {
    prepared?.discovery.unverifiedTargets.push({
      agentId: normalizeAgentId(metadata.agentId),
      path: pathname,
      realPath,
      source: "configured",
    });
  }
}

/** Select read-only inspection targets from the captured shared-state ownership facts. */
export function collectAgentDatabasePreflightTargets(options: {
  env: NodeJS.ProcessEnv;
  registeredDatabases: readonly AgentTarget[];
  deletionJournal: AgentDeletionJournalDisposition;
  purpose: AgentDeletionJournalPurpose;
  configuredAgentDatabaseTargets?:
    | readonly AgentTarget[]
    | ((registered: readonly AgentTarget[]) => readonly AgentTarget[]);
  configuredAgentDatabaseCandidatePaths?: readonly string[];
  nativeAgentDatabaseOwners?: ReadonlyMap<string, string | undefined>;
  inspectHeldAgentDatabaseTargets?: readonly AgentTarget[];
  requireStartupMigrationReadiness?: boolean;
  agentAdmissionConfig?: OpenClawDatabasePreflightOptions["agentAdmissionConfig"];
  onAgentDatabaseDiscovery?: (prepared: PreparedAgentDatabaseMigrationDiscovery) => void;
}) {
  const { registeredDatabases, deletionJournal, purpose } = options;
  const retainedDeletions = deletionJournal.status === "present" ? deletionJournal.entries : [];
  let agentTargets = registeredDatabases;
  let configuredTargets: readonly AgentTarget[] = [];
  const retainedAgentIds = new Set(
    retainedDeletions
      .filter((deletion) => deletion.cleanupCompleted || deletion.manualTemplateRemoval)
      .map((deletion) => deletion.agentId),
  );
  const retainedPaths = new Set<string>();
  const failures: Array<{ path: string; reason: string }> = [];
  let preparedDiscovery: PreparedAgentDatabaseMigrationDiscovery | undefined;
  if (options.configuredAgentDatabaseTargets !== undefined) {
    // Doctor must resolve configured paths from these read-only facts: the
    // runtime registry reader rejects the very legacy schema Doctor repairs.
    configuredTargets =
      typeof options.configuredAgentDatabaseTargets === "function"
        ? options.configuredAgentDatabaseTargets(registeredDatabases)
        : options.configuredAgentDatabaseTargets;
  }
  if (purpose === "maintenance" && options.configuredAgentDatabaseTargets !== undefined) {
    const discovery = discoverAgentDatabaseMigrationTargets({
      env: options.env,
      configuredAgentDatabaseTargets: configuredTargets,
      registeredAgentDatabases: registeredDatabases,
      deletionJournal,
    });
    preparedDiscovery = {
      stateDir: resolveStateDir(options.env),
      configuredAgentDatabaseTargets: configuredTargets,
      registeredAgentDatabases: registeredDatabases,
      discovery,
    };
    agentTargets = discovery.schemaTargets;
    for (const retained of [...discovery.retainedTargets, ...discovery.unverifiedTargets]) {
      retainedPaths.add(retained.realPath);
    }
    failures.push(...discovery.failures);
  }
  // An occupied custom-store candidate can have a newer, unreadable owner.
  // Check its version without promoting it into an owned migration target.
  const candidates: Array<{
    agentId?: string;
    path: string;
    holdForDeletionRecovery?: true;
    held?: true;
  }> = [
    // Migration deduplication must not discard configured ownership claims.
    ...configuredTargets,
    ...agentTargets,
    ...(purpose === "runtime"
      ? ((deletionJournal.status === "present"
          ? deletionJournal.held
          : deletionJournal.status === "unavailable"
            ? deletionJournal.known?.held
            : undefined) ?? [])
      : []),
    // Migration discovery intentionally declines ownership of foreign registry
    // paths. Preflight remains read-only, so preserve their downgrade guard.
    ...(options.configuredAgentDatabaseTargets !== undefined
      ? registeredDatabases.filter((database) =>
          isPersistentOpenClawAgentDatabasePath(database.path, options.env),
        )
      : []),
    ...(options.configuredAgentDatabaseCandidatePaths ?? []).map((candidatePath) => ({
      agentId:
        options.requireStartupMigrationReadiness || options.agentAdmissionConfig
          ? ((purpose === "runtime"
              ? options.nativeAgentDatabaseOwners?.get(candidatePath)
              : undefined) ??
            resolveUnsuffixedSqliteTargetFromSessionStorePath(candidatePath).agentId)
          : undefined,
      path: candidatePath,
    })),
  ];
  const samePath = createOpenClawAgentDatabasePathMatcher();
  const retained = [...retainedPaths];
  const classifyDeletion = createAgentDatabaseDeletionClassifier({
    env: options.env,
    retainedDeletions: deletionJournal,
    configuredAgentDatabaseTargets: configuredTargets,
    registeredAgentDatabases: registeredDatabases,
  });
  if (purpose === "runtime" && options.agentAdmissionConfig) {
    for (const target of resolveConfiguredSessionStoreTargets(
      options.agentAdmissionConfig,
      options.env,
    )) {
      const pathname = resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).path;
      if (classifyDeletion(pathname, target.agentId) === "held") {
        candidates.push({ agentId: target.agentId, path: pathname, held: true });
      }
    }
  }
  return {
    configuredTargets,
    candidates:
      purpose === "runtime"
        ? candidates.flatMap((row) => {
            const disposition = classifyDeletion(row.path, row.agentId);
            return disposition === "held"
              ? [{ ...row, held: true as const }]
              : typeof disposition === "object"
                ? []
                : [row];
          })
        : deletionJournal.status === "unavailable"
          ? preparedDiscovery && options.onAgentDatabaseDiscovery
            ? (options.configuredAgentDatabaseCandidatePaths ?? [])
                .filter((pathname) => !retained.some((candidate) => samePath(candidate, pathname)))
                .map((pathname): (typeof candidates)[number] => ({
                  agentId: undefined,
                  path: pathname,
                  holdForDeletionRecovery: true as const,
                }))
            : []
          : candidates.filter((row) => {
              if (
                deletionJournal.status === "present" &&
                deletionJournal.held.some((target) => samePath(target.path, row.path))
              ) {
                // Quarantine's retained tombstone must not hide a required hold
                // from Doctor's final read-only verification.
                return (
                  options.inspectHeldAgentDatabaseTargets?.some(
                    (target) => target.agentId === row.agentId && samePath(target.path, row.path),
                  ) === true
                );
              }
              return row.agentId === undefined || !retainedAgentIds.has(row.agentId);
            }),
    isRetainedPath: (pathname: string) => {
      if (purpose === "runtime") {
        const disposition = classifyDeletion(pathname);
        return disposition === "held" || typeof disposition === "object";
      }
      return retained.some((candidate) => samePath(candidate, pathname));
    },
    failures,
    preparedDiscovery,
  };
}
