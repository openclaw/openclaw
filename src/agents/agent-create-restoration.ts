import type { LegacyMainSessionMigrationOutcome } from "../config/sessions/legacy-main-session-migration.contract.js";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { resolveConfiguredAgentDatabaseTargets } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { runWithAgentCreationClaim } from "../state/agent-creation-claim.js";
import type { AgentDeletionJournalEntry } from "../state/agent-deletion-journal.types.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { createAgentSchemaInspectionWorker } from "../state/openclaw-agent-schema-inspection-worker.js";
import { resolveUserPath } from "../utils.js";
import { DuplicateAgentError } from "./agent-create-error.js";
import { migrateRetainedAgentStores } from "./agent-create-retained-stores.js";
import { normalizeAgentDirRegistryPath } from "./agent-dir-registry.js";
import { claimCompletedAgentDeletion } from "./agent-lifecycle-registry.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "./agent-scope.js";

export async function admitConfiguredAgentRestoration(params: {
  config: OpenClawConfig;
  agentId: string;
  deletion: AgentDeletionJournalEntry;
  explicitAgentDir?: string;
  explicitWorkspace?: string;
  matchesDatabasePath: (left: string, right: string) => boolean;
  assertCurrent: () => void;
}): Promise<void> {
  const { config, agentId, deletion, explicitAgentDir, explicitWorkspace, assertCurrent } = params;
  const agentDir = resolveAgentDir(config, agentId);
  const workspace = resolveAgentWorkspaceDir(config, agentId);
  const samePath = (left: string, right: string) =>
    normalizeAgentDirRegistryPath(left) === normalizeAgentDirRegistryPath(right);
  if (
    (explicitAgentDir && !samePath(explicitAgentDir, agentDir)) ||
    (explicitWorkspace && !samePath(explicitWorkspace, workspace)) ||
    !samePath(deletion.agentDir, agentDir) ||
    !samePath(deletion.workspaceDir, workspace)
  ) {
    throw new DuplicateAgentError(
      `Agent ${agentId} restoration requires its original configured workspace and agentDir.`,
    );
  }
  const targets = resolveConfiguredAgentDatabaseTargets(config, {
    env: process.env,
    agentId,
    registeredDatabases: deletion.databasePaths.map((path) => ({ agentId, path })),
  });
  const isDatabaseSidecar = (candidate: string) =>
    targets.some((target) =>
      resolveSqliteDatabaseFilePaths(target.path)
        .slice(1)
        .some((sidecar) => samePath(sidecar, candidate)),
    );
  const recordedDatabases = deletion.databasePaths.filter((path) => !isDatabaseSidecar(path));
  if (
    targets.length === 0 ||
    targets.some(
      (target) => !recordedDatabases.some((path) => params.matchesDatabasePath(target.path, path)),
    ) ||
    recordedDatabases.some(
      (path) => !targets.some((target) => params.matchesDatabasePath(target.path, path)),
    )
  ) {
    throw new DuplicateAgentError(
      `Agent ${agentId} restoration requires its original configured databases.`,
    );
  }
  await admitRetainedAgentStores({ targets, agentId, assertCurrent });
}

async function admitRetainedAgentStores(params: {
  targets: readonly { agentId: string; path: string }[];
  agentId: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { targets, agentId, assertCurrent } = params;
  const assertValidInspection = (
    inspection: Awaited<
      ReturnType<ReturnType<typeof createAgentSchemaInspectionWorker>["inspect"]>
    >,
    requireCurrentVersion: boolean,
  ) => {
    if (inspection?.failure) {
      throw inspection.failure;
    }
    if (inspection?.reason) {
      throw new Error(inspection.reason);
    }
    if (
      !inspection ||
      inspection.version <= 0 ||
      inspection.version > OPENCLAW_AGENT_SCHEMA_VERSION ||
      (requireCurrentVersion && inspection.version !== OPENCLAW_AGENT_SCHEMA_VERSION) ||
      inspection.agentSchemaMeta?.agentId !== agentId ||
      inspection.agentSchemaMeta.role !== "agent" ||
      inspection.agentSchemaMeta.schemaVersion !== inspection.version
    ) {
      throw new DuplicateAgentError(
        `Agent ${agentId} preserved database is uninitialized; restore it before rerunning agents add.`,
      );
    }
    return inspection;
  };
  const inspectTargetsShape = async (
    inspector: ReturnType<typeof createAgentSchemaInspectionWorker>,
  ) => {
    for (const target of targets) {
      assertCurrent();
      const inspection = await inspector.inspect({
        pathname: target.path,
        agentId,
        env: process.env,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        verifyCurrentSchemaShape: true,
        inspectOwnership: true,
        allowClosedWal: true,
      });
      assertCurrent();
      assertValidInspection(inspection, true);
    }
  };
  const pendingMigrations: string[] = [];
  {
    await using inspector = createAgentSchemaInspectionWorker();
    for (const target of targets) {
      assertCurrent();
      const inspection = await inspector.inspect({
        pathname: target.path,
        agentId,
        env: process.env,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        inspectOwnership: true,
        allowClosedWal: true,
      });
      assertCurrent();
      const valid = assertValidInspection(inspection, false);
      if (valid.version < OPENCLAW_AGENT_SCHEMA_VERSION) {
        pendingMigrations.push(target.path);
      }
    }
    if (pendingMigrations.length === 0) {
      await inspectTargetsShape(inspector);
    }
  }
  if (pendingMigrations.length > 0) {
    await migrateRetainedAgentStores({
      agentId,
      paths: pendingMigrations,
      allowRestore: true,
      assertCurrent,
    });
    await using inspector = createAgentSchemaInspectionWorker();
    await inspectTargetsShape(inspector);
  }
  await runWithAgentCreationClaim({ agentId }, async () => {
    for (const target of targets) {
      assertCurrent();
      const execution = captureOpenClawAgentDatabaseExecution(target);
      try {
        const admitted = await execution.runExisting(
          createSessionWorkerExecutionSource(
            assertCurrent,
            `Agent ${agentId} restoration admission expired`,
          ),
          async () => true,
        );
        if (admitted !== true) {
          throw new DuplicateAgentError(
            `Agent ${agentId} preserved database is missing; restore it before rerunning agents add.`,
          );
        }
      } finally {
        await execution.release();
      }
    }
  });
  assertCurrent();
}

export function bindAgentCreationStoreMigration(params: {
  agentId: string;
  recoveryPaths: readonly string[];
  deletion: AgentDeletionJournalEntry | undefined;
  automaticBootstrap: boolean;
  assertCurrent: () => void;
}) {
  const { recoveryPaths, agentId, deletion, automaticBootstrap, assertCurrent } = params;
  return async (config: OpenClawConfig): Promise<void> => {
    if (recoveryPaths.length === 0 && deletion?.deleteFiles !== false) {
      return;
    }
    const paths =
      recoveryPaths.length > 0
        ? recoveryPaths
        : resolveConfiguredAgentDatabaseTargets(config, { env: process.env, agentId }).map(
            (target) => target.path,
          );
    await migrateRetainedAgentStores({
      agentId,
      paths,
      allowRestore: !automaticBootstrap,
      assertCurrent,
    });
  };
}

export async function settleAgentCreationTombstone(
  deletion: AgentDeletionJournalEntry | undefined,
  assertCurrent?: () => void,
): Promise<void> {
  if (!deletion) {
    return;
  }
  assertCurrent?.();
  if (!(await claimCompletedAgentDeletion(deletion.agentId, deletion.operationId))) {
    throw new Error(`agent "${deletion.agentId}" deletion tombstone changed during creation`);
  }
}

export function createAgentPostCommitSettlement(params: {
  agentId: string;
  deletion: AgentDeletionJournalEntry | undefined;
  afterConfigCommit?: (agentId: string) => void | Promise<void>;
  isTombstoneClaimed: () => boolean;
  isRestoredConfiguredDeletion: () => boolean;
  assertCurrent: () => void;
}) {
  let handled = false;
  let committedStatus: "created" | "existing" | undefined;
  const run = async (status: "created" | "existing") => {
    if (handled) {
      return;
    }
    handled = true;
    const restored = params.isRestoredConfiguredDeletion();
    if (params.afterConfigCommit) {
      await params.afterConfigCommit(params.agentId);
    } else if (params.deletion && (status === "created" || restored)) {
      const { reviveAgentDatabases } = await import("../state/openclaw-agent-db-readers.js");
      await reviveAgentDatabases([params.agentId]);
    }
    await settleAgentCreationTombstone(
      !params.isTombstoneClaimed() && (status === "created" || restored)
        ? params.deletion
        : undefined,
      restored ? params.assertCurrent : undefined,
    );
  };
  return {
    recordStatus: (status: "created" | "existing") => {
      committedStatus = status;
    },
    afterCommit: async () => {
      if (committedStatus) {
        await run(committedStatus);
      }
    },
    run,
  };
}

export function resolveOptionalAgentCreationPath(input: string | undefined): string | undefined {
  const trimmed = input?.trim();
  return trimmed ? resolveUserPath(trimmed) : undefined;
}

export function describeLegacySessionOutcome(outcome: LegacyMainSessionMigrationOutcome): string {
  const claims = (outcome.sourceKeys ?? []).map(
    (key, index) => `${outcome.paths?.[index] ?? outcome.paths?.[0] ?? "session store"}#${key}`,
  );
  switch (outcome.kind) {
    case "divergent-aliases":
    case "divergent-canonical":
      return `${outcome.kind} for ${outcome.canonicalKey ?? "the current session"}; preserved claims ${claims.join(", ") || "could not be reconciled"} must be quarantined`;
    case "legacy-json-store":
      return `legacy JSON session store ${outcome.paths?.join(", ") ?? "requires import"}`;
    case "store-unreadable":
      return `unreadable session store ${outcome.paths?.join(", ") ?? "unknown"}${outcome.detail ? ` (${outcome.detail})` : ""}`;
    case "migrated-in-place":
    case "migrated-cross-store":
    case "canonical-exists-identical":
      return `legacy claim ${claims.join(", ") || outcome.canonicalKey || "requires migration"}`;
    case "not-armed":
      return outcome.detail === "owner-unresolved"
        ? "legacy main sessions have no unambiguous configured owner; set agents.defaults.sessionStore.agentId to the intended live owner"
        : `legacy main session migration is not armed (${outcome.detail ?? "unknown reason"})`;
    case "no-legacy-rows":
      return "the current session-store layout has no matching completed migration ledger";
  }
  return outcome.kind satisfies never;
}

export async function rollbackStagedAgentConfig(
  error: unknown,
  rollback: () => Promise<void>,
): Promise<void> {
  try {
    await rollback();
  } catch (rollbackError) {
    throw new Error(`${String(error)}\nstaged config rollback failed: ${String(rollbackError)}`, {
      cause: rollbackError,
    });
  }
}
