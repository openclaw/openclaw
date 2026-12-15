import type { UpdateRecoveryRecord } from "./update-run-recovery-schema.js";
export type UpdateRecoveryFence = { assertCurrent: () => void };
export type PluginCohortRecoveryContinuation = { runId: string; fence: UpdateRecoveryFence };
type UpdateRecoveryRevision = Pick<
  UpdateRecoveryRecord,
  "runId" | "transactionId" | "revision" | "claimId"
>;

export type UpdateRecoveryHandoff = UpdateRecoveryRevision & { handoffId: string };
