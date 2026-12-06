import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "../infra/errors.js";
import { readSqliteIntegrityFileIdentityAsync } from "../infra/sqlite-file-generation.js";
import { repairCanonicalSqliteIndexes } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteDatabaseHeader,
  type SqliteIntegrityDiagnostics,
} from "../infra/sqlite-integrity.js";
import type { SqliteTableContractReader } from "../infra/sqlite-schema-contract.js";
import { isSqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  readDatabasePathIdentitySync,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import type { createPermitPool } from "../shared/permit-pool.js";
import type { AgentDatabasePreparedIntegrity } from "./agent-database-preparation-context.js";
import { assertOpenClawAgentCurrentRuntimeSchema } from "./openclaw-agent-db-schema-helpers.js";
import type { AgentDatabaseExecutionFileIdentity } from "./openclaw-agent-execution-identity.types.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { ensureColumn, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export type AgentDatabaseStartupVerifier = (input: {
  agentId: string;
  paths: readonly string[];
  identity: DatabasePathIdentity;
  integrityWitness: Awaited<ReturnType<typeof readSqliteIntegrityFileIdentityAsync>>;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  assertCurrent: () => void;
  /** Runtime stores have already passed native admission, independently of the startup roster. */
  configurationBound?: boolean;
}) => Promise<void>;

type IntegrityWork = {
  identity: DatabasePathIdentity;
  statePath: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  status: "pending" | "running" | "settled" | "inconclusive";
  completion?: Promise<void>;
};

// Retain attempts while their proof is current; inconclusive checks do not loop on worker churn.
const pending = new Map<string, IntegrityWork>();

function releaseAgentDatabaseStartupVerification(signal: AbortSignal): void {
  for (const [key, owner] of pending) {
    if (owner.signal === signal) {
      pending.delete(key);
    }
  }
}

/** Startup may defer verification only while its exact background owner remains live. */
export function captureAgentDatabaseStartupVerification(
  canonicalPath: string,
  env: NodeJS.ProcessEnv,
  nativeIdentity: AgentDatabaseExecutionFileIdentity | undefined,
) {
  if (nativeIdentity?.birthtime === undefined) {
    return undefined;
  }
  const statePath = resolveOpenClawStateSqlitePath(env);
  for (const owner of pending.values()) {
    if (
      owner.identity.canonicalPath === canonicalPath &&
      owner.statePath === statePath &&
      !owner.signal.aborted &&
      (owner.status === "pending" || owner.status === "running")
    ) {
      if (
        owner.identity.key !== `file:${nativeIdentity.physicalIdentity}` ||
        owner.identity.birthtime !== nativeIdentity.birthtime
      ) {
        throw new Error("SQLite database file identity changed before existing-only open");
      }
      owner.assertCurrent();
      return owner.assertCurrent;
    }
  }
  return undefined;
}

/** Lifecycle revocation is not corruption; migrations and explicit verification keep their gate. */
export function admitAgentDatabaseRuntimeStructure(
  database: DatabaseSync,
  pathname: string,
  agentId: string,
  diagnostics?: SqliteIntegrityDiagnostics,
): string[] | undefined {
  assertSqliteDatabaseHeader(database, pathname);
  try {
    const validateSchema = (readTable?: SqliteTableContractReader) =>
      assertOpenClawAgentCurrentRuntimeSchema(
        database,
        {
          agentId,
          pathname,
          requireCanonicalIndexes: true,
        },
        readTable,
      );
    const startedAt = performance.now();
    const repairIndexes = () =>
      repairCanonicalSqliteIndexes(database, pathname, OPENCLAW_AGENT_SCHEMA_SQL, {
        nonUniqueOnly: true,
        verifyPhysicalIntegrity: false,
        validateAfterRepair: validateSchema,
        validateUnchanged: validateSchema,
      });
    // A compatible older row map lacks the column used by the current partial index.
    // Install both atomically with structural validation, not a whole-database integrity scan.
    const repaired = tableHasColumn(database, "session_transcript_fts_rows", "cjk_known_empty")
      ? repairIndexes()
      : runSqliteImmediateTransactionSync(database, () => {
          ensureColumn(database, "session_transcript_fts_rows", "cjk_known_empty INTEGER");
          return repairIndexes();
        });
    if (diagnostics) {
      diagnostics.canonicalIndexMs = Math.floor(performance.now() - startedAt);
      diagnostics.repairedIndexCount = repaired.length;
      diagnostics.integrityGateMode = "deferred";
      diagnostics.integrityGateOutcome = "pending";
    }
    return repaired;
  } catch (error) {
    if (isSqliteSchemaMismatchError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Startup and runtime admission share the same bounded background verification owner. */
export function prepareAgentDatabaseStartupVerification(
  input: Omit<
    Parameters<AgentDatabaseStartupVerifier>[0],
    "assertCurrent" | "identity" | "integrityWitness"
  >,
  activation: { isCurrent: () => boolean; verifyIntegrity?: AgentDatabaseStartupVerifier },
  permits: ReturnType<typeof createPermitPool>,
  prepared?: AgentDatabasePreparedIntegrity,
) {
  const verify = activation.verifyIntegrity;
  if (!verify) {
    return undefined;
  }
  const created: { key: string; owner: IntegrityWork }[] = [];
  const owners: IntegrityWork[] = [];
  const revoke = () => {
    for (const { key, owner } of created) {
      if (pending.get(key) === owner) {
        pending.delete(key);
      }
    }
  };
  try {
    for (const pathname of input.paths) {
      const identity = prepared
        ? {
            key: `file:${prepared.identity}`,
            birthtime: prepared.birthtime,
            canonicalPath: pathname,
          }
        : readDatabasePathIdentitySync(pathname);
      if (!identity.key.startsWith("file:")) {
        throw new Error("Deferred agent integrity requires an existing database");
      }
      const statePath = resolveOpenClawStateSqlitePath(input.env);
      const key = JSON.stringify([statePath, identity.key, identity.birthtime]);
      const previous = pending.get(key);
      if (previous && !previous.signal.aborted) {
        if (previous.signal !== input.signal) {
          throw new Error(`Another Gateway owns agent database verification: ${pathname}`);
        }
        if (
          !prepared ||
          prepared.integrityVerifiedAt !== undefined ||
          previous.status !== "settled"
        ) {
          owners.push(previous);
          continue;
        }
      }
      const owner: IntegrityWork = {
        identity,
        statePath,
        signal: input.signal,
        status: prepared?.integrityVerifiedAt !== undefined ? "settled" : "pending",
        assertCurrent() {
          input.signal.throwIfAborted();
          if (pending.get(key) !== owner || !activation.isCurrent()) {
            throw new Error(`Gateway no longer owns integrity verification for ${input.agentId}`);
          }
        },
      };
      pending.set(key, owner);
      created.push({ key, owner });
      owners.push(owner);
    }
  } catch (error) {
    revoke();
    throw error;
  }
  return {
    revoke,
    verify: async () => {
      await Promise.all(
        owners.map(async (owner) => {
          if (owner.status !== "pending") {
            return owner.completion;
          }
          owner.status = "running";
          return (owner.completion = (async () => {
            let release: (() => void) | null | undefined;
            try {
              release = await permits.acquire({ signal: owner.signal });
              owner.assertCurrent();
              const integrityWitness = await readSqliteIntegrityFileIdentityAsync(
                owner.identity.canonicalPath,
                undefined,
                owner.identity,
              );
              owner.assertCurrent();
              await verify({
                ...input,
                configurationBound: prepared === undefined,
                paths: [owner.identity.canonicalPath],
                identity: owner.identity,
                integrityWitness,
                assertCurrent: owner.assertCurrent,
              });
              // The verifier publishes either verified proof or quarantine; completion itself is neither.
              owner.status = "settled";
            } catch (error) {
              owner.status = "inconclusive";
              if (!owner.signal.aborted) {
                createSubsystemLogger("state/agent-admission").warn(
                  `agent database background integrity verification incomplete: ${formatErrorMessage(error)}`,
                  { agentId: input.agentId, reason: formatErrorMessage(error) },
                );
              }
            } finally {
              release?.();
            }
          })());
        }),
      );
    },
  };
}

/** Runtime preparation contributes work to the adopted startup owner's lifetime and permits. */
async function verifyAgentDatabaseRuntimeIntegrity(
  prepared: AgentDatabasePreparedIntegrity,
  signal: AbortSignal,
  activating: Promise<
    { isCurrent: () => boolean; verifyIntegrity?: AgentDatabaseStartupVerifier } | undefined
  >,
  permits: ReturnType<typeof createPermitPool>,
): Promise<void> {
  const activation = await activating;
  if (!activation || signal.aborted) {
    return;
  }
  try {
    const integrity = prepareAgentDatabaseStartupVerification(
      {
        agentId: prepared.agentId,
        paths: [prepared.path],
        env: prepared.env,
        signal,
      },
      activation,
      permits,
      prepared,
    );
    await integrity?.verify();
  } catch (error) {
    createSubsystemLogger("state/agent-admission").warn(
      `agent database background integrity verification could not be scheduled: ${formatErrorMessage(error)}`,
      { agentId: prepared.agentId, reason: formatErrorMessage(error) },
    );
  }
}

export function createAgentDatabaseRuntimeIntegrityObserver(
  signal: AbortSignal,
  activation: Parameters<typeof verifyAgentDatabaseRuntimeIntegrity>[2],
  permits: ReturnType<typeof createPermitPool>,
  track: (work: Promise<void>) => void,
) {
  signal.addEventListener("abort", () => releaseAgentDatabaseStartupVerification(signal), {
    once: true,
  });
  return (prepared: AgentDatabasePreparedIntegrity) =>
    track(
      runInDetachedAsyncContext(() =>
        verifyAgentDatabaseRuntimeIntegrity(prepared, signal, activation, permits),
      ),
    );
}
