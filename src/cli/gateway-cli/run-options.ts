import type { Command } from "commander";
import { inheritOptionFromParent } from "../command-options.js";

export type GatewayRunOpts = Partial<
  Record<(typeof GATEWAY_RUN_VALUE_KEYS)[number], unknown> &
    Record<
      Exclude<(typeof GATEWAY_RUN_BOOLEAN_KEYS)[number], "claudeCliLogs" | "devAmbientChannels">,
      boolean
    >
> & {
  /** @deprecated Use ambientChannels. */
  devAmbientChannels?: boolean;
  /** @deprecated Use cliBackendLogs. */
  claudeCliLogs?: boolean;
};

const GATEWAY_RUN_VALUE_KEYS = [
  "port",
  "bind",
  "token",
  "auth",
  "password",
  "passwordFile",
  "tailscale",
  "wsLog",
  "rawStreamPath",
  "dangerouslyAllowWorkerMessagesAsUser",
] as const;

const GATEWAY_RUN_BOOLEAN_KEYS = [
  "tailscaleResetOnExit",
  "allowUnconfigured",
  "dev",
  "ambientChannels",
  "devAmbientChannels",
  "reset",
  "taskSupervisor",
  "updateCanary",
  "force",
  "verbose",
  "cliBackendLogs",
  "claudeCliLogs",
  "compact",
  "rawStream",
] as const;

export function resolveGatewayRunOptions(opts: GatewayRunOpts, command?: Command): GatewayRunOpts {
  const resolved: GatewayRunOpts = { ...opts };

  for (const key of GATEWAY_RUN_VALUE_KEYS) {
    const inherited = inheritOptionFromParent(command, key);
    resolved[key] = key === "wsLog" ? (inherited ?? resolved[key]) : (resolved[key] ?? inherited);
  }

  for (const key of GATEWAY_RUN_BOOLEAN_KEYS) {
    const inherited = inheritOptionFromParent<boolean>(command, key);
    resolved[key] = Boolean(resolved[key] || inherited);
  }

  return resolved;
}
