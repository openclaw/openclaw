import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { DevicePairSetupCodeResult } from "../../packages/gateway-protocol/src/index.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { defaultRuntime } from "../runtime.js";
import { readUnlessAborted } from "./devices-cli-gateway.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";
import type { GatewayRpcOpts } from "./gateway-rpc.types.js";

export async function runDevicesJoinCodeCommand(opts: GatewayRpcOpts): Promise<void> {
  const result = await readUnlessAborted((signal) =>
    callGatewayFromCliWithTransport<DevicePairSetupCodeResult>(
      "device.pair.setupCode",
      opts,
      { bootstrapProfile: "node", includeQr: false, joinUrl: true },
      {
        label: "Devices device.pair.setupCode",
        defaultTimeoutMs: resolveTimeoutMs("cli.devices-cli-join", 10_000),
        scopes: [ADMIN_SCOPE],
        sharedStateMode: "read-only",
        signal,
      },
    ),
  );
  if (!result) {
    return;
  }
  const joinUrl = normalizeOptionalString(result.joinUrl);
  if (!joinUrl) {
    throw new Error("Gateway did not return a device join URL.");
  }
  const command = normalizeOptionalString(result.command);
  const serviceCommand = normalizeOptionalString(result.serviceCommand);
  const installedCommand = normalizeOptionalString(result.installedCommand);
  const versionNote = normalizeOptionalString(result.versionNote);
  if (!command || !serviceCommand || !installedCommand) {
    throw new Error(
      "Gateway did not return device join commands. Update the Gateway and try again.",
    );
  }
  if (opts.json) {
    defaultRuntime.writeJson({
      joinUrl,
      command,
      serviceCommand,
      installedCommand,
      ...(versionNote ? { versionNote } : {}),
    });
    return;
  }
  defaultRuntime.writeStdout(terminalText`${joinUrl}`);
  defaultRuntime.writeStdout(terminalText`${command}`);
  defaultRuntime.writeStdout("Installs a background node service that can run agent sessions.");
  defaultRuntime.writeStdout(terminalText`Command-only node: ${serviceCommand}`);
  defaultRuntime.writeStdout(
    terminalText`Already have OpenClaw installed? Run: ${installedCommand}`,
  );
  if (versionNote) {
    defaultRuntime.writeStdout(terminalText`${versionNote}`);
  }
}
