import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { gitReleaseSlot } from "../infra/git-release-paths.js";
import { stageReleaseService } from "./convert-service.js";
import { writeLauncher } from "./launcher.js";
import type { ServingRelease } from "./serving-release.js";
import { switchLink } from "./store.js";

export async function attachLauncher(params: {
  prefix: string;
  runningRoot: string;
  selected?: ServingRelease["selection"];
  convertService?: boolean;
  serviceRuntime?: string;
  env: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): Promise<{ launcher: string; previous: string }> {
  const { prefix, runningRoot, selected, env, warn = console.warn } = params;
  const slot = gitReleaseSlot(prefix);
  if (selected?.legacy) {
    await fs.symlink(runningRoot, slot, "junction");
  }
  const launcher = await writeLauncher(prefix).catch(async (error: unknown) => {
    if (selected?.legacy) {
      await fs.unlink(slot);
    }
    throw error;
  });
  if (!selected && (await fs.realpath(slot).catch(() => null)) !== runningRoot) {
    await switchLink(path.relative(prefix, runningRoot), prefix);
  }
  const releases = path.join(prefix, "releases") + path.sep;
  if (params.convertService !== false && !runningRoot.startsWith(releases)) {
    await stageReleaseService({ runningRoot, launcher, runtime: params.serviceRuntime, env, warn });
  }
  await markForwarding(runningRoot, launcher, prefix);
  const previous = selected?.legacy
    ? runningRoot
    : (selected?.capture.target ?? (await fs.readlink(slot)));
  return { launcher, previous };
}

export async function markForwarding(runningRoot: string, launcher: string, prefix: string) {
  if (runningRoot.startsWith(path.join(prefix, "releases") + path.sep)) {
    return;
  }
  const gitDir = await fs.stat(path.join(runningRoot, ".git")).catch(() => null);
  const marker = gitDir?.isDirectory()
    ? path.join(runningRoot, ".git", "openclaw-launcher")
    : path.join(runningRoot, ".openclaw-launcher");
  if (gitDir) {
    const existing = await fs.readFile(marker, "utf8").catch((error: unknown) => {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw new Error(`Could not read checkout forwarding marker ${marker}: ${String(error)}`, {
          cause: error,
        });
      }
      return "";
    });
    const selected = existing.trim();
    if (
      selected &&
      path.isAbsolute(selected) &&
      selected !== launcher &&
      (
        await fs.stat(selected).catch((error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          return null;
        })
      )?.isFile()
    ) {
      throw new Error(
        `The checkout marker ${marker} points to another launcher. Use the checkout for this installation or reinstall it before updating.`,
      );
    }
  }
  await fs.writeFile(marker, `${launcher}\n`);
}
