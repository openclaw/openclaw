import fs from "node:fs/promises";
import path from "node:path";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleasePrefix,
  servingGitReleaseSlot,
} from "../infra/git-release-paths.js";
import { readPackageName } from "../infra/package-json.js";
import { isManagedReleaseLauncher } from "./launcher.js";
import { readTrial, switchLink } from "./store.js";

export async function prepareStateCleanupReleasePaths(
  env: NodeJS.ProcessEnv,
  assertCurrent?: () => void,
): Promise<string[]> {
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (!(await isManagedReleaseLauncher(launcher, env).catch(() => false))) {
    return [];
  }
  const slot = servingGitReleaseSlot(prefix);
  const paths = [launcher, slot];
  const trial = await readTrial(prefix);
  if (trial?.v !== 2 || trial.phase !== "restoring") {
    return paths;
  }
  const [selected, target, previous] = await Promise.all([
    fs.realpath(slot),
    fs.realpath(path.resolve(prefix, trial.target)),
    fs.realpath(path.resolve(prefix, trial.previous)),
  ]);
  if (
    (selected !== target && selected !== previous) ||
    (await readPackageName(previous)) !== "openclaw"
  ) {
    throw new Error(
      "Cannot remove state while the interrupted update has an invalid rollback release.",
    );
  }
  paths.push(target, previous);
  if (selected !== previous && assertCurrent) {
    assertCurrent();
    await switchLink(previous, prefix);
  }
  return paths;
}
