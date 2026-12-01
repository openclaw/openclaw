import fs from "node:fs/promises";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { runCommandBuffered } from "../process/exec.js";
import { execFileUtf8 } from "./exec-file.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";
import { decodeLegacyBusctlOutput } from "./systemd-busctl-legacy.js";
import {
  applySystemdUnsetEnvironment,
  resolveSystemdEnvironmentFiles,
  type SystemdEnvironmentFileSpec,
} from "./systemd-environment-files.js";
import { readSystemdAccountHome } from "./systemd-state-identity.js";

/** util-linux installs runuser in one of these root-owned locations; PATH is never consulted. */
const RUNUSER_PATHS = ["/usr/sbin/runuser", "/sbin/runuser"] as const;

export async function isRootOwnedSystemExecutable(candidate: string): Promise<boolean> {
  const info = await fs.stat(candidate).catch(() => null);
  return Boolean(
    info?.isFile() && info.uid === 0 && (info.mode & 0o022) === 0 && (info.mode & 0o100) !== 0,
  );
}

/** A runuser executable that only root can replace, or nothing when this host has none. */
export async function findRootOwnedRunuser(): Promise<string | undefined> {
  for (const candidate of RUNUSER_PATHS) {
    if (await isRootOwnedSystemExecutable(candidate)) {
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

export class UnverifiedSystemdRuntimeEnvironmentError extends Error {}

const unavailable = () => new Error("Could not inspect systemd's runtime environment.");

export function createSystemdRuntimePropertyReader(destination: string, budgetMs: number) {
  // The reply may contain secrets. Read it only after package identification, through a
  // private bounded pipe, never the CLI/logging path. Decoder and transport errors stay here.
  const deadline = performance.now() + budgetMs;
  return async (path: string, iface: string, properties: Record<string, string>) => {
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) {
      throw unavailable();
    }
    const reply = await runCommandBuffered(
      [
        "/usr/bin/busctl",
        "--system",
        "--auto-start=no",
        "get-property",
        destination,
        path,
        iface,
        ...Object.keys(properties),
      ],
      {
        cwd: "/",
        baseEnv: resolveServiceManagerEnv(),
        timeoutMs,
        maxOutputBytes: 1024 * 1024,
        discardOutput: { stderr: true },
      },
    );
    if (reply.code !== 0 || reply.termination !== "exit" || reply.error) {
      throw unavailable();
    }
    return decodeLegacyBusctlOutput(
      reply.stdout.toString("utf8"),
      Object.values(properties),
      false,
    );
  };
}

export async function readSystemdRuntimeManagerVersion(
  read: ReturnType<typeof createSystemdRuntimePropertyReader>,
): Promise<number> {
  const [release] = await read("/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager", {
    Version: "s",
  });
  const version = typeof release === "string" ? Number.parseInt(release, 10) : Number.NaN;
  if (!Number.isSafeInteger(version) || version <= 0) {
    throw unavailable();
  }
  return version;
}

/** Reconstruct the runtime's inputs without running the service or its PAM stack as root. */
export async function readSystemdServiceRuntimeEnvironment(params: {
  destination: string;
  unitPath: string;
  user: string;
  passed: string[];
  unset: string[];
  inlineEnvironment: Record<string, string>;
  fileSpecs: SystemdEnvironmentFileSpec[];
  timeoutMs: number;
}): Promise<Record<string, string>> {
  const read = createSystemdRuntimePropertyReader(params.destination, params.timeoutMs);
  try {
    const service = "org.freedesktop.systemd1.Service";
    const manager = "org.freedesktop.systemd1.Manager";
    const managerPath = "/org/freedesktop/systemd1";
    const [pamName] = await read(params.unitPath, service, { PAMName: "s" });
    if (pamName !== "") {
      throw new UnverifiedSystemdRuntimeEnvironmentError(
        "Cannot verify the service runtime because PAMName= can override unit and file settings. Check the runtime in the service's PAM session before updating manually.",
      );
    }
    const implicit = (key: string) =>
      !Object.hasOwn(params.inlineEnvironment, key) && !params.unset.includes(key);
    let version = 0;
    if (params.fileSpecs.length || implicit("HOME") || implicit("PATH")) {
      version = await readSystemdRuntimeManagerVersion(read);
    }
    const environment = {
      ...params.inlineEnvironment,
      ...(await resolveSystemdEnvironmentFiles({
        environmentFileSpecs: params.fileSpecs,
        managerVersion: version,
        failOnUnavailable: true,
      })),
    };
    const needed = SYSTEMD_RUNTIME_ENV_KEYS.filter(
      (key) => !Object.hasOwn(environment, key) && !params.unset.includes(key),
    );
    const passed = needed.find((key) => params.passed.includes(key));
    if (passed) {
      // Manager.Environment is not the executor's getenv() used by PassEnvironment.
      throw new UnverifiedSystemdRuntimeEnvironmentError(
        `Cannot verify ${passed} inherited through PassEnvironment=. Set it in the unit's Environment= or EnvironmentFile=, or unset it by name, then retry.`,
      );
    }
    if (needed.length) {
      const [entries] = await read(managerPath, manager, { Environment: "as" });
      if (!isStringArray(entries)) {
        throw unavailable();
      }
      for (const entry of entries) {
        const split = entry.indexOf("=");
        if (split < 1) {
          throw unavailable();
        }
        const key = entry.slice(0, split);
        if (needed.includes(key)) {
          environment[key] = entry.slice(split + 1);
        }
      }
    }
    const needsHome = needed.includes("HOME");
    const needsPath = needed.includes("PATH");
    // systemd overlays User='s login home and ExecSearchPath on manager defaults. These
    // properties did not exist on older managers; don't require them for an ordinary unit.
    const login = needsHome && version >= 255;
    const search = needsPath && version >= 250;
    let synthesizeHome = needsHome;
    if (login || search) {
      const settings = await read(params.unitPath, service, {
        ...(login && { SetLoginEnvironment: "b" }),
        ...(search && { ExecSearchPath: "as" }),
      });
      if (login) {
        synthesizeHome = settings[0] === true;
      }
      if (search) {
        const paths = settings.at(-1);
        if (!isStringArray(paths)) {
          throw unavailable();
        }
        if (paths.length) {
          environment.PATH = paths.join(":");
        }
      }
    }
    if (synthesizeHome) {
      const home = await readSystemdAccountHome(params.user);
      if (!home) {
        throw unavailable();
      }
      if (home !== "/") {
        environment.HOME = home;
      }
    }
    applySystemdUnsetEnvironment(environment, params.unset);
    return environment;
  } catch (error) {
    if (error instanceof UnverifiedSystemdRuntimeEnvironmentError) {
      throw error;
    }
    throw unavailable();
  }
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
