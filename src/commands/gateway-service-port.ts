import { formatCliCommand } from "../cli/command-format.js";
import type { readConfigFileSnapshotForWrite } from "../config/io.js";
import { replaceConfigFile } from "../config/mutate.js";
import { resolveGatewayPort } from "../config/paths.js";
import {
  hasGatewayServiceLauncherOverride,
  type GatewayServiceCommandConfig,
} from "../daemon/service-types.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";

/** Saves a new service port before the install and puts the old one back if the install fails. */
export async function installWithSavedPort(params: {
  port: number;
  existingCommand: GatewayServiceCommandConfig | null;
  readConfig: typeof readConfigFileSnapshotForWrite;
  install: () => Promise<void>;
  warn: (message: string) => void;
  onPortSaved?: (port: number | undefined) => void;
}): Promise<void> {
  const { port, warn } = params;
  const replaceSavedPort = async (nextPort: number | undefined) => {
    const { snapshot, writeOptions } = await params.readConfig();
    if (!snapshot.valid) {
      throw new Error("the config is invalid");
    }
    const config = snapshot.sourceConfig;
    const previousPort = config.gateway?.port;
    if (previousPort !== nextPort) {
      await replaceConfigFile({
        sourceConfig: { ...config, gateway: { ...config.gateway, port: nextPort } },
        snapshot,
        writeOptions: {
          baseSnapshot: snapshot,
          ...writeOptions,
          skipRuntimeSnapshotRefresh: true,
        },
        afterWrite: { mode: "auto" },
      });
    }
    params.onPortSaved?.(nextPort);
    return previousPort;
  };
  const installed = params.existingCommand?.foreignServiceAccount ? null : params.existingCommand;
  const servicePort = parseTcpPortFromArgs(installed?.programArguments);
  const portPinned =
    servicePort !== null &&
    !installed?.reloadPending &&
    hasGatewayServiceLauncherOverride(installed, { includeWorkingDirectory: false });
  if (port === servicePort || portPinned) {
    await params.install();
    return;
  }
  const activePort = resolveGatewayPort({ gateway: { port } });
  if (activePort !== port) {
    warn(
      `OPENCLAW_GATEWAY_PORT currently selects port ${activePort}; set it to ${port} so other commands find this Gateway.`,
    );
  }
  let restorePort: (() => Promise<unknown>) | undefined;
  try {
    const previousPort = await replaceSavedPort(port);
    if (previousPort !== port) {
      restorePort = () => replaceSavedPort(previousPort);
    }
  } catch (error) {
    warn(
      `Could not save port ${port} in the config: ${String(error)}. Other commands may not find this Gateway until you run ${formatCliCommand(`openclaw config set gateway.port ${port}`)}.`,
    );
  }
  try {
    await params.install();
  } catch (error) {
    await restorePort?.().catch((restoreError: unknown) => {
      warn(
        `Could not restore gateway.port after the failed install: ${String(restoreError)}. Check it with ${formatCliCommand("openclaw config get gateway.port")}.`,
      );
    });
    throw error;
  }
}
