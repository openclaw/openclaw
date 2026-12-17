import fs from "node:fs";
import path from "node:path";
import { isAgentDatabaseCorruptionRefusal } from "../state/agent-database-admission.js";
import { readRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { preflightOpenClawDatabaseSchemas } from "../state/openclaw-database-preflight.js";
import type {
  IncompatibleOpenClawDatabase,
  OpenClawDatabaseSchemaPreflight,
} from "../state/openclaw-database-preflight.types.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { VERSION } from "../version.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import type { RecordedDataAtRisk } from "./update-run-data-at-risk.js";
import {
  assertUpdateRecoveryAdmission,
  assertUpdateRecoveryDirectoryAdmission,
  InterruptedStateRestoreError,
} from "./update-run-recovery-admission.js";
import { UpdateRecoveryRequiredError } from "./update-run-recovery-schema.js";

const UPDATE_INTERRUPTED_RESTORE_DOCS_URL =
  "https://docs.openclaw.ai/cli/update/repair-and-recovery#interrupted-state-restore";

export type UpdateStateVerification =
  | { status: "consistent"; detail: string }
  | {
      status: "inconsistent" | "unverifiable";
      detail: string;
      nextAction: string;
      newerState?: true;
      finishable?: true;
      leftoversUnchecked?: true;
    };

function retryRepair(formatCommand: (command: string) => string): string {
  return `retry \`${formatCommand("openclaw update repair")}\` once that reason is cleared.`;
}

function listFindings(findings: readonly string[]): string {
  return findings.length > 1
    ? `${findings[0]} (and ${findings.length - 1} more)`
    : (findings[0] ?? "");
}

function findRollbackLeftover(
  databasePaths: readonly string[],
  runId: string,
): { file: string; unchecked?: true } | undefined {
  let unchecked: string | undefined;
  for (const databasePath of databasePaths) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const leftover = `${databasePath}.migrated-${runId}${suffix}`;
      try {
        fs.lstatSync(leftover);
        return { file: leftover };
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
          unchecked ??= leftover;
        }
      }
    }
  }
  return unchecked ? { file: unchecked, unchecked: true } : undefined;
}

function readAgentDatabasePaths(env: NodeJS.ProcessEnv): string[] | undefined {
  try {
    return readRegisteredAgentDatabases(
      { env, includeIncompatibleSchemaVersions: true },
      false,
    ).map((entry) => entry.path);
  } catch {
    return undefined;
  }
}

function leftoverFinding(leftover: { runId: string; file: string }): UpdateStateVerification {
  return {
    status: "inconsistent",
    detail: `the database rollback of update ${leftover.runId} left ${leftover.file}, so the state may be only partly restored`,
    nextAction:
      "keep that file and the update's backup; an agent or a person must compare them before the Gateway starts.",
  };
}

function describeBehind(database: {
  kind: string;
  agentId?: string;
  path: string;
  foundVersion: number;
  supportedVersion: number;
}): string {
  return `the ${database.kind} database${database.agentId ? ` for agent ${database.agentId}` : ""} ${database.path} is at schema ${database.foundVersion}; installed OpenClaw ${VERSION} needs ${database.supportedVersion}, so its migration did not finish`;
}

function describeAhead(database: IncompatibleOpenClawDatabase): string {
  const agent = database.agentId ? ` for agent ${database.agentId}` : "";
  const writer = database.writerAppVersion
    ? ` (written by OpenClaw ${database.writerAppVersion})`
    : "";
  return `the ${database.kind} database${agent} ${database.path} is at schema ${database.foundVersion}${writer}, newer than ${database.supportedVersion} supported by installed OpenClaw ${VERSION}`;
}

function classify(
  schemas: OpenClawDatabaseSchemaPreflight,
  formatCommand: (command: string) => string,
): UpdateStateVerification {
  const pending = schemas.pendingMigrations ?? [];
  const unreadable = [
    ...schemas.indeterminate.map(
      (database) =>
        `${database.kind} database ${database.path} could not be read: ${database.reason}`,
    ),
    ...(schemas.agentRefusals ?? [])
      .filter(isAgentDatabaseCorruptionRefusal)
      .map(
        (refusal) =>
          `agent database ${refusal.paths.join(", ")} could not be read: ${refusal.reason}`,
      ),
  ];
  if (unreadable.length > 0 && (pending.length > 0 || schemas.incompatible.length > 0)) {
    return {
      status: "unverifiable",
      detail: `${listFindings(unreadable)}; and ${listFindings([
        ...schemas.incompatible.map(describeAhead),
        ...pending.map(describeBehind),
      ])}`,
      nextAction: retryRepair(formatCommand),
    };
  }
  if (schemas.incompatible.length > 0 && pending.length > 0) {
    return {
      status: "inconsistent",
      detail: `${listFindings(schemas.incompatible.map(describeAhead))}; and ${listFindings(pending.map(describeBehind))}`,
      nextAction: "restore the pre-update backup, which an agent can choose with you.",
    };
  }
  if (schemas.incompatible.length > 0) {
    return {
      status: "inconsistent",
      newerState: true,
      detail: listFindings(schemas.incompatible.map(describeAhead)),
      nextAction: `run \`${formatCommand("openclaw update")}\` to a version that supports it, or restore the pre-update backup.`,
    };
  }
  if (pending.length > 0) {
    return {
      status: "inconsistent",
      finishable: true,
      detail: listFindings(pending.map(describeBehind)),
      nextAction: `run \`${formatCommand("openclaw doctor --fix")}\` to finish the migration.`,
    };
  }
  if (unreadable.length > 0) {
    return {
      status: "unverifiable",
      detail: listFindings(unreadable),
      nextAction: retryRepair(formatCommand),
    };
  }
  return {
    status: "consistent",
    detail: `state schemas match installed OpenClaw ${VERSION} and no migration or restore is unfinished`,
  };
}

export async function verifyUpdateStateConsistency(params: {
  env: NodeJS.ProcessEnv;
  formatCommand: (command: string) => string;
  marks?: readonly RecordedDataAtRisk[];
  writersExcluded?: true;
  signal?: AbortSignal;
}): Promise<UpdateStateVerification> {
  const databasePath = path.resolve(resolveOpenClawStateSqlitePath(params.env));
  const rollbackRuns = (params.marks ?? []).filter(({ databaseRestored }) => !databaseRestored);
  const probes = (paths: readonly string[]) =>
    rollbackRuns.flatMap(({ runId }) => {
      const probe = findRollbackLeftover(paths, runId);
      return probe ? [{ runId, ...probe }] : [];
    });
  const agentPaths = rollbackRuns.length > 0 ? readAgentDatabasePaths(params.env) : [];
  const found = probes([databasePath, ...(agentPaths ?? [])]);
  const leftover = found.find(({ unchecked }) => !unchecked);
  if (leftover) {
    return leftoverFinding(leftover);
  }
  const verdict = await checkStateEvidence(params, databasePath);
  if (agentPaths && found.length === 0) {
    return verdict;
  }
  const unchecked = agentPaths
    ? `${found[0]?.file} could not be inspected, so that database rollback leftover is unchecked`
    : "the agent database registry could not be read, so database rollback leftovers beside agent databases are unchecked";
  return {
    status: "unverifiable",
    leftoversUnchecked: true,
    detail: verdict.status === "consistent" ? unchecked : `${unchecked}; and ${verdict.detail}`,
    nextAction:
      verdict.status === "consistent"
        ? retryRepair(params.formatCommand)
        : `${retryRepair(params.formatCommand)} Then: ${verdict.nextAction}`,
  };
}

async function checkStateEvidence(
  params: Parameters<typeof verifyUpdateStateConsistency>[0],
  databasePath: string,
): Promise<UpdateStateVerification> {
  try {
    await assertUpdateRecoveryDirectoryAdmission(databasePath);
  } catch (error) {
    params.signal?.throwIfAborted();
    if (!(error instanceof InterruptedStateRestoreError)) {
      return {
        status: "unverifiable",
        detail: `the state directory could not be inspected: ${formatErrorMessage(error)}`,
        nextAction: retryRepair(params.formatCommand),
      };
    }
    return {
      status: "inconsistent",
      detail: `a state restore did not finish: ${formatErrorMessage(error)}`,
      nextAction: `keep that directory and follow ${UPDATE_INTERRUPTED_RESTORE_DOCS_URL}; no command finishes it safely.`,
    };
  }
  let schemas: OpenClawDatabaseSchemaPreflight;
  try {
    schemas = await preflightOpenClawDatabaseSchemas(
      {
        env: params.env,
        verifyCurrentSchemaShape: true,
        preserveSourceArtifacts: false,
        signal: params.signal,
      },
      "runtime",
    );
  } catch (error) {
    params.signal?.throwIfAborted();
    return {
      status: "unverifiable",
      detail: `the state databases could not be inspected: ${formatErrorMessage(error)}`,
      nextAction: retryRepair(params.formatCommand),
    };
  }
  const verdict = classify(schemas, params.formatCommand);
  if (verdict.status !== "consistent") {
    return verdict;
  }
  try {
    await assertUpdateRecoveryAdmission({ env: params.env });
  } catch (error) {
    if (error instanceof UpdateRecoveryRequiredError) {
      return {
        status: "inconsistent",
        detail: `update ${error.record.runId} has unfinished state recovery`,
        nextAction: `run \`${params.formatCommand("openclaw update status")}\` for that recovery's next step.`,
      };
    }
    params.signal?.throwIfAborted();
    return {
      status: "unverifiable",
      detail: `update recovery records could not be read: ${formatErrorMessage(error)}`,
      nextAction: retryRepair(params.formatCommand),
    };
  }
  if (!params.writersExcluded && params.marks?.some(({ mark }) => mark === "active-mutation")) {
    return {
      status: "unverifiable",
      detail:
        "the mark records Doctor processes that may still be writing, which a state check cannot rule out",
      nextAction: `run \`${params.formatCommand("openclaw update repair")}\`: its Doctor waits for those writers to release the state, then this check runs again.`,
      finishable: true,
    };
  }
  return verdict;
}
