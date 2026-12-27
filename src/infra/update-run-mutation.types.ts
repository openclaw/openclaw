import type { SqliteWorkerCommand } from "./sqlite-worker-contract.js";
import type { PluginCohortRecoveryWriteBinding } from "./update-plugin-cohort-schema.js";
import type { UpdateResultPayload } from "./update-result-payload.js";
import type {
  InterruptedUpdateSettlement,
  InterruptedUpdateSettlementResult,
} from "./update-run-interruption-contract.js";
import type { UpdateRunReconciliationOperations } from "./update-run-reconciliation.types.js";
import type {
  CreateUpdateRunInput,
  FinishUpdateRunInput,
  UpdateRunDiagnostics,
  UpdateRunPhase,
  UpdateRunRecord,
  UpdateRunStep,
} from "./update-run-record.js";
import type { UpdateRecoveryRecord } from "./update-run-recovery-schema.js";

export type UpdateRunRedactionFacts = {
  effectiveHome: string;
  home?: string;
  userProfile?: string;
  configPath?: string;
};

export type UpdateRunPatch = Partial<
  Pick<UpdateRunRecord, "origin" | "target" | "before" | "after" | "trigger">
>;

export type UpdateRunPhasePatch = UpdateRunPatch & { step?: UpdateRunStep };

/**
 * `settlePluginConvergence` is never stored: a plugins step carrying it settles an owed
 * plugin-convergence step, even when a plugin then failed to load. Steps with reload targets carry it only after the serving Gateway
 * confirmed loading every target (gateway-trial.ts). `loadWarningOnly` is never stored either: such a failed step owes nothing.
 */
export type UpdateRunStepInput = UpdateRunStep & {
  reason?: string;
  settlePluginConvergence?: boolean;
  loadWarningOnly?: true;
};

export type UpdateRunWriteInput = {
  runId: string;
  redactionFacts: UpdateRunRedactionFacts;
  requireNoRecovery?: true;
  pluginCohort?: PluginCohortRecoveryWriteBinding;
  busyTimeoutMs?: number;
  redactPaths?: readonly string[];
};

type UpdateRunWriteResult =
  | { kind: "recorded"; record: UpdateRunRecord; updateResult?: UpdateResultPayload }
  | { kind: "bookkeeping-skipped" }
  | { kind: "recovery-required"; recovery: UpdateRecoveryRecord };

export type UpdateRunWriteOperations = {
  "updateRuns.create": {
    input: UpdateRunWriteInput & { run: CreateUpdateRunInput };
    output: UpdateRunWriteResult;
  };
  "updateRuns.finish": {
    input: UpdateRunWriteInput & { result: FinishUpdateRunInput };
    output: UpdateRunWriteResult;
  };
  "updateRuns.recordVerification": {
    input: UpdateRunWriteInput & {
      verification: UpdateRunRecord["verification"];
      onlyIfRunning?: true;
    };
    output: UpdateRunWriteResult;
  };
  "updateRuns.recordDiagnostics": {
    input: UpdateRunWriteInput & { diagnostics: UpdateRunDiagnostics; preserveRecovery?: true };
    output: UpdateRunWriteResult;
  };
  "updateRuns.recordStep": {
    input: UpdateRunWriteInput & {
      step: UpdateRunStepInput;
    };
    output: UpdateRunWriteResult;
  };
  "updateRuns.recordPhase": {
    input: UpdateRunWriteInput & { phase: UpdateRunPhase; patch: UpdateRunPhasePatch };
    output: UpdateRunWriteResult;
  };
};

export type UpdateRunWriteCommand = SqliteWorkerCommand<UpdateRunWriteOperations>;

export type UpdateRunWorkerOperations = UpdateRunWriteOperations &
  UpdateRunReconciliationOperations & {
    "updateRuns.reconcileInterrupted": {
      input: InterruptedUpdateSettlement;
      output: InterruptedUpdateSettlementResult;
    };
  };
