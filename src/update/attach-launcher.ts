import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_RESTART_HEALTH_DELAY_MS,
  DEFAULT_RESTART_HEALTH_TIMEOUT_MS,
} from "../cli/daemon-cli/restart-health.constants.js";
import { captureGatewayLauncherProcesses } from "../infra/gateway-launcher-processes.js";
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
  await markForwarding(runningRoot, launcher, prefix);
  return { launcher, previous: params.selected ?? (await fs.readlink(slot)) };
}

export async function markForwarding(runningRoot: string, launcher: string, prefix: string) {
  if (runningRoot.startsWith(path.join(prefix, "releases") + path.sep)) {
    return;
  }
  const gitDir = await fs.stat(path.join(runningRoot, ".git")).catch(() => null);
  const marker = gitDir?.isDirectory()
    ? path.join(runningRoot, ".git", "openclaw-launcher")
    : path.join(runningRoot, ".openclaw-launcher");
  await fs.writeFile(marker, `${launcher}\n`);
}

export async function waitForGitStarts(launcher: string, env: NodeJS.ProcessEnv, ms: number) {
  const deadline = performance.now() + Math.min(ms, DEFAULT_RESTART_HEALTH_TIMEOUT_MS);
  for (const start of await captureGatewayLauncherProcesses(launcher, env, Math.min(ms, 10_000))) {
    while ((await start.state()) === "unverified") {
      const left = deadline - performance.now();
      if (left <= 0) {
        throw new Error(`Launcher PID ${start.pid} is still starting.`);
      }
      await delay(Math.min(left, DEFAULT_RESTART_HEALTH_DELAY_MS));
    }
  }
}
