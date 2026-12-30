import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { migrateWorkerEnvironmentMemberSources } from "../worker-environments/store.js";
import type { LegacyOpenClawIdMemberRoleImport } from "./member-source-role-import.js";

export async function migrateSharedOpenClawIdMemberSources(
  input: LegacyOpenClawIdMemberRoleImport,
  assertCurrent: () => void,
): Promise<void> {
  const captured = structuredClone(input);
  const context = captureOpenClawStateWorkerContext();
  const check = () => {
    context.admission.assertCurrent();
    assertCurrent();
  };
  check();
  await migrateWorkerEnvironmentMemberSources(context, captured, check);
  check();
}
