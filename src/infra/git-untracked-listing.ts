import fs from "node:fs";
import nodePath from "node:path";
import { runGit } from "../agents/worktrees/git.js";

const SESSION_SCRATCH_ROOT_PATH = ".openclaw/tmp";

// Entries read from one folder while looking for another spelling of a name; past this
// the answer is unknown and the root is left to Git.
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

// Git matches an exclude pattern exactly unless core.ignoreCase is set. Then it folds case,
// so a pattern would also prune a path that differs from the runtime root only in spelling.
// Git exits with 1 when the setting is absent; any other failed read counts as folding.
// The setting is read as the listing reads it: GIT_CONFIG is honoured by git config alone.
async function foldsCase(root: string): Promise<boolean> {
  const { code, stdout } = await runGit(
    root,
    ["config", "--type=bool", "--get", "core.ignoreCase"],
    { env: { GIT_CONFIG: undefined } },
  );
  return code === 0 ? stdout.trim() === "true" : code !== 1;
}

// Git folds case for the whole pattern, so another folder is pruned only when every level
// of its path spells the root's path alike and it is not the root itself.
function hasCaseVariant(root: string, owned: string): boolean {
  const target = realPath(nodePath.join(root, owned));
  const below = (directory: string, [segment = "", ...rest]: string[]): boolean =>
    scanEntries(
      directory,
      SPELLING_SCAN_LIMIT,
      (entry) =>
        entry.name.toLowerCase() === segment.toLowerCase() &&
        isFolder(nodePath.join(directory, entry.name)) &&
        (rest.length > 0
          ? below(nodePath.join(directory, entry.name), rest)
          : realPath(nodePath.join(directory, entry.name)) !== target),
    ) !== "none";
  return below(root, owned.split("/"));
}

// Whether Git could list anything under a runtime root: a folder of this checkout with at
// least one entry. A parent that is a symbolic link is left alone, because Git lists the
// link itself and nothing below it.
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

// Git anchors the patterns at the checkout root, so the scratch of a session opened
// below it is named from there.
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

// Git reads an exclude pattern as a glob, so the glob characters of a session folder's name
// are escaped; the checkout's own runtime roots have none.
function escapeGlob(path: string): string {
  return path.replace(/[*?[\]\\]/g, "\\$&");
}

// `cwd` is the session's folder; `root` is the top of its checkout.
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
