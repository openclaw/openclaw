import { execFileSync } from "node:child_process";
import path from "node:path";
import { z } from "zod";

const MxcProbeOutputSchema = z.object({
  tier: z.enum(["base-container", "appcontainer-bfs", "appcontainer-dacl"]).optional(),
  warnings: z.array(z.string()).default([]),
  error: z.string().optional(),
});

function resolveWindowsSystemExecutable(name: string): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  return path.win32.join(systemRoot || "C:\\Windows", "System32", name);
}

function probeMxcIsolationTier(executablePath: string): { tier: string; warnings: string[] } {
  const notReady = (reason: string, cause?: unknown) =>
    new Error(
      `[mxc] MXC Windows ProcessContainer sandbox is not ready: ${reason}. ` +
        `Run "${executablePath}" --probe for host details. ` +
        `The selected executor must be compatible with MXC 0.8.0 and support --probe. ` +
        `If mxcBinaryPath points to an older executor, update it or unset ` +
        `plugins.entries.mxc.config.mxcBinaryPath and restart the Gateway to use ` +
        `the bundled SDK executor.`,
      cause === undefined ? undefined : { cause },
    );
  let output: string;
  try {
    output = execFileSync(executablePath, ["--probe"], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 15_000,
      windowsHide: true,
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    // Node can find an installed file using extended paths even when process creation
    // cannot launch that image. A successful probe is authoritative at any length.
    if (
      (code === "ENOENT" || code === "ENAMETOOLONG") &&
      path.win32.isAbsolute(executablePath) &&
      executablePath.length >= 260
    ) {
      throw new Error(
        `[mxc] Cannot launch the MXC executor from its ${executablePath.length}-character path. ` +
          `Ordinary Windows paths support 259 characters plus a terminator. ` +
          `Use a shorter private TEMP directory inside the Gateway account's profile or shorten the configured ` +
          `mxcBinaryPath, then restart the Gateway.`,
        { cause: error },
      );
    }
    const detail = error instanceof Error && error.message ? `: ${error.message.trim()}` : "";
    throw notReady(`the MXC host check failed${detail}`, error);
  }
  let probe: unknown;
  try {
    probe = JSON.parse(output);
  } catch (error) {
    throw notReady("the MXC host check did not return JSON", error);
  }
  const parsed = MxcProbeOutputSchema.safeParse(probe);
  if (!parsed.success) {
    throw notReady("the MXC host check returned an unexpected result", parsed.error);
  }
  const { tier, warnings, error } = parsed.data;
  if (!tier) {
    const reason = error || "the check reported no isolation tier";
    throw notReady(`MXC cannot select an isolation tier on this host (${reason})`);
  }
  return { tier, warnings };
}

function isSystemDrivePrepared(): boolean {
  const systemDrive = process.env.SystemDrive || "C:";
  let output: string;
  try {
    output = execFileSync(resolveWindowsSystemExecutable("icacls.exe"), [`${systemDrive}\\`], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 5_000,
      windowsHide: true,
    });
  } catch {
    return true;
  }
  return output.includes("S-1-15-2-1") || output.includes("APPLICATION PACKAGES");
}

function systemDrivePrepWarning(systemDrive: string): string {
  return (
    `[mxc] MXC sandbox host preparation incomplete: the system drive root (${systemDrive}\\) ` +
    `does not grant directory access to AppContainer processes, so directory listing ` +
    `(e.g. \`dir\`) inside the sandbox will fail with "Access is denied". Basic read/write ` +
    `workloads still run.\n` +
    `Fix (one-time, elevated): wxc-host-prep prepare-system-drive (ships with @microsoft/mxc-sdk).`
  );
}

export function prepareMxcHost(executablePath: string): void {
  const probe = probeMxcIsolationTier(executablePath);
  if (probe.warnings.length > 0) {
    console.warn(
      `[mxc] MXC sandbox is using the ${probe.tier} isolation tier: ${probe.warnings.join("; ")}`,
    );
  }
  if (!isSystemDrivePrepared()) {
    console.warn(systemDrivePrepWarning(process.env.SystemDrive || "C:"));
  }
}
