import fs from "node:fs";
import path from "node:path";
import { resolveRealpathOrAbsolute as canonical } from "../infra/boundary-path.js";
import {
  GIT_RELEASE_LAUNCHER,
  gitReleaseForwardingEntry,
  gitReleaseSlot,
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseEntrypointForLauncher,
  resolveGitReleasePrefix,
  resolveServingGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolveLauncherConfig } from "../update/launcher-config.js";
import { isManagedReleaseLauncher } from "../update/launcher.js";
import { readTrial } from "../update/store.js";
import { readLoadedLaunchAgentState } from "./launchd-runtime.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";

function loadedEntry(argv: readonly string[], workingDirectory = "/") {
  const { position, runtimeCwd } = resolveRuntimeScriptPosition(argv);
  const entry =
    typeof position === "number"
      ? argv[position]
      : position.kind === "not-runtime"
        ? argv[0]
        : undefined;
  if (!entry || !path.isAbsolute(workingDirectory) || runtimeCwd === null || runtimeCwd === "") {
    return undefined;
  }
  try {
    const cwd = fs.realpathSync(workingDirectory);
    return path.resolve(runtimeCwd ? fs.realpathSync(path.resolve(cwd, runtimeCwd)) : cwd, entry);
  } catch {
    return undefined;
  }
}

function runsLauncher(entry: string, forwarded: string | null, launcher: string) {
  if (
    canonical(entry) === canonical(launcher) ||
    (forwarded && forwarded === resolveGitReleaseEntrypointForLauncher(launcher))
  ) {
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

function separateGateway(prefix: string, trialConfig: string | undefined, env?: NodeJS.ProcessEnv) {
  const state = env?.OPENCLAW_STATE_DIR;
  const config = env?.OPENCLAW_CONFIG_PATH;
  if (!trialConfig || !state || !config || !path.isAbsolute(state) || !path.isAbsolute(config)) {
    return false;
  }
  // Bootstrap can change the child's selectors after the launcher cached them.
  // Only exclude the trial when the loaded job pins both paths and they still agree.
  try {
    const selection = resolveLauncherConfig();
    return Boolean(
      selection &&
      canonical(selection.config) === canonical(config) &&
      canonical(selection.stateDir) === canonical(state) &&
      canonical(config) !== canonical(trialConfig) &&
      canonical(state) !== canonical(path.dirname(prefix)),
    );
  } catch {
    return false;
  }
}

export async function canParkReleaseLauncher(serviceTarget: string, pid: number, parent: number) {
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (!root) {
    return false;
  }
  const job = await readLoadedLaunchAgentState(process.env);
  if (job.launchAgent?.target !== serviceTarget || job.runtime?.pid !== pid || !job.command) {
    return false;
  }
  const entry = loadedEntry(job.command.programArguments, job.command.workingDirectory);
  if (!entry) {
    return false;
  }
  const forwarded = resolveGitReleaseEntrypointForForwardingTree(entry);
  const serving = resolveServingGitReleasePrefix(root);
  const prefix =
    serving ??
    (path.basename(entry) === GIT_RELEASE_LAUNCHER
      ? path.dirname(entry)
      : forwarded
        ? path.resolve(forwarded, "../../..")
        : resolveGitReleasePrefix());
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  if (
    !(await isManagedReleaseLauncher(launcher, {
      ...process.env,
      OPENCLAW_STATE_DIR: path.dirname(prefix),
    })) ||
    !runsLauncher(entry, forwarded, launcher)
  ) {
    return false;
  }
  const trial = await readTrial(prefix);
  // The first rollback can select the original checkout outside releases/.
  if (!serving) {
    const slot = gitReleaseSlot(prefix);
    if (
      trial?.phase !== "rolled-back" ||
      !trial.previous ||
      !fs.lstatSync(slot, { throwIfNoEntry: false })?.isSymbolicLink() ||
      canonical(slot) !== canonical(root) ||
      canonical(path.resolve(prefix, trial.previous)) !== canonical(root)
    ) {
      return false;
    }
  }
  if (trial?.phase === "trial" && !separateGateway(prefix, trial.config, job.command.environment)) {
    return false;
  }
  return process.connected && process.ppid === parent;
}
