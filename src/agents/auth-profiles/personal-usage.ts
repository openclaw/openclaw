import { isDeepStrictEqual } from "node:util";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { hasPermanentSignInFailure } from "../../shared/failure-causes.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { personalSignInChanges } from "./personal-store.js";
import { assertPersonalAuthProfileRuntime } from "./runtime-scope.js";
import type { AuthProfileStore } from "./types.js";
import type { PersonalAuthProfileUsageReduction } from "./usage-reduction.js";

export function preparePersonalAuthProfileUsage(store: AuthProfileStore, profileId: string) {
  assertPersonalAuthProfileRuntime();
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    context.maintenanceScope?.assertAdmission();
    assertPersonalAuthProfileRuntime();
  };
  return {
    record(reduction: PersonalAuthProfileUsageReduction) {
      return runOpenClawStateWorkerOperation(
        context,
        async (scope) => {
          const result = await scope.execute({
            type: "authProfiles.personalUsage",
            input: { profileId, reduction },
          });
          if (result && isDeepStrictEqual(store.profiles[profileId], reduction.expectedProfile)) {
            const wasRejected = hasPermanentSignInFailure(store.usageStats?.[profileId]);
            store.usageStats = { ...store.usageStats, [profileId]: result };
            if (wasRejected !== hasPermanentSignInFailure(result)) {
              personalSignInChanges.publish();
            }
          }
          return result;
        },
        {
          assertCurrent,
          createAdmission: createSqliteWorkerWriteAdmission(assertCurrent, [
            context.admission.databasePath,
          ]),
        },
      ).catch((error: unknown) => {
        if (isSqliteLockError(error)) {
          return null;
        }
        throw error;
      });
    },
  };
}
