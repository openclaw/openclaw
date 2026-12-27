import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { managedHandoffBootSchema } from "./update-managed-service-handoff-boot-schema.js";

const windowsBootIdentityArgs = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "(Get-CimInstance -ClassName Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
];
const windowsBootIdentityTimeoutMs = 5_000;

export function readWindowsBootIdentityAsync(env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      windowsBootIdentityArgs,
      {
        env,
        windowsHide: true,
        timeout: resolveTimeoutMs("infra.windows-boot-identity", windowsBootIdentityTimeoutMs),
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        const boot = managedHandoffBootSchema.safeParse({
          platform: "win32",
          identity: error ? undefined : stdout.trim(),
        });
        resolve(boot.success ? boot.data.identity : null);
      },
    );
  });
}

export function predatesCurrentBoot(
  recordedAt: number,
  boot: ReturnType<ReturnType<typeof createManagedHandoffBootIdentityReader>> | undefined,
): boolean {
  const bootStartedAt = boot?.platform === "win32" ? Date.parse(boot.identity) : Number.NaN;
  return recordedAt < bootStartedAt - 5 * 60_000;
}

export function createManagedHandoffBootIdentityReader(serviceManagerEnv: NodeJS.ProcessEnv) {
  return function bootIdentity() {
    let value: string | undefined;
    const platform = process.platform === "android" ? "linux" : process.platform;
    if (platform === "linux") {
      value = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } else if (["freebsd", "darwin", "win32"].includes(process.platform)) {
      const freebsd = process.platform === "freebsd";
      const windows = process.platform === "win32";
      const result = spawnSync(
        windows ? "powershell.exe" : freebsd ? "/sbin/sysctl" : "/usr/sbin/sysctl",
        windows
          ? windowsBootIdentityArgs
          : freebsd
            ? ["-b", "kern.boot_id"]
            : ["-n", "kern.bootsessionuuid"],
        {
          env: serviceManagerEnv,
          ...(freebsd ? { maxBuffer: 16 } : { encoding: "utf8" as const, windowsHide: true }),
          timeout: windows
            ? resolveTimeoutMs("infra.windows-boot-identity", windowsBootIdentityTimeoutMs)
            : resolveTimeoutMs("infra.update-managed-service-handoff-boot.boot-identity", 1000),
          killSignal: "SIGKILL",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      if (!result.error && result.status === 0) {
        value = freebsd
          ? Buffer.isBuffer(result.stdout) && result.stdout.length === 16
            ? result.stdout.toString("hex")
            : undefined
          : result.stdout.toString().trim();
      }
    }
    const boot = { platform, identity: platform === "win32" ? value : value?.toLowerCase() };
    const parsed = managedHandoffBootSchema.safeParse(boot);
    if (!parsed.success) {
      throw new Error("OS boot identity unavailable; run openclaw triage manually");
    }
    return parsed.data;
  };
}
