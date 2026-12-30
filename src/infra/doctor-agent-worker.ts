import {
  captureOpenClawDatabaseMaintenanceResource,
  getOpenClawDatabaseMaintenanceScope,
} from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export async function runDoctorAgentWorker(
  env: NodeJS.ProcessEnv,
  agentId: string,
  operation: (assertCurrent: () => void) => Promise<void>,
  assertRepair?: () => void,
) {
  const scope = getOpenClawDatabaseMaintenanceScope();
  const pathname = resolveOpenClawStateSqlitePath(env);
  const assertCurrent = () => {
    assertRepair?.();
    scope?.assertAdmission();
    scope?.assertDatabaseAccess(pathname);
  };
  assertCurrent();
  if (!scope) {
    return operation(assertCurrent);
  }
  const resource = { agentId, pathname };
  scope.own(resource, "agent-resources", () => {});
  const owner = captureOpenClawDatabaseMaintenanceResource(resource, scope);
  await owner.runWorker(() =>
    operation(() => {
      owner.assertCurrent();
      assertCurrent();
    }),
  );
}
