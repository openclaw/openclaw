import fs from "node:fs";
import nodePath from "node:path";
import { runGit } from "../agents/worktrees/git.js";

const SESSION_SCRATCH_ROOT_PATH = ".openclaw/tmp";

const SPELLING_SCAN_LIMIT = 10_000;

type EntryScan = "found" | "none" | "unknown";

function scanEntries(
  directory: string,
  limit: number,
  matches: (entry: fs.Dirent) => boolean,
): EntryScan {
  let folder: fs.Dir | undefined;
  try {
    folder = fs.opendirSync(directory);
    for (let count = 0; count < limit; count++) {
      const entry = folder.readSync();
      if (!entry) {
        return "none";
      }
      if (matches(entry)) {
        return "found";
      }
    }
    return "unknown";
  } catch {
    return "none";
  } finally {
    folder?.closeSync();
  }
}

function isFolder(path: string): boolean {
  try {
    return fs.lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function foldsCase(root: string): Promise<boolean> {
  const { code, stdout } = await runGit(
    root,
    ["config", "--type=bool", "--get", "core.ignoreCase"],
    { env: { GIT_CONFIG: undefined } },
  );
  return code === 0 ? stdout.trim() === "true" : code !== 1;
}

function foldGitAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function hasCaseVariant(root: string, owned: string): boolean {
  const target = realPath(nodePath.join(root, owned));
  const below = (directory: string, [segment = "", ...rest]: string[]): boolean =>
    scanEntries(
      directory,
      SPELLING_SCAN_LIMIT,
      (entry) =>
        foldGitAsciiCase(entry.name) === segment &&
        isFolder(nodePath.join(directory, entry.name)) &&
        (rest.length > 0
          ? below(nodePath.join(directory, entry.name), rest)
          : realPath(nodePath.join(directory, entry.name)) !== target),
    ) !== "none";
  return below(root, foldGitAsciiCase(owned).split("/"));
}

function holdsEntries(root: string, owned: string): boolean {
  let path = root;
  for (const segment of owned.split("/")) {
    path = nodePath.join(path, segment);
    if (!isFolder(path)) {
      return false;
    }
  }
  return scanEntries(path, 1, () => true) === "found";
}

function realPath(path: string): string | undefined {
  try {
    return fs.realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function runtimeRoots(root: string, cwd: string): string[] {
  const owned: string[] = [SESSION_SCRATCH_ROOT_PATH];
  const checkout = realPath(root);
  const session = checkout && realPath(cwd);
  const subfolder = checkout && session && nodePath.relative(checkout, session);
  if (
    subfolder &&
    subfolder !== ".." &&
    !subfolder.startsWith(`..${nodePath.sep}`) &&
    !nodePath.isAbsolute(subfolder)
  ) {
    const base = subfolder.split(nodePath.sep).join("/");
    owned.push(`${base}/${SESSION_SCRATCH_ROOT_PATH}`);
  }
  return owned;
}

function escapeGlob(path: string): string {
  return path.replace(/[*?[\]\\]/g, "\\$&");
}

export async function untrackedListing(
  root: string,
  cwd: string,
): Promise<{ args: string[]; prunes: boolean }> {
  const args = ["ls-files", "-z", "--others", "--exclude-standard"];
  const populated = runtimeRoots(root, cwd).filter((owned) => holdsEntries(root, owned));
  const folds = populated.length > 0 && (await foldsCase(root));
  const pruned = populated.filter((owned) => !folds || !hasCaseVariant(root, owned));
  for (const owned of pruned) {
    args.push("--exclude", `/${escapeGlob(owned)}/`);
  }
  return { args, prunes: pruned.length > 0 };
}
