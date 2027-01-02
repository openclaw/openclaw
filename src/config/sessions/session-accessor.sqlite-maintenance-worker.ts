import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import { findOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { getOpenClawAgentDatabaseIfOpen } from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type {
  AgentDatabaseOperations,
  OpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution-contract.js";
import type { SqliteSessionReclamationDiagnostics } from "./session-accessor.sqlite-contract.js";
import type {
  ReclamationDatabaseOptions,
  SessionMaintenanceLiveProtection,
  SessionMaintenanceMetadataCommand,
  SessionMaintenanceMetadataResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import { invalidateSessionEntryMaintenanceAgeFact } from "./session-accessor.sqlite-maintenance-age.js";
import type { SqliteReclamationClaim } from "./session-accessor.sqlite-reclamation-worker.types.js";
import { runSessionEntryWorkerMutation } from "./session-accessor.sqlite-replacement-worker.js";
import type { SessionMaintenancePreservationPlan } from "./store-maintenance-preserve-snapshot.types.js";

export function runSessionMaintenanceMetadataInWorker(params: {
  plan: SessionMaintenanceMetadataCommand & { databaseOptions: ReclamationDatabaseOptions };
  claim: SqliteReclamationClaim;
  retainedExecution?: OpenClawAgentDatabaseExecution;
  readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
  assertCurrent: () => void;
  assertMaintenanceCommitAllowed?: (
    plans?: readonly SessionMaintenancePreservationPlan[],
    operation?: RetainedWorkerTransactionAdmission,
  ) => void;
  refreshMaintenanceProtection?: () => SessionMaintenanceLiveProtection;
  signal: AbortSignal;
  diagnostics?: SqliteSessionReclamationDiagnostics;
  onWorkerResult?: (
    result: SessionMaintenanceMetadataResult,
    databaseIdentity: string | symbol,
  ) => void;
}): Promise<SessionMaintenanceMetadataResult> {
  const { plan, claim } = params;
  params.assertCurrent();
  const identity = claim.identity;
  if (typeof identity !== "string") {
    throw new Error("Session maintenance requires its captured file database");
  }
  let preparedResult: AgentDatabaseOperations["session.maintenance.prepare"]["output"];
  return runSessionEntryWorkerMutation<SessionMaintenanceMetadataResult>(
    plan.databaseOptions,
    identity,
    params.assertCurrent,
    async (worker) => {
      const input =
        plan.kind === "maintenance-plan"
          ? {
              kind: plan.kind,
              protection: {
                activeSessionKeys: plan.input.activeSessionKeys,
                preservation: plan.input.preservation,
              },
            }
          : plan;
      const result =
        preparedResult ?? (await worker.execute({ type: "session.maintenance.metadata", input }));
      if (params.diagnostics) {
        params.diagnostics.workerThreadId = result.workerThreadId;
      }
      return result;
    },
    {
      identityAgentId: plan.databaseOptions.agentId,
      beforeCommit(publication, operation) {
        if (plan.kind === "maintenance-plan") {
          params.assertMaintenanceCommitAllowed?.(publication.maintenancePlans, operation);
        }
      },
      onResult(result) {
        const openDatabase = getOpenClawAgentDatabaseIfOpen(plan.databaseOptions);
        const database =
          openDatabase && findOpenClawAgentDatabaseIdentity(openDatabase)?.identity === identity
            ? openDatabase
            : undefined;
        if (!result) {
          if (database) {
            invalidateSessionEntryMaintenanceAgeFact(database.db);
          }
          return;
        }
        params.onWorkerResult?.(result, identity);
      },
    },
    {
      retainedExecution: params.retainedExecution,
      readCustody: params.readCustody,
      signal: params.signal,
      prepare:
        plan.kind === "maintenance-plan"
          ? (execution, source) => ({
              onWriter: Boolean(getDatabaseEngineInput("agent")),
              beforeWrite() {
                Object.assign(plan.input, params.refreshMaintenanceProtection?.());
                params.assertCurrent();
              },
              async prepare() {
                const prepared = await execution.runExisting(source, async (worker) => {
                  preparedResult = await worker.execute(
                    {
                      type: "session.maintenance.prepare",
                      input: {
                        input: plan.input,
                        ageChanges: plan.ageChanges,
                      },
                    },
                    { signal: params.signal },
                  );
                  return true;
                });
                if (!prepared) {
                  throw new Error("Session database disappeared during maintenance preparation");
                }
              },
            })
          : undefined,
    },
  );
}
