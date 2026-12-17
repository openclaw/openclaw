import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";

export function initializeExistingUpdateProfile(env: NodeJS.ProcessEnv = process.env): void {
  openOpenClawStateDatabase({ env });
  closeOpenClawStateDatabaseForTest();
}
