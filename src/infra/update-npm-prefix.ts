import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExecutablePath } from "./executable-path.js";
import { pathExists } from "./fs-safe.js";
import { applyPathPrepend } from "./path-prepend.js";
import { resolveRuntimeDependencyEntrypointUrlFromDirectory } from "./runtime-process-dependency-url.js";
import type { CommandRunner } from "./update-global-command-runner.js";
import { globalPackageManagerProbeOptions } from "./update-global-env.js";

export type NpmGlobalPrefixLayout = {
  prefix: string;
  globalRoot: string;
  binDir: string;
};

export function readPackageManagerProbeValue(stdout: string): string {
  const value = stdout.split(/\r?\n/u).findLast((line) => line.trim());
  return value?.trim() ?? "";
}

export function resolveNpmGlobalPrefixLayoutFromGlobalRoot(
  globalRoot?: string | null,
  options: { allowDirectNodeModulesRoot?: boolean } = {},
): NpmGlobalPrefixLayout | null {
  const trimmed = globalRoot?.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = path.resolve(trimmed);
  if (path.basename(normalized) !== "node_modules") {
    return null;
  }
  const parentDir = path.dirname(normalized);
  const hasLibParent = path.basename(parentDir) === "lib";
  const windows = process.platform === "win32";
  if (!hasLibParent && !windows && !options.allowDirectNodeModulesRoot) {
    return null;
  }
  const prefix = hasLibParent ? path.dirname(parentDir) : parentDir;
  return {
    prefix,
    globalRoot: normalized,
    binDir: hasLibParent
      ? path.join(prefix, "bin")
      : windows
        ? prefix
        : path.join(normalized, ".bin"),
  };
}

export function resolveNpmGlobalPrefixLayoutFromPrefix(prefix: string): NpmGlobalPrefixLayout {
  const resolvedPrefix = path.resolve(prefix);
  const windows = process.platform === "win32";
  return {
    prefix: resolvedPrefix,
    globalRoot: path.join(resolvedPrefix, windows ? "" : "lib", "node_modules"),
    binDir: windows ? resolvedPrefix : path.join(resolvedPrefix, "bin"),
  };
}

export async function resolveNpmCliPath(
  command: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const executable = resolveExecutablePath(command, { env });
  const cli = executable
    ? process.platform === "win32"
      ? path.join(path.dirname(executable), "node_modules", "npm", "bin", "npm-cli.js")
      : await fs.realpath(executable).catch(() => path.resolve(executable))
    : undefined;
  return cli && path.basename(cli) === "npm-cli.js" && (await pathExists(cli)) ? cli : undefined;
}

export async function probeNpmGlobalPrefix(
  runCommand: CommandRunner,
  timeoutMs: number,
  command = "npm",
  diagnostics: string[] = [],
): Promise<NpmGlobalPrefixLayout | null> {
  const cli = await resolveNpmCliPath(command);
  const cliUrl = cli
    ? resolveRuntimeDependencyEntrypointUrlFromDirectory("npm", path.dirname(cli))
    : undefined;
  const argv = cliUrl
    ? [process.execPath, fileURLToPath(cliUrl), "prefix", "-g"]
    : [command, "prefix", "-g"];
  const options = globalPackageManagerProbeOptions(timeoutMs);
  applyPathPrepend(options.env, [path.dirname(process.execPath)]);
  const result = await runCommand(argv, options).catch(() => null);
  const prefix = result?.code === 0 ? readPackageManagerProbeValue(result.stdout) : "";
  diagnostics.push(`${argv.join(" ")}: ${prefix || "unavailable"}`);
  return prefix && path.isAbsolute(prefix) ? resolveNpmGlobalPrefixLayoutFromPrefix(prefix) : null;
}

export async function inspectNpmLauncher(layout: NpmGlobalPrefixLayout) {
  const launcher = path.join(
    layout.binDir,
    process.platform === "win32" ? "openclaw.cmd" : "openclaw",
  );
  let launcherTarget = await fs.realpath(launcher).catch(() => null);
  if (process.platform === "win32" && launcherTarget) {
    const script = await fs.readFile(launcher, "utf8").catch(() => "");
    const relative = /"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+)"[ \t]+%\*/iu.exec(script)?.[1];
    launcherTarget = relative
      ? await fs
          .realpath(path.resolve(layout.binDir, ...relative.split(/[\\/]/u)))
          .catch(() => null)
      : null;
  }
  return { launcher, launcherTarget };
}
