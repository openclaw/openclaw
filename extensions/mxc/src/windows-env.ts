const LAUNCHER_ENV_KEYS = [
  "SystemRoot",
  "SystemDrive",
  "ComSpec",
  "WINDIR",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
] as const;

const WINDOWS_PROCESS_ENV_DEFAULT_KEYS = [
  ...LAUNCHER_ENV_KEYS,
  "ProgramData",
  "ALLUSERSPROFILE",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "PUBLIC",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "NUMBER_OF_PROCESSORS",
] as const;

function getEnvValueCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) {
    return exact;
  }
  const normalizedKey = key.toLowerCase();
  const match = Object.entries(env).find(
    ([candidate]) => candidate.toLowerCase() === normalizedKey,
  );
  return match?.[1];
}

function setCaseInsensitiveEnvEntry(
  entries: Map<string, { key: string; value: string }>,
  key: string,
  value: string | undefined,
): void {
  if (!key || key.includes("=") || value === undefined) {
    return;
  }
  entries.set(key.toLowerCase(), { key, value });
}

export function normalizeWindowsProcessEnvRecord(
  callerEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const entries = new Map<string, { key: string; value: string }>();
  for (const key of WINDOWS_PROCESS_ENV_DEFAULT_KEYS) {
    setCaseInsensitiveEnvEntry(entries, key, getEnvValueCaseInsensitive(hostEnv, key));
  }
  for (const [key, value] of Object.entries(callerEnv)) {
    setCaseInsensitiveEnvEntry(entries, key, value);
  }
  return [...entries.values()]
    .toSorted((a, b) => a.key.localeCompare(b.key))
    .map(({ key, value }) => `${key}=${value}`);
}

export function buildLauncherEnv(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of LAUNCHER_ENV_KEYS) {
    const value = getEnvValueCaseInsensitive(hostEnv, key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}
