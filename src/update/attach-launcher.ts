import fs from "node:fs/promises";
import path from "node:path";
import { isNamedProfile } from "../config/paths.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { readSystemdUserGatewayCommand } from "../daemon/systemd-scope.js";
import { isManagedReleaseRoot } from "../infra/git-release-paths.js";
import { stageReleaseService } from "./convert-service.js";
import { writeLauncher } from "./launcher.js";
import { switchLink } from "./store.js";

export async function attachLauncher(params: {
  prefix: string;
  runningRoot: string;
  selected?: string;
  convertService?: boolean;
  serviceRuntime?: string;
  env: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): Promise<{ launcher: string; previous: string }> {
  const { prefix, runningRoot, env, warn = console.warn } = params;
  const launcher = await writeLauncher(prefix);
  const slot = path.join(prefix, "openclaw");
  if (!params.selected && (await fs.realpath(slot).catch(() => null)) !== runningRoot) {
    await switchLink(path.relative(prefix, runningRoot), prefix);
  }
  if (params.convertService !== false && !isManagedReleaseRoot(runningRoot, prefix)) {
    await stageReleaseService({ runningRoot, launcher, runtime: params.serviceRuntime, env, warn });
  }
  await markForwarding(runningRoot, launcher, env);
  return { launcher, previous: params.selected ?? (await fs.readlink(slot)) };
}

export async function markForwarding(root: string, launcher: string, env = process.env) {
  if (isManagedReleaseRoot(root, path.dirname(launcher))) {
    return;
  }
  const gitDir = await fs.stat(path.join(root, ".git")).catch(() => null);
  if (!gitDir && (await usesProfileLauncher(launcher, env))) {
    return;
  }
  const marker = gitDir?.isDirectory() ? ".git/openclaw-launcher" : ".openclaw-launcher";
  await fs.writeFile(path.join(root, marker), `${launcher}\n`);
}

export async function usesProfileLauncher(launcher: string, env = process.env) {
  if (process.platform !== "linux" || !isNamedProfile(env)) {
    return false;
  }
  const args = (await readSystemdUserGatewayCommand(env))?.command.programArguments ?? [];
  const entry = resolveServiceEntrypointIndex(args);
  return entry !== undefined && args[entry] === launcher;
}
