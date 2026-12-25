import { formatRecoveryCommand } from "../cli/command-format.js";
import { formatInvalidPortOption } from "../cli/error-format.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { isGatewayDaemonRuntime } from "./daemon-runtime.js";
import { isNodeManagerChoice, isOnboardFlow, type OnboardOptions } from "./onboard-types.js";

const GATEWAY_BIND_CHOICES = ["loopback", "tailnet", "lan", "auto", "custom"] as const;

export function existingRosterMessage(opts: Pick<OnboardOptions, "json">) {
  const command = "openclaw agents team create";
  return `An agent roster already exists. Use \`${opts.json ? command : formatRecoveryCommand(command)}\` to add a team.`;
}

export function rejectOnboardingOption(
  opts: { json?: boolean },
  runtime: RuntimeEnv,
  message: string,
): false {
  if (opts.json) {
    writeRuntimeJson(runtime, { ...formatCliJsonFailure(message), phase: "options", message });
  }
  runtime.error(message);
  runtime.exit(1);
  return false;
}

export function parseOnboardingGatewayBindDisplay(
  value: unknown,
  opts: { json?: boolean },
  runtime: RuntimeEnv,
): OnboardOptions["gatewayBindDisplay"] | false {
  if (value === undefined) {
    return undefined;
  }
  const bind = GATEWAY_BIND_CHOICES.find((choice) => choice === value);
  if (bind !== undefined) {
    return bind;
  }
  return rejectOnboardingOption(
    opts,
    runtime,
    `Invalid --gateway-bind-display ${JSON.stringify(value)}. Use ${GATEWAY_BIND_CHOICES.map((choice) => JSON.stringify(choice)).join(", ")}.`,
  );
}

export function validateOnboardingChoiceOptions(
  opts: OnboardOptions,
  runtime: RuntimeEnv,
): boolean {
  const reject = (message: string) => rejectOnboardingOption(opts, runtime, message);
  const choiceValidations: Array<readonly [string, string | undefined, readonly string[]]> = [
    ["--gateway-bind", opts.gatewayBind, GATEWAY_BIND_CHOICES],
    ["--gateway-auth", opts.gatewayAuth, ["token", "password"]],
    ["--tailscale", opts.tailscale, ["off", "serve", "funnel"]],
    [
      "--custom-compatibility",
      opts.customCompatibility,
      ["openai", "openai-responses", "anthropic"],
    ],
  ];
  for (const [flag, value, allowed] of choiceValidations) {
    if (value !== undefined && !allowed.includes(value)) {
      return reject(
        `Invalid ${flag} ${JSON.stringify(value)}. Use ${allowed.map((choice) => JSON.stringify(choice)).join(", ")}.`,
      );
    }
  }
  if (parseOnboardingGatewayBindDisplay(opts.gatewayBindDisplay, opts, runtime) === false) {
    return false;
  }
  if (opts.flow !== undefined && !isOnboardFlow(opts.flow)) {
    return reject('Invalid --flow. Use "quickstart", "advanced", "manual", or "import".');
  }
  if (opts.daemonRuntime !== undefined && !isGatewayDaemonRuntime(opts.daemonRuntime)) {
    return reject('Invalid --daemon-runtime. Use "node", "bun", or "standalone".');
  }
  if (opts.nodeManager !== undefined && !isNodeManagerChoice(opts.nodeManager)) {
    return reject('Invalid --node-manager. Use "npm", "pnpm", or "bun".');
  }
  if (
    opts.gatewayPort !== undefined &&
    (!Number.isFinite(opts.gatewayPort) || opts.gatewayPort <= 0 || opts.gatewayPort > 65_535)
  ) {
    return reject(formatInvalidPortOption("--gateway-port"));
  }
  return true;
}
