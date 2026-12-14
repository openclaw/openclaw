import fs from "node:fs/promises";
import path from "node:path";
import { gitReleaseSlot } from "../infra/git-release-paths.js";
import {
  packageReleaseLinkTarget,
  switchPackageReleaseLink,
} from "../infra/package-release-slot.js";
import { stageReleaseService } from "./convert-service.js";
import { writeLauncher } from "./launcher.js";
import type { ServingRelease } from "./serving-release.js";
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
  const slot = gitReleaseSlot(prefix);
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

export async function followCanonicalSlot(
  prefix: string,
  { slot, capture }: NonNullable<ServingRelease["selection"]>,
) {
  await switchPackageReleaseLink({
    slot,
    expected: capture,
    target: packageReleaseLinkTarget(slot, gitReleaseSlot(prefix)),
    assertCurrent: () => {},
  });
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
