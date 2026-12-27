import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { canAccessSync } from "./path-existence.js";

type BrewResolutionOptions = {
  homeDir?: string;
  /**
   * @deprecated No-op compatibility field for plugin SDK callers. Homebrew
   * env vars are ignored for resolution because workspace env can be untrusted.
   */
  env?: NodeJS.ProcessEnv;
};

export function resolveBrewPathDirs(opts?: BrewResolutionOptions): string[] {
  const homeDir = opts?.homeDir ?? os.homedir();

  return [
    path.join(homeDir, ".linuxbrew", "bin"),
    path.join(homeDir, ".linuxbrew", "sbin"),
    "/home/linuxbrew/.linuxbrew/bin",
    "/home/linuxbrew/.linuxbrew/sbin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export function resolveBrewExecutable(opts?: BrewResolutionOptions): string | undefined {
  const homeDir = opts?.homeDir ?? os.homedir();

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
      continue;
    }
    const candidate = path.join(trimmed, "brew");
    if (canAccessSync(candidate, fs.constants.X_OK)) {
      return candidate;
    }
  }

  return [
    path.join(homeDir, ".linuxbrew", "bin", "brew"),
    "/home/linuxbrew/.linuxbrew/bin/brew",
    "/opt/homebrew/bin/brew",
    "/usr/local/bin/brew",
  ].find((candidate) => canAccessSync(candidate, fs.constants.X_OK));
}

export async function resolveBrewOpenClawPath(inputPath: string): Promise<string | null> {
  const match =
    /^(.*)\/(?:Cellar\/openclaw-cli\/[^/]+|opt\/openclaw-cli)(\/libexec(?:\/.*)?)$/u.exec(
      inputPath,
    );
  if (!match || process.platform === "win32") {
    return null;
  }
  const [, prefix, suffix] = match;
  const prefixes = [
    process.env.HOMEBREW_PREFIX,
    ...resolveBrewPathDirs().map((dir) => path.dirname(dir)),
  ];
  if (
    !prefixes.some((value) => value && path.isAbsolute(value) && path.resolve(value) === prefix)
  ) {
    const brew = resolveBrewExecutable();
    if (!brew) {
      return null;
    }
    const { runCommandWithTimeout } = await import("../process/exec.js");
    const result = await runCommandWithTimeout([brew, "--prefix"], {
      timeoutMs: resolveTimeoutMs("infra.brew", 5_000),
    }).catch(() => null);
    if (result?.code !== 0 || result.stdout.trim() !== prefix) {
      return null;
    }
  }
  return path.join(prefix!, "opt", "openclaw-cli", suffix!);
}
