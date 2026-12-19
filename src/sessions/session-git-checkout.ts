import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { runGit } from "../agents/worktrees/git.js";
import { normalizeGitPathForFilesystem } from "../infra/git-exec.js";
import { readGitMetadataDirectories } from "../infra/git-root.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

export function findSessionGitRoot(directory: string): string | undefined {
  for (let current = directory; ; current = path.dirname(current)) {
    if (fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })) {
      return current;
    }
    if (path.dirname(current) === current) {
      return undefined;
    }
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
  hasGitDir = Boolean(process.env.GIT_DIR),
) {
  try {
    const directory = fs.realpathSync.native(cwd);
    const marker = findSessionGitRoot(directory);
    if (!marker && !hasGitDir) {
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
    if (result.termination !== "exit" || (result.code !== 0 && result.code !== 1)) {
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
    const selected = fs.realpathSync.native(normalizeGitPathForFilesystem(lines.join("\n")));
    if (
      marker
        ? selected !== readGitMetadataDirectories(marker)?.gitDir
        : !isPathInside(selected, directory)
    ) {
      return undefined;
    }
    return { root: marker ?? selected, head, objectFormat };
  } catch {
    return undefined;
  }
}
