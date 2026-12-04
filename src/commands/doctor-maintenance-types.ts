import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { UpdateDatabaseGenerations } from "../infra/update-database-generations.js";
import type { UpdateRecoveryFence } from "../infra/update-run-recovery-types.js";
import type { RuntimeEnv } from "../runtime.js";
import type { DoctorOptions } from "./doctor-prompter.js";

export type DoctorConfigWriter = (nextConfig: OpenClawConfig) => Promise<OpenClawConfig>;

export type DoctorMaintenanceParams = {
  options: DoctorOptions;
  /** Interactive custody consent does not auto-approve individual repairs. */
  interactiveRepair?: boolean;
  root: string | null;
  runtime: RuntimeEnv;
  runId?: string;
  assertCurrent?: () => void;
  legacyPostCore?: { createdAtMs: number; fence: UpdateRecoveryFence };
  databaseGenerations?: UpdateDatabaseGenerations;
  databaseWriteCapture?: ReturnType<
    typeof import("../infra/update-doctor-result.js").createUpdateDoctorDatabaseWriteCapture
  >;
  /** Parent Doctor phase deadline for nested managed-service inspection. */
  serviceInspectionDeadlineAtMs?: number;
  beforeStateMutation?: (context: { env: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<void>;
};
