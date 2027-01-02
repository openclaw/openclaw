import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { release, version } from "node:os";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

let wslCached: boolean | null = null;

export function isWSLEnv(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.WSL_INTEROP || env.WSL_DISTRO_NAME || env.WSLENV);
}

export function isWSL2Sync(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const kernel = normalizeLowercaseStringOrEmpty(`${release()} ${version()}`);
    return kernel.includes("wsl2") || kernel.includes("microsoft-standard");
  } catch {
    return false;
  }
}

export function convertWslPath(direction: "toLinux" | "toWindows", value: string): string | null {
  try {
    const flag = direction === "toLinux" ? "-u" : "-w";
    const converted = execFileSync("/bin/wslpath", [flag, value], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: resolveTimeoutMs("infra.wsl-path-conversion", 2_000),
    }).trim();
    return converted || null;
  } catch {
    return null;
  }
}

export async function isWSL(): Promise<boolean> {
  if (wslCached !== null) {
    return wslCached;
  }
  let detected = false;
  if (process.platform === "linux") {
    detected = isWSLEnv();
    if (!detected) {
      try {
        const kernelRelease = normalizeLowercaseStringOrEmpty(
          await fs.readFile("/proc/sys/kernel/osrelease", "utf8"),
        );
        detected = kernelRelease.includes("microsoft") || kernelRelease.includes("wsl");
      } catch {}
    }
  }
  wslCached = detected;
  return detected;
}
