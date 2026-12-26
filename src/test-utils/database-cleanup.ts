import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export async function closeStateDatabaseInDirForTest(stateDir: string): Promise<void> {
  await closeOpenClawStateDatabaseByPathAsync(
    resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
  );
}

export async function closeStateDatabaseForTest(): Promise<void> {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
}

export async function closeDatabaseTestCohorts(
  closers: Iterable<() => void | Promise<void>>,
): Promise<void> {
  for (const close of closers) {
    await close();
  }
}
