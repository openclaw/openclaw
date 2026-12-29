import path from "node:path";
import { resolveExecutableFromPathEnvAsync } from "../infra/executable-path.js";
import { executableFileExists } from "../infra/path-existence.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";

export function resolveMcpDoctorPath(filePath: string, cwd?: string): string {
  if (path.isAbsolute(filePath)) {
    return filePath;
  }
  const base = cwd ?? process.cwd();
  if (process.platform === "win32") {
    return path.resolve(base, filePath);
  }
  return base.endsWith("/") ? `${base}${filePath}` : `${base}/${filePath}`;
}

export async function stdioCommandExists(
  command: string,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
): Promise<boolean> {
  const windows = process.platform === "win32";
  const direct =
    path.isAbsolute(command) || command.includes("/") || (windows && command.includes("\\"));
  if (direct && (!windows || path.extname(command))) {
    return executableFileExists(resolveMcpDoctorPath(command, cwd));
  }
  const configuredPath = windows ? resolveEnvironmentValue(env, "PATH") : env?.PATH;
  const directories = direct
    ? [resolveMcpDoctorPath(path.dirname(command), cwd)]
    : (configuredPath ?? process.env.PATH ?? "")
        .split(path.delimiter)
        .map((entry) => resolveMcpDoctorPath(entry || ".", cwd));
  if (windows && path.extname(command)) {
    for (const directory of directories) {
      if (await executableFileExists(path.join(directory, command))) {
        return true;
      }
    }
    return false;
  }
  return Boolean(
    await resolveExecutableFromPathEnvAsync(
      direct ? path.basename(command) : command,
      directories,
      env,
      { useCache: false },
    ),
  );
}
