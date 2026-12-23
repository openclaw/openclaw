import fs from "node:fs/promises";
import path from "node:path";
import { isNamedProfile } from "../config/paths.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { readSystemdUserGatewayCommand } from "../daemon/systemd-scope.js";
import { resolveForwardingMarkers } from "../infra/update-npm-frontend.js";
import { stageReleaseService } from "./convert-service.js";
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
  const marker = resolveForwardingMarkers(root, env)[gitDir?.isDirectory() ? 1 : 0];
  const shared = marker === path.join(root, ".openclaw-launcher");
  if (shared && !gitDir && (await usesProfileLauncher(launcher, env))) {
    return;
  }
  await fs.writeFile(marker, `${launcher}\n`);
}

export async function usesProfileLauncher(launcher: string, env = process.env) {
  if (process.platform !== "linux" || !isNamedProfile(env)) {
    return false;
  }
  const args = (await readSystemdUserGatewayCommand(env))?.command.programArguments ?? [];
  return args[resolveServiceEntrypointIndex(args) ?? -1] === launcher;
}
