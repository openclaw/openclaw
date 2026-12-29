import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { isGatewayServiceEnv } from "../daemon/constants.js";
import { macosAppCliDispatch } from "../daemon/macos-app-cli.js";
import { appCliSearchDirs, pendingCliExclusions } from "../daemon/service-path-policy.js";
import { resolveServiceTmpDir } from "../daemon/service-tmp-dir.js";
import { shellEscape } from "../shared/shell-quote.js";
import { resolveBrewPathDirs } from "./brew.js";
import { isTruthyEnvValue } from "./env.js";
import { resolveExecutableFromPathEnv } from "./executable-path.js";
import { readInstallOwnerSync } from "./install-owner.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import { canAccessSync, realpathExistingAncestorSync } from "./path-existence.js";
import { isPathInside, safeStatSync } from "./path-guards.js";
import { registerProcessExitCleanup } from "./process-exit-cleanup.js";
import { tryProcessCwd } from "./safe-cwd.js";

export function resolveDefaultNpmInstallPrefix(): string {
  const stateDir =
    process.platform !== "win32" && process.getuid?.() === 0
      ? "/var/lib/openclaw"
      : path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "tools", "node", "npm");
}

function isKnownPathDir(existingPathParts: ReadonlySet<string>, dirPath: string): boolean {
  return existingPathParts.has(dirPath) || safeStatSync(dirPath)?.isDirectory() === true;
}

function isFilesystemRoot(dirPath: string): boolean {
  return path.dirname(dirPath) === dirPath;
}

function normalizeTrustedPackageManagerRoot(params: {
  value: string | undefined;
  cwd: string | undefined;
  homeDir: string;
}): string | undefined {
  const trimmed = params.value?.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  const normalized = path.normalize(trimmed);
  if (normalized === "/proc" || normalized.startsWith(`/proc${path.sep}`)) {
    return undefined;
  }
  if (!params.cwd) {
    return normalized;
  }

  const cwd = path.resolve(params.cwd);
  const homeDir = path.resolve(params.homeDir);
  if (cwd === homeDir || isFilesystemRoot(cwd)) {
    return normalized;
  }
  if (isPathInside(cwd, normalized)) {
    return undefined;
  }

  const realCandidate = realpathExistingAncestorSync(normalized);
  const realCwd = realpathExistingAncestorSync(cwd);
  const realHome = realpathExistingAncestorSync(homeDir);
  if (
    realCwd &&
    realCwd !== realHome &&
    !isFilesystemRoot(realCwd) &&
    realCandidate &&
    isPathInside(realCwd, realCandidate)
  ) {
    return undefined;
  }
  return normalized;
}

function resolveMiseDataDir(params: { homeDir: string; platform: NodeJS.Platform }): string {
  const miseDataDir = process.env.MISE_DATA_DIR;
  if (miseDataDir !== undefined) {
    return miseDataDir;
  }

  const xdgDataHome = process.env.XDG_DATA_HOME;
  if (xdgDataHome !== undefined) {
    return path.join(xdgDataHome, "mise");
  }
  if (params.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(params.homeDir, "AppData", "Local");
    return path.join(localAppData, "mise");
  }
  return path.join(params.homeDir, ".local", "share", "mise");
}

function isolateGatewayCli(
  existingPathParts: ReadonlySet<string>,
  root: string,
  bootstrap?: string,
) {
  try {
    const cwd = process.cwd();
    const anchor = (dir: string) => (path.isAbsolute(dir) ? dir : `${cwd}/${dir}`);
    const dirs = [...existingPathParts].map(anchor);
    const excluded = pendingCliExclusions(bootstrap);
    const search = appCliSearchDirs(dirs, excluded);
    const cli = resolveExecutableFromPathEnv("openclaw", search, process.env, { useCache: false });
    if (!cli && !excluded.size) {
      return undefined;
    }
    const configured = os.tmpdir();
    const tmp = path.isAbsolute(configured)
      ? configured
      : resolveServiceTmpDir(process.env, "darwin");
    if (!path.isAbsolute(tmp) || tmp.includes(path.delimiter)) {
      throw new Error("The temporary directory cannot be used on PATH.");
    }
    const directory = fs.mkdtempSync(path.join(tmp, "openclaw-cli-"));
    const shim = path.join(directory, "openclaw");
    const fallback = path.join(directory, "fallback");
    registerProcessExitCleanup(() => {
      fs.chmodSync(directory, 0o700);
      fs.rmSync(directory, { recursive: true, force: true });
    });
    if (excluded.size) {
      fs.mkdirSync(fallback, { mode: 0o700 });
      fs.symlinkSync(shim, path.join(fallback, "openclaw"));
    }
    const relative = [...existingPathParts].filter((dir) => !path.isAbsolute(dir));
    const anchorSaved = relative.length
      ? `case "$dir" in ${relative.map(shellEscape).join("|")}) dir=${shellEscape(cwd)}/"$dir" ;; esac`
      : "";
    const skipRetired = excluded.size
      ? `id=$(/usr/bin/stat -L ${os.type() === "Darwin" ? "-f" : "-c"} '%d:%i' "$candidate")
    case "$id" in ${[...excluded].map(shellEscape).join("|")}) continue ;; esac`
      : "";
    const script = `#!/bin/sh
selected=${shellEscape(cli ?? "")}
cli=$selected
if [ "$0" = ${shellEscape(path.join(fallback, "openclaw"))} ] || [ ! -f "$cli" ] || [ ! -x "$cli" ]; then
  search=$PATH:
  cli=
  while [ -n "$search" ]; do
    dir=\${search%%:*}
    search=\${search#*:}
    [ -n "$dir" ] || continue
    ${anchorSaved}
    candidate="$dir/openclaw"
    [ -f "$candidate" ] && [ -x "$candidate" ] || continue
    [ "$candidate" -ef "$0" ] && continue
    [ "$candidate" -ef "$selected" ] && continue
    ${skipRetired}
    cli=$candidate
    break
  done
  [ -n "$cli" ] || exit 127
fi
${macosAppCliDispatch(root, process.env, dirs)}
entry=:\${0%/*}:
search=:$PATH:
while [ "\${search#*"$entry"}" != "$search" ]; do
  search=\${search%%"$entry"*}:\${search#*"$entry"}
done
PATH=\${search#:}
PATH=\${PATH%:}
${excluded.size ? `if [ "$0" = ${shellEscape(shim)} ]; then PATH=${shellEscape(fallback)}:$PATH; fi` : ""}
exec "$cli" "$@"
`;
    fs.writeFileSync(shim, script, { flag: "wx", mode: 0o500 });
    fs.chmodSync(directory, 0o500);
    return directory;
  } catch (error) {
    process.emitWarning(
      `Could not start the app's CLI launcher. Plugins will look for openclaw on the normal PATH. If a command fails, reopen OpenClaw.app and retry. ${String(error)}`,
    );
    return undefined;
  }
}

function candidateBinDirs(existingPathParts: ReadonlySet<string>): {
  prepend: string[];
  append: string[];
} {
  const execPath = process.execPath;
  const cwd = tryProcessCwd();
  const homeDir = os.homedir();
  const platform = process.platform;

  const prepend: string[] = [];
  const append: string[] = [];

  const execDir = path.dirname(execPath);
  if (canAccessSync(execPath, fs.constants.X_OK)) {
    prepend.push(execDir);
  }

  if (canAccessSync(path.join(execDir, "openclaw"), fs.constants.X_OK)) {
    prepend.push(execDir);
  }

  if (isTruthyEnvValue(process.env.OPENCLAW_ALLOW_PROJECT_LOCAL_BIN) && cwd) {
    const localBinDir = path.join(cwd, "node_modules", ".bin");
    if (canAccessSync(path.join(localBinDir, "openclaw"), fs.constants.X_OK)) {
      append.push(localBinDir);
    }
  }

  prepend.push("/usr/bin", "/bin");

  append.push(
    ...resolveBrewPathDirs({ homeDir }).filter(
      (candidate) =>
        platform !== "darwin" ||
        !candidate.split(path.sep).includes(".linuxbrew") ||
        existingPathParts.has(candidate),
    ),
  );
  const pnpmHome = normalizeTrustedPackageManagerRoot({
    value: process.env.PNPM_HOME,
    cwd,
    homeDir,
  });
  if (pnpmHome) {
    append.push(pnpmHome, path.join(pnpmHome, "bin"));
  }
  const npmPrefix = normalizeTrustedPackageManagerRoot({
    value: process.env.NPM_CONFIG_PREFIX,
    cwd,
    homeDir,
  });
  if (npmPrefix) {
    append.push(path.join(npmPrefix, "bin"));
  }
  const miseShims = normalizeTrustedPackageManagerRoot({
    value: path.join(resolveMiseDataDir({ homeDir, platform }), "shims"),
    cwd,
    homeDir,
  });
  if (miseShims) {
    append.push(miseShims);
  }
  if (platform === "darwin") {
    append.push(
      path.join(homeDir, "Library", "pnpm", "bin"),
      path.join(homeDir, "Library", "pnpm"),
    );
  }
  const xdgBinHome = normalizeTrustedPackageManagerRoot({
    value: process.env.XDG_BIN_HOME,
    cwd,
    homeDir,
  });
  if (xdgBinHome) {
    append.push(xdgBinHome);
  }
  append.push(path.join(homeDir, ".local", "bin"));
  append.push(path.join(homeDir, ".npm-global", "bin"));
  append.push(path.join(homeDir, ".local", "share", "pnpm", "bin"));
  append.push(path.join(homeDir, ".local", "share", "pnpm"));
  append.push(path.join(homeDir, ".bun", "bin"));
  append.push(path.join(homeDir, ".yarn", "bin"));

  const managedNpmPrefix = resolveDefaultNpmInstallPrefix();
  const managedNpmBin = normalizeTrustedPackageManagerRoot({
    value: platform === "win32" ? managedNpmPrefix : path.join(managedNpmPrefix, "bin"),
    cwd,
    homeDir,
  });

  return {
    prepend: prepend.filter((candidate) => isKnownPathDir(existingPathParts, candidate)),
    append: [
      ...append.filter((candidate) => isKnownPathDir(existingPathParts, candidate)),
      ...(managedNpmBin ? [managedNpmBin] : []),
    ],
  };
}

export function ensureOpenClawCliOnPath() {
  const bootstrap = process.env.OPENCLAW_PATH_BOOTSTRAPPED;
  if (isTruthyEnvValue(bootstrap)) {
    return;
  }
  process.env.OPENCLAW_PATH_BOOTSTRAPPED = "1";

  const root =
    process.platform === "darwin" && isGatewayServiceEnv(process.env)
      ? resolveOpenClawPackageRootSync({ argv1: process.argv[1] })
      : null;
  const appRoot = readInstallOwnerSync(root)?.owner === "macos-app" ? root : null;
  const existing = (process.env.PATH ?? "").split(path.delimiter);
  const existingPathParts = new Set(
    appRoot ? existing.filter(Boolean) : normalizeStringEntries(existing),
  );
  const { prepend, append } = candidateBinDirs(existingPathParts);
  if (prepend.length === 0 && append.length === 0) {
    return;
  }

  const merged = uniqueStrings([
    ...(appRoot ? prepend : normalizeStringEntries(prepend)),
    ...existingPathParts,
    ...normalizeStringEntries(append),
  ]).join(path.delimiter);
  if (merged) {
    const cliDir = appRoot && isolateGatewayCli(existingPathParts, appRoot, bootstrap);
    process.env.PATH = cliDir ? `${cliDir}${path.delimiter}${merged}` : merged;
  }
}
