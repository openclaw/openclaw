import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { readRegularFile } from "../infra/fs-safe.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { hasNodeErrorCode } from "../infra/path-guards.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { createSystemPackageOwnershipInspection } from "../infra/update-system-package-ownership.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { splitShellArgs } from "../utils/shell-argv.js";

/**
 * The installer's `openclaw` wrapper for a checkout: retired after a switch to a package,
 * or pointed at the launcher beside `replacementRoot` (the release link) once a Git install runs
 * from releases. `previousRoot` is the checkout the installer wrote the wrapper for; a wrapper an
 * earlier Git update pointed at this installation's launcher is recognized too.
 */
export async function retireStandaloneGitWrapper(params: {
  previousRoot: string;
  replacementRoot?: string;
  platform?: NodeJS.Platform;
  searchDirs?: readonly string[];
  assertCurrent?: () => void;
}): Promise<{ error?: string }> {
  const platform = params.platform ?? process.platform;
  const wrapperName = platform === "win32" ? "openclaw.cmd" : "openclaw";
  const searchDirs = params.searchDirs ?? [
    path.join(os.homedir(), ".local", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  const pathApi = platform === "win32" ? path.win32 : path;
  // A previously stuck wrapper still names the original checkout, not the release worktree
  // recorded by its next update. Keep both spellings, including linked-checkout wrappers.
  const checkoutRoot = (
    await fs.stat(path.join(params.previousRoot, ".git")).catch(() => null)
  )?.isFile()
    ? await resolveGitReleaseCheckout(
        params.previousRoot,
        params.previousRoot,
        UPDATE_RUNNER_TIMEOUT_MS,
      )
    : params.previousRoot;
  const expectedEntries = [
    pathApi.join(params.previousRoot, "dist", "entry.js"),
    pathApi.join(checkoutRoot, "dist", "entry.js"),
    pathApi.join(resolveGitReleasePrefix(), GIT_RELEASE_LAUNCHER),
  ];
  const seen = new Set<string>();

  for (const directory of searchDirs) {
    if (!directory) {
      continue;
    }
    const wrapperPath = path.resolve(directory, wrapperName);
    if (seen.has(wrapperPath)) {
      continue;
    }
    seen.add(wrapperPath);

    let stat;
    try {
      stat = await fs.lstat(wrapperPath, { bigint: true });
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT")) {
        continue;
      }
      return { error: `Could not inspect ${wrapperPath}: ${String(error)}` };
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 4096n ||
      (platform !== "win32" && (stat.mode & 0o111n) === 0n)
    ) {
      continue;
    }

    let contents: string;
    try {
      contents = await fs.readFile(wrapperPath, "utf8");
    } catch (error) {
      return { error: `Could not inspect ${wrapperPath}: ${String(error)}` };
    }
    const lines = contents.trimEnd().split(/\r?\n/u);
    // The installer's two-line wrapper, or the one an earlier update wrote (see below). install.ps1
    // wrote `dist\\entry.js` (a literal double backslash) before this fix; Windows resolves that and
    // differently-cased spellings to the same file.
    const windowsEntry =
      platform === "win32" &&
      ((lines.length === 2 && lines[0] === "@echo off") ||
        (lines.length === 5 &&
          lines[0] === "@goto run" &&
          /^@rem x*$/u.test(lines[1] ?? "") &&
          lines[2] === WINDOWS_WRAPPER_EXIT &&
          lines[3] === ":run"))
        ? /^@?node "(?<entry>[^"]+)" %\*$/u.exec(lines.at(-1) ?? "")?.groups?.entry
        : undefined;
    const sameWindowsPath = (left: string, right: string) =>
      path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase();
    const matchesWindows =
      windowsEntry !== undefined &&
      expectedEntries.some((entry) => sameWindowsPath(windowsEntry, entry));
    const execArgs =
      platform === "win32" || lines.length !== 3 ? null : splitShellArgs(lines[2] ?? "");
    const matchesPosix =
      platform !== "win32" &&
      lines[0] === "#!/usr/bin/env bash" &&
      lines[1] === "set -euo pipefail" &&
      execArgs?.length === 4 &&
      execArgs[0] === "exec" &&
      expectedEntries.includes(execArgs[2] ?? "") &&
      execArgs[3] === "$@";
    if (!matchesWindows && !matchesPosix) {
      continue;
    }
    await createSystemPackageOwnershipInspection(UPDATE_RUNNER_TIMEOUT_MS).assertEntryUnowned(
      wrapperPath,
    );
    try {
      // Filesystem and pkg reads can outlive this wrapper or the update's authority.
      const currentFile = await readRegularFile({ filePath: wrapperPath, maxBytes: 4096 });
      const current = await fs.lstat(wrapperPath, { bigint: true });
      if (
        !current.isFile() ||
        !sameFileIdentity(stat, currentFile.exactIdentity) ||
        !sameFileIdentity(currentFile.exactIdentity, current) ||
        currentFile.buffer.toString("utf8") !== contents
      ) {
        throw new Error(
          "The installer command was not changed because its file no longer matches the inspected file. Run `openclaw update` again to retry.",
        );
      }
    } catch (error) {
      return { error: `Could not retire ${wrapperPath}: ${String(error)}` };
    }
    // Ownership refusals must remain errors, never optional filesystem warnings.
    params.assertCurrent?.();
    try {
      if (params.replacementRoot) {
        // The installer's formats, which its wrapper checks (`install.sh`, `install.ps1`) also
        // recognize with the launcher entry. The launcher selects a pending release and counts a
        // foreground Gateway start.
        const entry = pathApi.join(pathApi.dirname(params.replacementRoot), GIT_RELEASE_LAUNCHER);
        if (
          windowsEntry !== undefined
            ? lines.length === 5 && sameWindowsPath(windowsEntry, entry)
            : execArgs?.[2] === entry
        ) {
          // Already this release's launcher; rewriting would only grow the padding below.
          continue;
        }
        // cmd.exe rereads a running batch file at its saved byte offset, and `openclaw update` usually
        // runs through this wrapper: once it returns, cmd resumes in the new file at the old file's
        // length. The padded comment ends exactly there, so cmd runs the exit line (keeping the
        // update's exit code) instead of the middle of the new command.
        const head = "@goto run\r\n@rem ";
        const pad = "x".repeat(Math.max(0, Buffer.byteLength(contents) - head.length - 2));
        const next =
          platform === "win32"
            ? `${head}${pad}\r\n${WINDOWS_WRAPPER_EXIT}\r\n:run\r\n@node "${entry}" %*\r\n`
            : `${lines[0]}\n${lines[1]}\nexec ${shellQuote(execArgs![1]!)} ${shellQuote(entry)} "$@"\n`;
        const temporary = `${wrapperPath}.${process.pid}.tmp`;
        await fs.writeFile(temporary, next, { mode: 0o755 });
        await fs.rename(temporary, wrapperPath);
      } else {
        await fs.unlink(wrapperPath);
      }
    } catch (error) {
      return {
        error: `Could not ${params.replacementRoot ? "update" : "retire"} ${wrapperPath}: ${String(error)}`,
      };
    }
  }
  return {};
}

const WINDOWS_WRAPPER_EXIT = "@exit /b %errorlevel%";

/** Bash `printf %q` style quoting, as the installer writes the wrapper. */
const shellQuote = (value: string) => value.replace(/[^\w@%+=:,./-]/gu, "\\$&");

/** The checkout a release is a worktree of. */
export async function resolveGitReleaseCheckout(
  release: string,
  fallback: string,
  timeoutMs: number,
) {
  const res = await runCommandWithTimeout(
    ["git", "-C", release, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs },
  ).catch(() => null);
  const commonDir = res?.code === 0 ? res.stdout.trim() : "";
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : fallback;
}
