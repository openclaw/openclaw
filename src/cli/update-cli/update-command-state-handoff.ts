import { formatErrorMessage } from "../../infra/errors.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../../infra/sqlite-database-admission.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { suspendUpdateProgressForDoctor } from "./progress.js";
import type { UpdateCommandOptions } from "./shared.js";

/**
 * Hand shared state to another process (a restarted Gateway or the candidate's
 * finalizer) without holding the updater's readers, so it can migrate under
 * exclusive custody. Once `handoff` settles, handles opened meanwhile are retired
 * and path admissions revoked, so remaining steps admit the file cold and refuse a
 * schema the other process published. Update Doctor children use the same close,
 * revoke and progress suspension around their exclusive custody.
 */
export async function withUpdateStateReleased<T>(
  run: UpdateCommandOptions["run"],
  handoff: () => Promise<T>,
): Promise<T> {
  const statePath = resolveOpenClawStateSqlitePath(run?.env ?? process.env);
  const resumeProgress = run ? await suspendUpdateProgressForDoctor(run.runId) : () => {};
  const reopen = async () => {
    try {
      await closeOpenClawStateDatabaseByPathAsync(statePath);
    } finally {
      try {
        revokeSqliteDatabaseAdmissionsForPath(statePath);
      } finally {
        resumeProgress();
      }
    }
  };
  let result: T;
  try {
    await closeOpenClawStateDatabaseByPathAsync(statePath);
    result = await handoff();
  } catch (error) {
    // A failed reopen must not hide why the handoff stopped.
    await reopen().catch((reopenError: unknown) => {
      throw new AggregateError([error, reopenError], formatErrorMessage(error), { cause: error });
    });
    throw error;
  }
  await reopen();
  return result;
}
