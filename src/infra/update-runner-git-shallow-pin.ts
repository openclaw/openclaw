import { isFailedUpdateStep } from "./update-run-step.js";
import { runStep } from "./update-runner-command.js";
import type { RunStepOptions } from "./update-runner-types.js";

/** Refresh normally before fetching a still-missing detached pin at depth one. */
export async function fetchMissingShallowPin(
  missingPin: { sha: string; probe: () => RunStepOptions } | undefined,
  readGit: (...args: string[]) => Promise<string | null>,
  remoteNames: string[],
  fetchFrom: (
    remote: string,
    sha: string,
  ) => Promise<{ interrupted: boolean; fetchedSuccessfully: boolean }>,
): Promise<boolean | undefined> {
  const shallow = missingPin && (await readGit("rev-parse", "--is-shallow-repository"));
  if (shallow === null) {
    return false;
  }
  if (missingPin && shallow === "true") {
    const refreshed = await runStep({ ...missingPin.probe(), input: `${missingPin.sha}\n` });
    if (isFailedUpdateStep(refreshed)) {
      return false;
    }
    if (refreshed.stdoutTail?.trim() === `${missingPin.sha} missing`) {
      for (const remote of remoteNames) {
        const pinned = await fetchFrom(remote, missingPin.sha);
        if (pinned.interrupted || pinned.fetchedSuccessfully) {
          return !pinned.interrupted;
        }
      }
    }
  }
  return undefined;
}
