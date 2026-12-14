/** Whether the computer running OpenClaw draws mains power or a battery. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createHostPowerMonitor,
  type HostPowerSource,
  type HostPowerSourceReader,
} from "./host-power-monitor.js";
import {
  parsePmsetPowerSource,
  parseWindowsPowerLineStatus,
  readLinuxPowerSource,
} from "./host-power-readers.js";
import { resolveDiagnosticProcessEnv } from "./process-env.js";
import { registerProcessExitCleanup } from "./process-exit-cleanup.js";
import { assertAppContainerSpawnSupported } from "./windows-appcontainer-spawn.js";
import { getWindowsPowerShellExePath } from "./windows-install-roots.js";

export type { HostPowerSource } from "./host-power-monitor.js";

const execFileAsync = promisify(execFile);
const POWER_COMMAND_TIMEOUT_MS = 10_000;
const WINDOWS_POWER_LINE_STATUS_COMMAND =
  "Add-Type -AssemblyName System.Windows.Forms; " +
  "[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus";

async function readCommandPowerSource(
  command: string,
  args: string[],
  parse: (output: string) => HostPowerSource | undefined,
): Promise<HostPowerSource | undefined> {
  // Like the other native diagnostics: no child pipes where they hang (a refusal reads as "ac"),
  // and only the diagnostic part of the environment.
  assertAppContainerSpawnSupported();
  // A reading runs in the background, so the command, its pipes and its timeout must not keep
  // a one-shot host alive; a command still running when OpenClaw exits is stopped.
  const reading = execFileAsync(command, args, {
    env: resolveDiagnosticProcessEnv(),
    encoding: "utf8",
    signal: AbortSignal.timeout(POWER_COMMAND_TIMEOUT_MS),
    windowsHide: true,
  });
  const { child } = reading;
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    // SAFETY: Child stdio exposes an optional native-handle unref omitted by the stream types.
    (pipe as { unref?: () => void } | null)?.unref?.();
  }
  const dispose = registerProcessExitCleanup(() => child.kill());
  try {
    return parse((await reading).stdout);
  } finally {
    dispose();
  }
}

function resolvePlatformPowerSourceReader(platform: NodeJS.Platform): HostPowerSourceReader {
  switch (platform) {
    case "linux":
      return () => readLinuxPowerSource();
    case "darwin":
      return () => readCommandPowerSource("/usr/bin/pmset", ["-g", "ps"], parsePmsetPowerSource);
    case "win32":
      return () =>
        readCommandPowerSource(
          getWindowsPowerShellExePath(),
          ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_POWER_LINE_STATUS_COMMAND],
          parseWindowsPowerLineStatus,
        );
    default:
      return () => undefined;
  }
}

const hostPowerMonitor = createHostPowerMonitor(resolvePlatformPowerSourceReader(process.platform));

/** Current power source of this computer. Unknown or no battery: "ac". */
export function getHostPowerSource(): HostPowerSource {
  return hostPowerMonitor.get();
}

/** Reads the power source now instead of the cached value, e.g. right before an idle unload. */
export function readCurrentHostPowerSource(): Promise<HostPowerSource> {
  return hostPowerMonitor.readCurrent();
}

/** Calls the listener when the power source changes. Returns an unsubscribe function. */
export function onHostPowerSourceChange(listener: (source: HostPowerSource) => void): () => void {
  return hostPowerMonitor.subscribe(listener);
}
