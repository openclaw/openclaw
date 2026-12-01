import fs from "node:fs/promises";
import { runCommandBuffered } from "../process/exec.js";
import { execFileUtf8 } from "./exec-file.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";

/** util-linux installs runuser in one of these root-owned locations; PATH is never consulted. */
const RUNUSER_PATHS = ["/usr/sbin/runuser", "/sbin/runuser"] as const;

/** A runuser executable that only root can replace, or nothing when this host has none. */
export async function findRootOwnedRunuser(): Promise<string | undefined> {
  for (const candidate of RUNUSER_PATHS) {
    const info = await fs.stat(candidate).catch(() => null);
    if (
      info?.isFile() &&
      info.uid === 0 &&
      (info.mode & 0o022) === 0 &&
      (info.mode & 0o100) !== 0
    ) {
      return candidate;
    }
  }
  return undefined;
}

export const SYSTEMD_RUNTIME_ENV_KEYS = [
  "HOME",
  "PATH",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "OPENCLAW_SQLITE_LIBRARY",
];

export class ConditionalSystemdLoaderError extends Error {
  constructor(key: string) {
    super(
      `Cannot safely inspect inherited ${key} with a value-specific UnsetEnvironment=. Set the loader value explicitly in the unit or unset it by name, then retry.`,
    );
  }
}

/** Ask the system executor, not Manager.Environment: PassEnvironment reads executor getenv. */
export async function readSystemdManagerRuntimeEnvironment(params: {
  user: string;
  passed: string[];
  unset: string[];
  explicit: Record<string, string>;
  timeoutMs: number;
}): Promise<Record<string, string>> {
  const needed = SYSTEMD_RUNTIME_ENV_KEYS.filter(
    (key) => !Object.hasOwn(params.explicit, key) && !params.unset.includes(key),
  );
  if (!needed.length) {
    return {};
  }
  // A dynamic reader would load the library before it could compare the inherited value.
  // Explicit assignments and unconditional unsets are already excluded from needed.
  for (const key of ["LD_PRELOAD", "LD_LIBRARY_PATH"]) {
    if (
      needed.includes(key) &&
      params.unset.some((assignment) => assignment.startsWith(key + "="))
    ) {
      throw new ConditionalSystemdLoaderError(key);
    }
  }
  const unavailable = () =>
    new Error("Could not inspect the systemd executor's runtime environment.");
  const id = await execFileUtf8("/usr/bin/id", ["-u", "--", params.user], {
    timeout: Math.min(params.timeoutMs, 1_000),
  });
  const uid = id.stdout.trim();
  if (id.code !== 0 || !/^[1-9]\d*$/u.test(uid)) {
    throw unavailable();
  }
  // Start only an unprivileged, collected reader. Never fetch the manager's whole environment,
  // or load a shadowed LD_PRELOAD/LD_LIBRARY_PATH that the real executable would not see.
  const passed = needed.filter((key) => params.passed.includes(key));
  const shadowed = SYSTEMD_RUNTIME_ENV_KEYS.filter((key) => !needed.includes(key));
  const result = await runCommandBuffered(
    [
      "/usr/bin/systemd-run",
      "--system",
      "--quiet",
      "--wait",
      "--pipe",
      "--collect",
      `--uid=${uid}`,
      "--property=NoNewPrivileges=yes",
      `--property=RuntimeMaxSec=${Math.ceil(params.timeoutMs / 1000)}`,
      ...(passed.length ? [`--property=PassEnvironment=${passed.join(" ")}`] : []),
      ...(shadowed.length ? [`--property=UnsetEnvironment=${shadowed.join(" ")}`] : []),
      "--",
      "/bin/sh",
      "-s",
    ],
    {
      cwd: "/",
      baseEnv: resolveServiceManagerEnv(),
      timeoutMs: params.timeoutMs,
      maxOutputBytes: 1024 * 1024,
      discardOutput: { stderr: true },
      input: `printf '%s\\0' ${needed.map((key) => `"\${${key}+=}\${${key}-}"`).join(" ")}\n`,
    },
  );
  const values = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).split("\0");
  if (
    result.code !== 0 ||
    result.termination !== "exit" ||
    values.pop() !== "" ||
    values.length !== needed.length
  ) {
    throw unavailable();
  }
  return Object.fromEntries(
    needed.flatMap((key, i) => {
      const value = values[i];
      if (!value) {
        return [];
      }
      if (!value.startsWith("=")) {
        throw unavailable();
      }
      return [[key, value.slice(1)]];
    }),
  );
}

/** runuser takes a login name, while systemd's User= also accepts a numeric UID. */
export async function resolveServiceAccountName(account: string): Promise<string> {
  if (!/^\d+$/u.test(account)) {
    return account;
  }
  const result = await execFileUtf8("/usr/bin/getent", ["passwd", account], { timeout: 1_000 });
  const fields = result.stdout.trim().split(":");
  const name = fields[0];
  if (
    result.code !== 0 ||
    result.termination !== "exit" ||
    fields.length !== 7 ||
    fields[2] !== account ||
    !name
  ) {
    throw new Error(
      `Cannot resolve service UID ${account} to a login name: ${result.stderr.trim() || "invalid NSS passwd entry"}`,
    );
  }
  return name;
}

/**
 * Root runs `argv` as a systemd unit's account, so privilege only goes down. runuser resets
 * HOME, SHELL, USER and LOGNAME for the account; callers pass a trusted environment and apply
 * anything the unit defines only after the switch.
 */
export function serviceAccountArgv(params: {
  runuser: string;
  account: string;
  argv: readonly string[];
}): string[] {
  return [params.runuser, "-u", params.account, "--", ...params.argv];
}
