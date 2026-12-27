import fs from "node:fs";
import path from "node:path";
import { resolveRealpathOrAbsolute as canonical } from "../infra/boundary-path.js";
import {
  GIT_RELEASE_LAUNCHER,
  gitReleaseForwardingEntry,
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseLauncherForEntrypoint,
  resolveServingGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isManagedReleaseLauncher } from "../update/launcher.js";
import { readTrial } from "../update/store.js";
import { readLoadedLaunchAgentState } from "./launchd-runtime.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";

function runsLauncher(argv: readonly string[], launcher: string) {
  const { position } = resolveRuntimeScriptPosition(argv);
  const entry =
    typeof position === "number"
      ? argv[position]
      : position.kind === "not-runtime"
        ? argv[0]
        : undefined;
  if (!entry || !path.isAbsolute(entry)) {
    return false;
  }
  if (canonical(entry) === canonical(launcher)) {
    return true;
  }
  const forwarded = resolveGitReleaseEntrypointForForwardingTree(entry);
  const target = forwarded && resolveGitReleaseLauncherForEntrypoint(forwarded);
  if (target && canonical(target) === canonical(launcher)) {
    return true;
  }
  // A converted global package forwards via the generated entry itself, without
  // a checkout marker. Compare the exact loaded entry, not its sibling script.
  const stub = gitReleaseForwardingEntry(launcher);
  const stat = fs.statSync(entry, { throwIfNoEntry: false });
  return (
    stat?.isFile() &&
    stat.size === Buffer.byteLength(stub) &&
    fs.readFileSync(entry, "utf8") === stub
  );
}

export async function canParkReleaseLauncher(serviceTarget: string, pid: number, parent: number) {
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const prefix = root && resolveServingGitReleasePrefix(root);
  if (!root || !prefix) {
    return false;
  }
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (
    !(await isManagedReleaseLauncher(launcher, {
      ...process.env,
      OPENCLAW_STATE_DIR: path.dirname(prefix),
    }))
  ) {
    return false;
  }
  const job = await readLoadedLaunchAgentState(process.env);
  if (
    job.launchAgent?.target !== serviceTarget ||
    job.runtime?.pid !== pid ||
    !job.command ||
    !runsLauncher(job.command.programArguments, launcher)
  ) {
    return false;
  }

  // The launcher caches its own profile before spawning us and can run an older
  // selector. Don't second-guess it here: exit 78 lets it roll back a live trial.
  // Once settled, refusing startup would otherwise loop under the resident launcher.
  const trial = await readTrial(prefix);
  return trial?.phase !== "trial" && process.connected && process.ppid === parent;
}
