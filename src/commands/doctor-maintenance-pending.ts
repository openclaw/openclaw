import { isGatewayStartupTraceEnabled, measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import { isTruthyEnvValue } from "../infra/env.js";

/**
 * Whether a Doctor maintenance step has work. "undecidable" means the step's owner
 * could not tell (unreadable store, unknown shape, failed probe) and counts as work.
 */
export type DoctorMaintenancePending = "work" | "none" | "undecidable";

/**
 * A step owner's read-only "is there work?" answer. It must not write, open a store
 * in a mode that can create or modify files, or copy a database. A thrown error is
 * recorded as "undecidable".
 */
export type DoctorMaintenancePendingCheck = () =>
  | DoctorMaintenancePending
  | Promise<DoctorMaintenancePending>;

/**
 * Records one step's decision in the Doctor startup trace (`doctor.pending.<step>`,
 * with `pending=` and `check=default|owner`). A step without a check has work.
 * Returns whether the step has work; callers do not act on it yet. The trace is the only
 * consumer, so an untraced run does not evaluate the check: several read whole stores.
 * Update drivers enable the trace for section timing and drop these lines; every shipped
 * driver marks its Doctor with OPENCLAW_UPDATE_IN_PROGRESS.
 */
export async function traceDoctorMaintenancePending(
  step: string,
  check?: DoctorMaintenancePendingCheck,
): Promise<boolean> {
  if (
    !isGatewayStartupTraceEnabled() ||
    isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)
  ) {
    return true;
  }
  let pending: DoctorMaintenancePending = "work";
  const decide = async (): Promise<DoctorMaintenancePending> => {
    if (!check) {
      return "work";
    }
    try {
      return await check();
    } catch {
      return "undecidable";
    }
  };
  pending = await measureGatewayBootstrapStep(
    `doctor.pending.${step}`,
    async () => (pending = await decide()),
    () => ({ pending, check: check ? "owner" : "default" }),
  );
  return pending !== "none";
}
