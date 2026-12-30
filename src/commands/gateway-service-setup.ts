import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveContainerHostServiceBlock } from "../daemon/container-host.js";
import { installDurableServiceCli } from "../daemon/durable-service-entrypoint.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import type { GatewayService, GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { installGatewayTerminalCli } from "../daemon/terminal-cli.js";
import { buildGatewayInstallPlan } from "./daemon-install-helpers.js";
import type { DaemonInstallWarnFn } from "./daemon-install-runtime-warning.js";
import type { resolveGatewaySetupRuntime } from "./gateway-setup-runtime.js";

export async function prepareGatewayServiceInstall(params: {
  service: GatewayService;
  selection: Awaited<ReturnType<typeof resolveGatewaySetupRuntime>>;
  existingCommand: GatewayServiceCommandConfig | null;
  config: OpenClawConfig;
  port: number;
  warn: DaemonInstallWarnFn;
  stdout?: NodeJS.WritableStream;
}) {
  const { runtimePinUpdate, ...runtime } = params.selection;
  const { durableCliReplacement, ...plan } = await buildGatewayInstallPlan({
    ...runtime,
    port: params.port,
    existingCommand: params.existingCommand,
    config: params.config,
    installDurableCli: true,
    warn: params.warn,
  });
  const containerBlock = params.existingCommand
    ? undefined
    : await resolveContainerHostServiceBlock({
        service: "gateway",
        wrapperPath: plan.environment?.[OPENCLAW_WRAPPER_ENV_KEY],
        env: runtime.env,
      });
  return {
    runtime: plan.runtime,
    programArguments: plan.programArguments,
    install: async () => {
      if (containerBlock) {
        throw new Error([containerBlock.message, ...containerBlock.hints].join("\n"));
      }
      await installDurableServiceCli({
        env: runtime.env,
        replacement: durableCliReplacement,
        verify: () => params.service.isLoaded({ env: process.env }),
        warn: (message) => params.warn(message, "Gateway service"),
        install: (beforeMutation, beforeRecovery) =>
          params.service.install({
            env: process.env,
            stdout: params.stdout ?? process.stdout,
            ...plan,
            runtimePinUpdate,
            beforeMutation,
            beforeRecovery,
          }),
      });
      await installGatewayTerminalCli({
        env: runtime.env,
        command: plan,
        warn: (message) => params.warn(message, "Terminal command"),
      });
    },
  };
}
