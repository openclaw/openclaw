import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { defaultRuntime } from "../runtime.js";
import { readUnlessAborted } from "./devices-cli-gateway.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";
import type { GatewayRpcOpts } from "./gateway-rpc.types.js";

const MISSING_JOIN_URL_MESSAGE =
  "Gateway device.pair.setupCode reply did not include a device join URL. Try again, or contact the Gateway admin if the problem persists.";
const MISSING_JOIN_COMMANDS_MESSAGE =
  "Gateway device.pair.setupCode reply did not include device join commands. Update the Gateway and try again.";

export async function runDevicesJoinCodeCommand(opts: GatewayRpcOpts): Promise<void> {
  const result = await readUnlessAborted(async (signal) => {
    const reply: unknown = await callGatewayFromCliWithTransport(
      "device.pair.setupCode",
      opts,
      { bootstrapProfile: "node", includeQr: false, joinUrl: true },
      {
        label: "Devices device.pair.setupCode",
        defaultTimeoutMs: 10_000,
        scopes: [ADMIN_SCOPE],
        sharedStateMode: "read-only",
        signal,
      },
    );
    if (!isRecord(reply)) {
      throwExpectedCliError(MISSING_JOIN_URL_MESSAGE);
    }
    return reply;
  });
  if (!result) {
    return;
  }
  const joinUrl = normalizeOptionalString(result.joinUrl);
  if (!joinUrl) {
    throwExpectedCliError(MISSING_JOIN_URL_MESSAGE);
  }
  const command = normalizeOptionalString(result.command);
  const serviceCommand = normalizeOptionalString(result.serviceCommand);
  const installedCommand = normalizeOptionalString(result.installedCommand);
  const versionNote = normalizeOptionalString(result.versionNote);
  if (!command || !serviceCommand || !installedCommand) {
    throwExpectedCliError(MISSING_JOIN_COMMANDS_MESSAGE);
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
