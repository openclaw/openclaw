import type { ApplicationContext } from "./context.ts";
import { retryControlUiImport } from "./stale-chunk-reload.ts";
import type { UpdateFailureTriage, UpdateTriageAdmission } from "./update-overlay-helpers.ts";

/** Failure guidance stays in the loaded update owner even if retired chunks cannot load. */
export async function openUpdateFailureTriage(
  context: ApplicationContext,
  failure: UpdateFailureTriage,
  admission: UpdateTriageAdmission,
): Promise<void> {
  try {
    const { presentUpdateFailureTriage } = await retryControlUiImport(
      () => import("./update-triage.runtime.ts"),
    );
    presentUpdateFailureTriage(context, failure, admission);
  } catch {
    if (admission.isCurrent()) {
      context.navigate("updates");
    }
  }
}
