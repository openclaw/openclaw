import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import type { OperatorAccessProgramPolicy } from "./operator-access-program.js";

const policiesByRun = new WeakMap<OperationalRunInstanceRef, OperatorAccessProgramPolicy>();

export function setScheduledRunAccessPolicy(
  run: OperationalRunInstanceRef,
  policy: OperatorAccessProgramPolicy | undefined,
): void {
  if (policy) {
    policiesByRun.set(run, policy);
  } else {
    policiesByRun.delete(run);
  }
}

export function readScheduledRunAccessPolicy(
  owner: Readonly<{ operationalRunInstance?: OperationalRunInstanceRef }> | undefined,
): OperatorAccessProgramPolicy | undefined {
  const run = owner?.operationalRunInstance;
  return run && policiesByRun.get(run);
}
