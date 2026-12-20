import type { ApplicationContext } from "./context.ts";
import type { UpdateFailureTriage, UpdateTriageAdmission } from "./update-overlay-helpers.ts";

export function presentUpdateFailureTriage(
  context: ApplicationContext,
  _failure: UpdateFailureTriage,
  admission: UpdateTriageAdmission,
): void {
  if (admission.isCurrent() && admission.admit()) {
    context.navigate("logs");
  }
}
