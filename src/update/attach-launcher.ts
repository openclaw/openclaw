import fs from "node:fs/promises";
import path from "node:path";
import { isNamedProfile } from "../config/paths.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import { findSystemdGatewayScope } from "../daemon/systemd-scope.js";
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
  const releases = path.join(prefix, "releases") + path.sep;
  if (params.convertService !== false && !runningRoot.startsWith(releases)) {
    await stageReleaseService({ runningRoot, launcher, runtime: params.serviceRuntime, env, warn });
  }
  await markForwarding(runningRoot, launcher, prefix, env);
  return { launcher, previous: params.selected ?? (await fs.readlink(slot)) };
}

export async function markForwarding(
  runningRoot: string,
  launcher: string,
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (runningRoot.startsWith(path.join(prefix, "releases") + path.sep)) {
    return;
  }
  const gitDir = await fs.stat(path.join(runningRoot, ".git")).catch(() => null);
  if (!gitDir && process.platform === "linux" && isNamedProfile(env)) {
    const target = await findSystemdGatewayScope(env, "user");
    if (target) {
      const command = await resolveGatewayService().readCommand(env, {
        requireEffective: true,
        systemdReadTarget: target,
      });
      const args = command?.programArguments ?? [];
      const entry = resolveServiceEntrypointIndex(args);
      if (entry !== undefined && args[entry] === launcher) {
        return;
      }
    }
  }
  const marker = gitDir?.isDirectory()
    ? path.join(runningRoot, ".git", "openclaw-launcher")
    : path.join(runningRoot, ".openclaw-launcher");
  await fs.writeFile(marker, `${launcher}\n`);
}
