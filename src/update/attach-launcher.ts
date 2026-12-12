// The one publish step every release source shares: the serving release joins the resident
// launcher, whose next start switches to the pending trial.
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { stageReleaseService } from "./convert-service.js";
import { writeLauncher } from "./launcher.js";
import { switchLink } from "./store.js";

/**
 * Attaches the serving release to the resident launcher once: the slot selects it, and its
 * service definition and entry points start the launcher. Returns the trial's rollback target.
 */
export async function attachLauncher(params: {
  prefix: string;
  runningRoot: string;
  /** The slot's current selection, when one already serves. */
  selected?: string;
  /** Git checkouts keep their service; package and app releases convert it once. */
  convertService?: boolean;
  /** Executable the converted service runs; defaults to the one it runs now. */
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

/**
 * Leaves the marker `release-launcher-forward.mjs` reads, so entry points written for the
 * running tree (service definitions, PATH shims) start the launcher. Never inside a release.
 */
export async function markForwarding(runningRoot: string, launcher: string, prefix: string) {
  if (runningRoot.startsWith(path.join(prefix, "releases") + path.sep)) {
    return;
  }
  const matchesExisting = async (marker: string) => {
    const existing = await fs.lstat(marker).catch(ignoreMissingPath);
    if (!existing) {
      return false;
    }
    let cause: unknown;
    try {
      if (!existing.isFile()) {
        throw new Error("Forwarding marker is not a regular file");
      }
      const current = (await fs.readFile(marker, "utf8")).trim();
      if (
        path.isAbsolute(current) &&
        (await fs.realpath(current)) === (await fs.realpath(launcher))
      ) {
        return true;
      }
    } catch (error) {
      cause = error;
    }
    throw new Error(
      `The existing forwarding marker at ${marker} conflicts with this launcher and was preserved. Review that marker before retrying the update.`,
      { cause },
    );
  };
  // The forwarder reads the root marker first. Never overwrite another owner or rewrite
  // a matching marker (which may be tracked or name this launcher through a path alias).
  const rootMarker = path.join(runningRoot, ".openclaw-launcher");
  if (await matchesExisting(rootMarker)) {
    return;
  }
  // Main checkouts keep new markers inside `.git`; linked worktrees and packages do not.
  const gitDir = await fs.stat(path.join(runningRoot, ".git")).catch(ignoreMissingPath);
  const marker = gitDir?.isDirectory()
    ? path.join(runningRoot, ".git", "openclaw-launcher")
    : rootMarker;
  if (marker !== rootMarker && (await matchesExisting(marker))) {
    return;
  }
  try {
    await fs.writeFile(marker, `${launcher}\n`, { flag: "wx" });
  } catch (error) {
    if (!hasErrnoCode(error, "EEXIST") || !(await matchesExisting(marker))) {
      throw error;
    }
  }
}
