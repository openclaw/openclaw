import fs from "node:fs/promises";
import path from "node:path";
import { isNamedProfile } from "../config/paths.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { readSystemdUserGatewayCommand } from "../daemon/systemd-scope.js";
import { writeLauncher } from "./launcher.js";
import { switchLink } from "./store.js";

export async function attachLauncher(params: {
  prefix: string;
  runningRoot: string;
  selected?: string;
  convertService?: boolean;
  serviceRuntime?: string;
  preferPatchedNode?: boolean;
  env: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): Promise<{ launcher: string; previous: string }> {
  const { prefix, runningRoot, env, warn = console.warn } = params;
  const launcher = await writeLauncher(prefix);
  const slot = path.join(prefix, "openclaw");
  if (!params.selected && (await fs.realpath(slot).catch(() => null)) !== runningRoot) {
    await switchLink(path.relative(prefix, runningRoot), prefix);
  }
  const releases = path.join(await fs.realpath(prefix), "releases") + path.sep;
  if (params.convertService !== false && !runningRoot.startsWith(releases)) {
    const { stageReleaseService } = await import("./convert-service.js");
    await stageReleaseService({
      runningRoot,
      launcher,
      runtime: params.serviceRuntime,
      preferPatchedNode: params.preferPatchedNode,
      env,
      warn,
    });
  }
  await markForwarding(runningRoot, launcher, env);
  return { launcher, previous: params.selected ?? (await fs.readlink(slot)) };
}

export async function markForwarding(root: string, launcher: string, env = process.env) {
  const releases = path.join(await fs.realpath(path.dirname(launcher)), "releases");
  if (root.startsWith(releases + path.sep)) {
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
