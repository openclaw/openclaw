import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { runGit } from "../agents/worktrees/git.js";
import { createGitCommandError, normalizeGitPathForFilesystem } from "../infra/git-exec.js";
import type { GitCheckoutComparison, GitCheckoutLocation } from "../infra/git-read-operations.js";
import { readGitMetadataDirectories } from "../infra/git-root.js";
import { hasGitWorkerContext } from "../infra/git-worker-context.js";
import {
  captureGitCheckoutDiscovery,
  type GitCheckoutDiscovery,
} from "../infra/git-worker-contract.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

function physicalPath(value: string) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return undefined;
  }
}

function discoveryCeilings(value: string | undefined) {
  if (!value) {
    return undefined;
  }
  const ceilings = new Set<string>();
  let resolveLinks = true;
  for (const entry of value.split(path.delimiter)) {
    if (!entry) {
      resolveLinks = false;
    } else if (path.isAbsolute(entry)) {
      const ceiling = resolveLinks ? physicalPath(entry) : path.resolve(entry);
      if (ceiling) {
        ceilings.add(ceiling);
      }
    }
  }
  return ceilings;
}

function allowsCrossFilesystemDiscovery(value = "") {
  if (!value) {
    return false;
  }
  if (/^(?:true|yes|on)$/i.test(value)) {
    return true;
  }
  const match = /^[ \t\n\v\f\r]*([+-]?)(0x[\da-f]+|0[0-7]*|[1-9]\d*)([kmg]?)$/i.exec(value);
  if (!match) {
    return false;
  }
  const [, sign, digits = "", suffix = ""] = match;
  const base = /^0[0-7]/.test(digits) ? 8 : 0;
  const multiplier = 1024 ** ["", "k", "m", "g"].indexOf(suffix.toLowerCase());
  const magnitude = Number.parseInt(digits, base) * multiplier;
  return magnitude > 0 && magnitude <= (sign === "-" ? 2 ** 31 : 2 ** 31 - 1);
}

function resolveCheckoutLocation(
  { cwd, workspaceRoot }: GitCheckoutLocation,
  realpath = physicalPath,
) {
  const directory = realpath(cwd);
  if (!directory) {
    return undefined;
  }
  if (workspaceRoot === undefined) {
    return { directory };
  }
  const limit = workspaceRoot === cwd ? directory : realpath(workspaceRoot);
  return limit && isPathInside(limit, directory) ? { directory, limit } : undefined;
}

export function findSessionGitRoot(cwd: string, workspaceRoot?: string) {
  return findSessionGitMarker({ cwd, workspaceRoot })?.root;
}

function findSessionGitMarker(input: GitCheckoutLocation) {
  const location = resolveCheckoutLocation(input, fs.realpathSync.native);
  if (!location) {
    return undefined;
  }
  const root = findGitMarker(location.directory, undefined, location.limit);
  return root ? { ...location, root } : undefined;
}

export function readSessionGitDiffMetadata(
  input: GitCheckoutLocation & { checkWorkspaceGitDir?: boolean },
) {
  const marker = findSessionGitMarker(input);
  if (!marker || path.dirname(marker.root).includes(path.delimiter)) {
    return undefined;
  }
  const { directory, limit, root } = marker;
  const directories = readGitMetadataDirectories(root);
  if (!directories) {
    return undefined;
  }
  return {
    ...directories,
    workspaceGitDir:
      input.checkWorkspaceGitDir && limit && root !== limit
        ? (readWorkspaceGitDir(directory, limit) ?? null)
        : undefined,
  };
}

function readWorkspaceGitDir(
  directory: string,
  workspace: string,
  discovery?: GitCheckoutDiscovery,
) {
  const marker = findGitMarker(directory, discovery, workspace, "workspace");
  return marker && readGitMetadataDirectories(marker)?.gitDir;
}

function findGitMarker(
  directory: string,
  discovery?: GitCheckoutDiscovery,
  worktreeRoot?: string,
  search: "nearest" | "workspace" = "nearest",
): string | undefined {
  const ceilings = discoveryCeilings(discovery?.ceilings);
  const crossDevices = allowsCrossFilesystemDiscovery(discovery?.acrossFilesystem);
  let device: number | undefined;
  let current = directory;
  for (;;) {
    if (
      (search === "nearest" || current === worktreeRoot) &&
      fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (current === worktreeRoot || parent === current || ceilings?.has(parent)) {
      return undefined;
    }
    if (!crossDevices) {
      device ??= fs.statSync(current).dev;
      if (fs.statSync(parent).dev !== device) {
        return undefined;
      }
    }
    current = parent;
  }
}

export function runSessionGitDiscovery(
  root: string,
  args: string[],
  options: Parameters<typeof runGit>[2] = {},
) {
  return runGit(root, ["-c", "safe.bareRepository=explicit", ...args], {
    ...options,
    env: {
      ...(!hasGitWorkerContext() && { GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT }),
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_CEILING_DIRECTORIES: path.dirname(root),
      ...options.env,
    },
  });
}

async function probeSessionCheckout(
  directory: string,
  marker?: string,
  allowMetadataOverride = false,
) {
  const markerArgs =
    marker && allowMetadataOverride
      ? ["--resolve-git-dir", path.join(marker, ".git")]
      : ["--absolute-git-dir"];
  const result = await runSessionGitDiscovery(
    directory,
    [
      "rev-parse",
      "--show-object-format",
      ...(marker ? ["--is-inside-work-tree", "--show-cdup", ...markerArgs] : ["--show-toplevel"]),
      "--verify",
      "--quiet",
      "HEAD",
    ],
    marker
      ? { env: { GIT_CEILING_DIRECTORIES: path.dirname(marker) } }
      : { env: { GIT_IMPLICIT_WORK_TREE: "0" } },
  );
  if (result.termination !== "exit") {
    throw createGitCommandError("git rev-parse", result);
  }
  if (result.code !== 0 && result.code !== 1) {
    return { missingWorktree: Boolean(result.stdout) };
  }
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  const objectFormat = lines.shift();
  const head = result.code === 0 ? lines.pop() : undefined;
  if (marker) {
    const inside = lines.shift();
    if (inside === "false") {
      return { outsideWorktree: true };
    }
    if (inside !== "true" || lines.shift() !== "") {
      return undefined;
    }
  }
  const selected = physicalPath(normalizeGitPathForFilesystem(lines.join("\n")));
  if (!selected || (marker && selected !== readGitMetadataDirectories(marker)?.gitDir)) {
    return undefined;
  }
  return {
    checkout: {
      root: marker ? directory : selected,
      gitDir: marker && !allowMetadataOverride ? selected : undefined,
      head,
      objectFormat,
    },
  };
}

let warnedMissingWorktree = false;

export async function readSessionGitCheckout(
  input: GitCheckoutComparison,
  discovery = captureGitCheckoutDiscovery(process.env),
) {
  const location = resolveCheckoutLocation(input);
  if (!location) {
    return undefined;
  }
  const { directory, limit } = location;
  const explicit = discovery.hasGitDir ? await probeSessionCheckout(directory) : undefined;
  const bound = explicit?.checkout;
  if (
    bound &&
    (!isPathInside(bound.root, directory) || (limit && !isPathInside(limit, bound.root)))
  ) {
    return undefined;
  }
  const marker = findGitMarker(directory, discovery, bound?.root ?? limit);
  const ownsBase = async (checkout: NonNullable<typeof bound>, workspace: string) => {
    if (checkout.gitDir) {
      return (
        marker === workspace ||
        checkout.gitDir === readWorkspaceGitDir(directory, workspace, discovery)
      );
    }
    if (marker !== workspace && !findGitMarker(directory, discovery, workspace, "workspace")) {
      return false;
    }
    return Boolean((await probeSessionCheckout(checkout.root, workspace))?.checkout);
  };
  const selected = async (checkout: typeof bound) =>
    checkout && {
      ...checkout,
      baseCommit:
        input.baseCommit && limit && !(await ownsBase(checkout, limit))
          ? undefined
          : input.baseCommit,
    };
  if (marker) {
    if (bound && marker !== bound.root) {
      return undefined;
    }
    const allowMetadataOverride = discovery.hasGitDir && marker === (bound?.root ?? directory);
    const marked = await probeSessionCheckout(marker, marker, allowMetadataOverride);
    if (!marked?.outsideWorktree || discovery.hasGitDir) {
      return selected(marked?.checkout);
    }
    const nested = (await probeSessionCheckout(marker))?.checkout;
    if (!nested || !isPathInside(marker, nested.root) || !isPathInside(nested.root, directory)) {
      return undefined;
    }
    return selected((await probeSessionCheckout(nested.root, marker))?.checkout);
  }
  if (explicit?.missingWorktree && !warnedMissingWorktree) {
    warnedMissingWorktree = true;
    createSubsystemLogger("git/checkout").warn(
      "Git couldn’t identify the session’s worktree from GIT_DIR. Set GIT_WORK_TREE or the repository’s core.worktree to the worktree root that contains the session folder.",
    );
  }
  return selected(bound);
}
