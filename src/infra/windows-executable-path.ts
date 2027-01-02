import fsp from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveEnvironmentValue } from "./process-env.js";

export function* windowsExecutableProbes(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Generator<string, string, boolean> {
  if (command.includes("/") || command.includes("\\") || path.isAbsolute(command)) {
    return cwd && !path.isAbsolute(command) ? path.resolve(cwd, command) : command;
  }

  const pathValue =
    resolveEnvironmentValue(env, "PATH", "win32") ??
    resolveEnvironmentValue(process.env, "PATH", "win32") ??
    "";
  const pathEntries = normalizeStringEntries(pathValue.split(";"));
  const hasExtension = path.extname(command).length > 0;
  const pathExtRaw =
    resolveEnvironmentValue(env, "PATHEXT", "win32") ??
    resolveEnvironmentValue(process.env, "PATHEXT", "win32") ??
    ".EXE;.CMD;.BAT;.COM";
  const pathExt = hasExtension
    ? [""]
    : normalizeStringEntries(pathExtRaw.split(";")).map((ext) =>
        ext.startsWith(".") ? ext : `.${ext}`,
      );

  for (const dir of pathEntries) {
    const directory = cwd ? path.resolve(cwd, dir) : dir;
    for (const ext of pathExt) {
      const normalizedExt = normalizeLowercaseStringOrEmpty(ext);
      const uppercaseExt = ext.toUpperCase();
      for (const candidateExt of [ext, normalizedExt, uppercaseExt]) {
        const candidate = path.join(directory, `${command}${candidateExt}`);
        if (yield candidate) {
          return candidate;
        }
      }
    }
  }

  return command;
}

export async function resolveWindowsExecutablePathAsync(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<string> {
  const probes = windowsExecutableProbes(command, env, cwd);
  let next = probes.next();
  while (!next.done) {
    const stats = await fsp.stat(next.value).catch(() => undefined);
    next = probes.next(stats?.isFile() ?? false);
  }
  return next.value;
}
