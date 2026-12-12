// The one publish step every release source shares: the serving release joins the resident
// launcher, whose next start switches to the pending trial.
import fs from "node:fs/promises";
import path from "node:path";
import { isReleaseLauncherPathEligible } from "../../release-launcher-forward.mjs";
import { ignoreMissingPath } from "../infra/errno.js";
import { readRegularFile, root as fsRoot } from "../infra/fs-safe.js";
import { stageReleaseService } from "./convert-service.js";
import { writeLauncher } from "./launcher.js";
import { switchLink } from "./store.js";

// A marker contains one absolute path; bound malformed input without narrowing long paths.
const FORWARDING_MARKER_MAX_BYTES = 128 * 1024;

/**
 * Attaches the serving release to the resident launcher once: the slot selects it, and its
 * service definition and entry points start the launcher. Returns the trial's rollback target.
 */
export async function attachLauncher(params: {
  prefix: string;
  runningRoot: string;
  /** Other admitted entry points that must keep reaching the serving installation. */
  forwardingRoots?: string[];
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
  const forwardingRoots = [
    ...new Set(
      await Promise.all(
        [runningRoot, ...(params.forwardingRoots ?? [])].map((root) => fs.realpath(root)),
      ),
    ),
  ];
  // Refuse another marker owner before changing the selected slot or service. Publication
  // repeats the same qualification because an external writer can race this preflight.
  await Promise.all(forwardingRoots.map((root) => resolveForwardingMarker(root, launcher, prefix)));
  const slot = path.join(prefix, "openclaw");
  if (!params.selected && (await fs.realpath(slot).catch(() => null)) !== runningRoot) {
    await switchLink(path.relative(prefix, runningRoot), prefix);
  }
  const releases = path.join(prefix, "releases") + path.sep;
  if (params.convertService !== false && !runningRoot.startsWith(releases)) {
    await stageReleaseService({ runningRoot, launcher, runtime: params.serviceRuntime, env, warn });
  }
  for (const root of forwardingRoots) {
    await markForwarding(root, launcher, prefix);
  }
  return { launcher, previous: params.selected ?? (await fs.readlink(slot)) };
}

/**
 * Leaves the marker `release-launcher-forward.mjs` reads, so entry points written for the
 * running tree (service definitions, PATH shims) start the launcher. Never inside a release.
 */
export async function markForwarding(runningRoot: string, launcher: string, prefix: string) {
  const marker = await resolveForwardingMarker(runningRoot, launcher, prefix);
  if (!marker) {
    return;
  }
  const owner = await fsRoot(path.dirname(marker));
  // Publish complete content exclusively. Keep the writer's publication/cleanup receipts
  // on failure; a later explicit retry can recognize an already-complete owned marker.
  await owner.create(path.basename(marker), `${launcher}\n`, {
    atomic: true,
    mkdir: false,
    mode: 0o666 & ~process.umask(),
    durable: false,
  });
}

async function resolveForwardingMarker(runningRoot: string, launcher: string, prefix: string) {
  const canonicalRoot = await fs.realpath(runningRoot);
  const canonicalPrefix = await fs.realpath(prefix);
  if (canonicalRoot.startsWith(path.join(canonicalPrefix, "releases") + path.sep)) {
    return;
  }
  const matchesExisting = async (marker: string) => {
    let cause: unknown;
    try {
      const existing = await readRegularFile({
        filePath: marker,
        maxBytes: FORWARDING_MARKER_MAX_BYTES,
      }).catch(ignoreMissingPath);
      if (!existing) {
        return false;
      }
      const current = existing.buffer.toString("utf8").trim();
      const canonical = path.isAbsolute(current) ? await fs.realpath(current) : undefined;
      if (
        canonical !== undefined &&
        canonical === (await fs.realpath(launcher)) &&
        isReleaseLauncherPathEligible(current, canonical)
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
  const rootMarker = path.join(canonicalRoot, ".openclaw-launcher");
  if (await matchesExisting(rootMarker)) {
    return;
  }
  // Main checkouts keep new markers inside `.git`; linked worktrees and packages do not.
  const gitDir = await fs.stat(path.join(canonicalRoot, ".git")).catch(ignoreMissingPath);
  const marker = gitDir?.isDirectory()
    ? path.join(canonicalRoot, ".git", "openclaw-launcher")
    : rootMarker;
  if (marker !== rootMarker && (await matchesExisting(marker))) {
    return;
  }
  return marker;
}
