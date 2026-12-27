import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import type { PortUsageStatus } from "../infra/ports-types.js";
import { parseWindowsNativeCommandLine } from "../process/windows-command-line.js";
import { sleep } from "../utils.js";

export async function describeUnverifiedPortListeners(
  port: number,
  probeHosts?: readonly string[],
): Promise<string> {
  const diagnostics = await inspectPortUsage(port, probeHosts ? { probeHosts } : undefined).catch(
    () => null,
  );
  const listeners = diagnostics?.status === "busy" ? diagnostics.listeners : [];
  if (!listeners || listeners.length === 0) {
    return "";
  }
  const described = listeners.map((listener) => {
    const pid = typeof listener.pid === "number" ? listener.pid : null;
    const argv = listener.commandLine ? parseWindowsNativeCommandLine(listener.commandLine) : null;
    const identity = argv
      ? classifyOpenClawArgv(argv, { command: "gateway" }).kind === "openclaw"
        ? "openclaw gateway"
        : "not an openclaw gateway"
      : "argv unavailable";
    const name = listener.command ?? "unknown";
    return pid ? `pid ${pid} (${name}, ${identity})` : `${name} (${identity})`;
  });
  const hint = listeners.some((listener) => typeof listener.pid === "number")
    ? ` If one of these is this gateway, stop it with "Stop-Process -Id <pid> -Force" and retry.`
    : "";
  return ` Remaining listener(s): ${described.join(", ")}. If gateway.cmd redirects output, quote the entire redirection target, including environment variables.${hint}`;
}

export async function waitForGatewayPortRelease(
  port: number,
  probeHosts: readonly string[],
): Promise<boolean> {
  const deadline =
    Date.now() + resolveTimeoutMs("daemon.schtasks-port-diagnostics.gateway-port-release", 5_000);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    resolveTimeoutMs("daemon.schtasks-port-diagnostics.gateway-port-release", 5_000),
  );
  let status: PortUsageStatus = "unknown";
  try {
    while (Date.now() < deadline) {
      const diagnostics = await inspectPortUsage(port, {
        probeHosts,
        signal: controller.signal,
        deadlineMs: deadline,
      }).catch(() => null);
      status = diagnostics?.status ?? "unknown";
      if (status === "free") {
        return true;
      }
      await sleep(Math.max(0, Math.min(250, deadline - Date.now())));
    }
    if (status === "unknown") {
      throw new Error(
        `gateway port ${port} release is inconclusive after five seconds; run "openclaw gateway status --deep" to inspect the listener.`,
      );
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}
