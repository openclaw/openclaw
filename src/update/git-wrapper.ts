import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { isMissingPathError } from "../infra/errno.js";
import { readRegularFile } from "../infra/fs-safe.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { createSystemPackageOwnershipInspection } from "../infra/update-system-package-ownership.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { splitShellArgs } from "../utils/shell-argv.js";

export function parseStandaloneGitWrapper(contents: string) {
  const lines = contents.trimEnd().split(/\r?\n/u);
  const args = lines.length === 3 ? splitShellArgs(lines[2] ?? "") : null;
  const [, node, entry] = args ?? [];
  if (
    lines[0] !== "#!/usr/bin/env bash" ||
    lines[1] !== "set -euo pipefail" ||
    args?.length !== 4 ||
    args[0] !== "exec" ||
    args[3] !== "$@" ||
    !node ||
    !entry
  ) {
    return undefined;
  }
  return { node, entry };
}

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
  const { previousRoot, replacementRoot } = params;
  const git = await fs.stat(path.join(previousRoot, ".git")).catch(() => null);
  const checkoutRoot = git?.isFile()
    ? await resolveGitReleaseCheckout(previousRoot, previousRoot, UPDATE_RUNNER_TIMEOUT_MS)
    : previousRoot;
  const launcher = pathApi.join(
    replacementRoot ? pathApi.dirname(replacementRoot) : resolveGitReleasePrefix(),
    GIT_RELEASE_LAUNCHER,
  );
  const expectedEntries = [
    pathApi.join(previousRoot, "dist", "entry.js"),
    pathApi.join(checkoutRoot, "dist", "entry.js"),
    launcher,
  ];
  const wrapperPaths = new Set(
    searchDirs.filter(Boolean).map((directory) => path.resolve(directory, wrapperName)),
  );

  for (const wrapperPath of wrapperPaths) {
    let stat;
    let contents: string;
    try {
      stat = await fs.lstat(wrapperPath, { bigint: true });
      if (
        !stat.isFile() ||
        stat.size > 4096n ||
        (platform !== "win32" && (stat.mode & 0o111n) === 0n)
      ) {
        continue;
      }
      contents = await fs.readFile(wrapperPath, "utf8");
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      return { error: `Could not inspect ${wrapperPath}: ${String(error)}` };
    }
    const lines = contents.trimEnd().split(/\r?\n/u);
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
    const wrapper = platform === "win32" ? undefined : parseStandaloneGitWrapper(contents);
    const matchesPosix = wrapper && expectedEntries.includes(wrapper.entry);
    if (!matchesWindows && !matchesPosix) {
      continue;
    }
    await createSystemPackageOwnershipInspection(UPDATE_RUNNER_TIMEOUT_MS).assertEntryUnowned(
      wrapperPath,
    );
    try {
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
    params.assertCurrent?.();
    try {
      if (replacementRoot) {
        if (
          windowsEntry !== undefined
            ? lines.length === 5 && sameWindowsPath(windowsEntry, launcher)
            : wrapper?.entry === launcher
        ) {
          continue;
        }
        const head = "@goto run\r\n@rem ";
        const pad = "x".repeat(Math.max(0, Buffer.byteLength(contents) - head.length - 2));
        const next =
          platform === "win32"
            ? `${head}${pad}\r\n${WINDOWS_WRAPPER_EXIT}\r\n:run\r\n@node "${launcher}" %*\r\n`
            : `${lines[0]}\n${lines[1]}\nexec ${shellQuote(wrapper!.node)} ${shellQuote(launcher)} "$@"\n`;
        const temporary = `${wrapperPath}.${process.pid}.tmp`;
        await fs.writeFile(temporary, next, { mode: 0o755 });
        await fs.rename(temporary, wrapperPath);
      } else {
        await fs.unlink(wrapperPath);
      }
    } catch (error) {
      return {
        error: `Could not ${replacementRoot ? "update" : "retire"} ${wrapperPath}: ${String(error)}`,
      };
    }
  }
  return {};
}

const WINDOWS_WRAPPER_EXIT = "@exit /b %errorlevel%";

export const shellQuote = (value: string) => value.replace(/[^\w@%+=:,./-]/gu, "\\$&");

export async function readGitCommonDir(root: string, timeoutMs: number) {
  const argv = ["git", "-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"];
  const result = await runCommandWithTimeout(argv, { timeoutMs });
  return result.code === 0 ? result.stdout.trim() : undefined;
}

export async function resolveGitReleaseCheckout(dir: string, fallback: string, timeoutMs: number) {
  const commonDir = (await readGitCommonDir(dir, timeoutMs).catch(() => "")) ?? "";
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : fallback;
}
