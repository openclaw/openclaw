import type { ManagedServicePackageUpdatePlan } from "./update-command-service-context-types.js";

export function resolveUpdateCommandAdmissionRoot(prepared: {
  servicePlan?: Pick<ManagedServicePackageUpdatePlan, "serviceRoot" | "rootRedirect"> | null;
  discoveredRoot: string;
}): string {
  return (
    prepared.servicePlan?.serviceRoot ??
    prepared.servicePlan?.rootRedirect?.root ??
    prepared.discoveredRoot
  );
}
