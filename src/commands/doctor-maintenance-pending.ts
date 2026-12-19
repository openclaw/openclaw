import { isGatewayStartupTraceEnabled, measureGatewayBootstrapStep } from "../cli/startup-trace.js";

export type DoctorMaintenancePending = "work" | "none" | "undecidable";

export type DoctorMaintenancePendingCheck = () =>
  | DoctorMaintenancePending
  | Promise<DoctorMaintenancePending>;

export async function traceDoctorMaintenancePending(
  step: string,
  check?: DoctorMaintenancePendingCheck,
): Promise<boolean> {
  if (!isGatewayStartupTraceEnabled()) {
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
