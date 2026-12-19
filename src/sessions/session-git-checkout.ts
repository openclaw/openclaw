import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { runGit } from "../agents/worktrees/git.js";
import { createGitCommandError, normalizeGitPathForFilesystem } from "../infra/git-exec.js";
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

export function findSessionGitRoot(
  directory: string,
  discovery?: GitCheckoutDiscovery,
): string | undefined {
  const ceilings = discoveryCeilings(discovery?.ceilings);
  const crossDevices = /^(?:true|yes|on|1)$/i.test(discovery?.acrossFilesystem ?? "");
  let device: number | undefined;
  let current = directory;
  for (;;) {
    if (fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current || ceilings?.has(parent)) {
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

let warnedMissingWorktree = false;

export async function readSessionGitCheckout(
  cwd: string,
  discovery = captureGitCheckoutDiscovery(process.env),
) {
  const directory = physicalPath(cwd);
  if (!directory) {
    return undefined;
  }
  const marker = findSessionGitRoot(directory, discovery);
  if (!marker && !discovery.hasGitDir) {
    return undefined;
  }
  const result = await runSessionGitDiscovery(
    marker ?? directory,
    [
      "rev-parse",
      "--show-object-format",
      ...(marker
        ? ["--path-format=relative", "--show-toplevel", "--absolute-git-dir"]
        : ["--show-toplevel"]),
      "--verify",
      "--quiet",
      "HEAD",
    ],
    marker ? {} : { env: { GIT_IMPLICIT_WORK_TREE: "0" } },
  );
  if (result.termination !== "exit") {
    throw createGitCommandError("git rev-parse", result);
  }
  if (result.code !== 0 && result.code !== 1) {
    if (!marker && result.stdout && !warnedMissingWorktree) {
      warnedMissingWorktree = true;
      createSubsystemLogger("git/checkout").warn(
        "Git couldn’t identify the session’s worktree from GIT_DIR. Set GIT_WORK_TREE or the repository’s core.worktree to the worktree root that contains the session folder.",
      );
    }
    return undefined;
  }
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  const objectFormat = lines.shift();
  const head = result.code === 0 ? lines.pop() : undefined;
  if (marker && lines.shift() !== "./") {
    return undefined;
  }
  const selected = physicalPath(normalizeGitPathForFilesystem(lines.join("\n")));
  if (!selected) {
    return undefined;
  }
  if (
    marker
      ? selected !== readGitMetadataDirectories(marker)?.gitDir
      : !isPathInside(selected, directory)
  ) {
    return undefined;
  }
  return { root: marker ?? selected, head, objectFormat };
}
