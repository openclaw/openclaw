import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readSqliteIntegrityFileIdentityAsync } from "../infra/sqlite-file-generation.js";
import { assertSqliteIntegrityInWorker } from "../infra/sqlite-integrity-worker.js";
import { isTerminalSqliteIntegrityError } from "../infra/sqlite-integrity.js";
import { sqliteReaderDatabasePathKey } from "../infra/sqlite-reader-lifecycle.js";
import { onSqliteWalCheckpoint } from "../infra/sqlite-wal-checkpoint.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import {
  createAgentDatabaseInspectionRefusal,
  listAgentDatabaseAdmissionRefusals,
  recordAgentDatabaseAdmissions,
} from "./agent-database-admission.js";
import type { AgentDatabaseStartupVerifier } from "./agent-database-startup-integrity.js";
import { recordOpenClawAgentDatabaseOpenFailure } from "./openclaw-agent-db-lifecycle.js";
import { toAgentExecutionConstraints } from "./openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "./openclaw-agent-execution.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";
import { resolveQuarantineStorePath } from "./openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";

const log = createSubsystemLogger("state/agent-admission");

export const verifyAgentDatabaseStartupIntegrity: AgentDatabaseStartupVerifier = async ({
  agentId,
  paths,
  identity,
  integrityWitness,
  env,
  signal,
  assertCurrent,
}) => {
  for (const pathname of paths) {
    assertCurrent();
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(
      { agentId, path: pathname, env },
      toAgentExecutionConstraints(identity),
    );
    const controller = new AbortController();
    const unobserve = execution.onTerminal((reason) => controller.abort(reason));
    const checkSignal = AbortSignal.any([signal, controller.signal]);
    const assertVerificationCurrent = () => {
      checkSignal.throwIfAborted();
      assertCurrent();
    };
    const startedAt = Date.now();
    try {
      assertVerificationCurrent();
      try {
        const checkpointPath = sqliteReaderDatabasePathKey(identity.canonicalPath);
        const unobserveCheckpoint = onSqliteWalCheckpoint(({ databasePath, health }) => {
          if (databasePath !== checkpointPath || !health.bytePressure) {
            return;
          }
          execution.assertCurrent();
          assertVerificationCurrent();
          controller.abort(
            new Error(
              "Agent database background integrity verification interrupted by WAL byte pressure",
            ),
          );
        });
        await assertSqliteIntegrityInWorker(
          pathname,
          OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
          checkSignal,
          undefined,
          undefined,
          undefined,
          {
            priority: "background",
            expectedIdentity: identity,
            preparedIdentity: integrityWitness,
          },
        ).finally(unobserveCheckpoint);
      } catch (error) {
        assertVerificationCurrent();
        if (!(error instanceof Error) || !isTerminalSqliteIntegrityError(error)) {
          throw error;
        }
        await readSqliteIntegrityFileIdentityAsync(pathname, undefined, identity);
        assertVerificationCurrent();
        recordAgentDatabaseAdmissions(
          [
            ...listAgentDatabaseAdmissionRefusals({ env }).filter(
              (refusal) => refusal.agentId !== agentId,
            ),
            createAgentDatabaseInspectionRefusal({
              agentId,
              paths: [pathname],
              reason: error.message,
              cause: error,
            }),
          ],
          { env, source: "startup" },
        );
        try {
          recordOpenClawAgentDatabaseOpenFailure(pathname, error);
        } catch (closeError) {
          log.warn("agent database corruption cleanup incomplete", {
            agentId,
            reason: formatErrorMessage(closeError),
          });
        }
        sessionChanges.emit({ all: true, scope: { agentId, topology: true } });
        await recordOpenClawDatabaseQuarantineAsync(pathname, error.message, {
          env,
          signal,
          assertCurrent,
          identity,
        });
        log.error(
          "agent database background integrity check found corruption; run openclaw doctor --fix",
          {
            agentId,
            path: pathname,
            reason: error.message,
          },
        );
        return;
      }
      assertVerificationCurrent();
      await execution.runExisting(
        createSessionWorkerExecutionSource(
          assertVerificationCurrent,
          "Agent database integrity verification lost its startup owner",
        ),
        async (scope) => {
          await scope.execute({
            type: "database.integrityVerified",
            input: { verifiedAt: startedAt },
          });
        },
      );
      log.info("agent database background integrity verification complete", {
        agentId,
        path: pathname,
        elapsedMs: Date.now() - startedAt,
      });
    } finally {
      unobserve();
      await execution.release();
    }
  }
};

async function recordOpenClawDatabaseQuarantineAsync(
  pathname: string,
  reason: string,
  options: {
    env?: NodeJS.ProcessEnv;
    assertCurrent: () => void;
    signal?: AbortSignal;
    identity: DatabasePathIdentity;
  },
): Promise<void> {
  options.assertCurrent();
  const context = captureOpenClawStateWorkerContext({ env: options.env });
  const recorded = await runOpenClawStateWorkerOperation(
    context,
    async (scope) => {
      await scope.execute({
        type: "quarantine.record",
        input: { pathname, reason, expectedIdentity: options.identity },
      });
      return true;
    },
    {
      assertCurrent: options.assertCurrent,
      signal: options.signal,
      existingOnly: true,
      createAdmission: () => ({
        nativeLocations: [
          context.admission.databasePath,
          resolveQuarantineStorePath(context.environment),
        ],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          if (request.stage !== "commit") {
            throw new Error("Database quarantine requires its corruption-recording admission");
          }
          context.admission.assertCurrent();
          options.signal?.throwIfAborted();
          options.assertCurrent();
          grant();
        }),
      }),
    },
  );
  if (!recorded) {
    throw new Error("Shared-state owner unavailable while recording database corruption");
  }
}
