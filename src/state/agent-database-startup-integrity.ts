import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { formatErrorMessage } from "../infra/errors.js";
import { readSqliteDatabaseIntegrityVerification } from "../infra/sqlite-database-admission.js";
import { readSqliteIntegrityFileIdentityAsync } from "../infra/sqlite-file-generation.js";
import { repairCanonicalSqliteIndexes } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteDatabaseHeader,
  type SqliteIntegrityDiagnostics,
} from "../infra/sqlite-integrity.js";
import type { SqliteTableContractReader } from "../infra/sqlite-schema-contract.js";
import { isSqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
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
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export type AgentDatabaseStartupVerifier = (input: {
  agentId: string;
  paths: readonly string[];
  identity: DatabasePathIdentity;
  integrityWitness: Awaited<ReturnType<typeof readSqliteIntegrityFileIdentityAsync>>;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  assertCurrent: () => void;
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

const pending = new Map<string, IntegrityWork>();
const VERIFICATION_RETRY_BASE_MS = 60_000;
const VERIFICATION_RETRY_MAX_MS = 30 * 60_000;

function releaseAgentDatabaseStartupVerification(signal: AbortSignal): void {
  for (const [key, owner] of pending) {
    if (owner.signal === signal) {
      pending.delete(key);
    }
  }
}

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
    const repaired = repairCanonicalSqliteIndexes(database, pathname, OPENCLAW_AGENT_SCHEMA_SQL, {
      nonUniqueOnly: true,
      verifyPhysicalIntegrity: false,
      validateAfterRepair: validateSchema,
      validateUnchanged: validateSchema,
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
        status:
          (prepared
            ? prepared.integrityVerifiedAt
            : readSqliteDatabaseIntegrityVerification(pathname)) !== undefined
            ? "settled"
            : "pending",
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
            // Boot never scans, so this verifier is the only detector of silent damage such as
            // index divergence. A non-terminal failure re-arms until this Gateway stops owning it.
            const owedSince = Date.now();
            for (let attempt = 0; ; attempt += 1) {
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
                owner.status = "settled";
                return;
              } catch (error) {
                release?.();
                release = undefined;
                const retryInMs = Math.min(
                  VERIFICATION_RETRY_BASE_MS * 2 ** attempt,
                  VERIFICATION_RETRY_MAX_MS,
                );
                let stillOwned = false;
                try {
                  owner.assertCurrent();
                  stillOwned = true;
                } catch {}
                if (!owner.signal.aborted) {
                  createSubsystemLogger("state/agent-admission").warn(
                    `agent database background integrity verification incomplete: ${formatErrorMessage(error)}`,
                    {
                      agentId: input.agentId,
                      reason: formatErrorMessage(error),
                      owedMs: Date.now() - owedSince,
                      ...(stillOwned ? { retryInMs } : {}),
                    },
                  );
                }
                if (!stillOwned) {
                  owner.status = "inconclusive";
                  return;
                }
                try {
                  await sleep(retryInMs, undefined, { signal: owner.signal });
                } catch {
                  owner.status = "inconclusive";
                  return;
                }
              } finally {
                release?.();
              }
            }
          })());
        }),
      );
    },
  };
}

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
