import path from "node:path";
import { isStandaloneRuntimeExecutable } from "../../../cli-invocation.mjs";
import {
  normalizePathForComparison,
  resolveConfigPath,
  resolveStateDir,
} from "../../config/paths.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { resolveOpenClawWrapperPath } from "../../daemon/program-args.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceCommandSnapshot,
} from "../../daemon/service-types.js";
import { resolveManagedGatewayServiceCommand } from "../../daemon/service-types.js";
import { loadGlobalRuntimeDotEnvFiles } from "../../infra/dotenv-global.js";
import { formatGatewayCandidateUrl } from "../../node-host/gateway-candidate-connection.js";
import { formatCliCommand } from "../command-format.js";
import { quoteCliArg, quotePowerShellArg } from "../quote-cli-arg.js";

export {
  checkNodeServiceConfig,
  classifyNodeRunLauncher,
  formatNodeStateSelectors,
  gatewayComparisonUrl,
  readInstalledGatewayEndpoint,
  relativeConfigPath,
  resolveStartupEnv,
  resolveUnsavedNodeWrapper,
};

function readGatewayEndpoint(args: readonly string[]) {
  const run = args.findIndex((arg, index) => arg === "node" && args[index + 1] === "run");
  if (run < 0) {
    return undefined;
  }
  const endpoint: string[] = [];
  for (let index = run + 2; index < args.length; index++) {
    const arg = args[index]!;
    if (/^--(?:host|port|context-path|tls-fingerprint)=/u.test(arg)) {
      return undefined;
    }
    if (["--host", "--port", "--context-path", "--tls-fingerprint"].includes(arg)) {
      endpoint.push(arg, args[++index] ?? "");
    } else if (arg === "--tls" || arg === "--no-tls") {
      endpoint.push(arg);
    }
  }
  return endpoint.includes("--host") ? endpoint : undefined;
}

function gatewayComparisonUrl(gateway: { host?: string; port?: number; contextPath?: string }) {
  try {
    return new URL(formatGatewayCandidateUrl({ ...gateway, tls: false }));
  } catch {
    return undefined;
  }
}

function readInstalledGatewayEndpoint(installed: readonly string[] | undefined) {
  const endpoint = installed ? readGatewayEndpoint(installed) : undefined;
  if (!endpoint) {
    return undefined;
  }
  const values = new Map<string, string>();
  const selection: boolean[] = [];
  for (let index = 0; index < endpoint.length; index++) {
    const arg = endpoint[index]!;
    if (arg === "--tls" || arg === "--no-tls") {
      selection.push(arg === "--tls");
    } else {
      values.set(arg, endpoint[++index]!);
    }
  }
  const tlsFingerprint = values.get("--tls-fingerprint");
  const tls = tlsFingerprint ? true : selection.length === 1 ? selection[0] : undefined;
  return {
    url: gatewayComparisonUrl({
      host: values.get("--host"),
      port: Number(values.get("--port")),
      contextPath: values.get("--context-path"),
    }),
    tls,
    tlsFingerprint,
  };
}

function formatNodeStateSelectors(
  env: Record<string, string | undefined>,
  stateDir: string,
  configPath: string,
  defaultConfigPath = resolveConfigPath({}, stateDir),
): string[] {
  return [
    ...(env.OPENCLAW_HOME ? [`OPENCLAW_HOME=${quoteCliArg(env.OPENCLAW_HOME)}`] : []),
    ...(env.OPENCLAW_STATE_DIR ? [`OPENCLAW_STATE_DIR=${quoteCliArg(stateDir)}`] : []),
    ...(normalizePathForComparison(configPath) !== normalizePathForComparison(defaultConfigPath)
      ? [`OPENCLAW_CONFIG_PATH=${quoteCliArg(configPath)}`]
      : []),
  ];
}

function resolveStartupEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const startupEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined),
  );
  loadGlobalRuntimeDotEnvFiles({
    env: startupEnv,
    stateEnvPath: path.join(resolveStateDir(env), ".env"),
  });
  return startupEnv;
}

function relativeConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  const selector = env.OPENCLAW_CONFIG_PATH?.trim();
  return selector && !path.isAbsolute(selector) && !selector.startsWith("~") ? selector : undefined;
}

function checkNodeServiceConfig(
  serviceEnv: NodeJS.ProcessEnv,
  managed: GatewayServiceCommandSnapshot,
  effective: Pick<
    GatewayServiceCommandConfig,
    "programArguments" | "workingDirectory" | "managedOverrides" | "environment"
  > | null,
): "unknown" | "same" | { message: string; hints: string[] } {
  const effectiveWorkingDirectory = effective?.workingDirectory;
  const launchOverride = effective?.managedOverrides?.launcher;
  const launcher = classifyNodeRunLauncher(effective?.programArguments ?? managed.programArguments);
  if (
    launchOverride === "command" ||
    managed.environment?.OPENCLAW_WRAPPER?.trim() ||
    (launcher && launcher.kind !== "standalone")
  ) {
    return "unknown";
  }
  const startupEnv = resolveStartupEnv(serviceEnv);
  const relative = relativeConfigPath(startupEnv);
  if (
    relative &&
    (!managed.workingDirectory ||
      launchOverride ||
      effectiveWorkingDirectory !== managed.workingDirectory)
  ) {
    return "unknown";
  }
  const serviceConfig =
    relative && managed.workingDirectory
      ? path.resolve(managed.workingDirectory, relative)
      : resolveConfigPath(startupEnv);
  const shellConfig = resolveConfigPath(process.env);
  const canonical = (file: string) => {
    const real = normalizePathForComparison(file);
    return real !== path.resolve(file)
      ? real
      : path.join(normalizePathForComparison(path.dirname(file)), path.basename(file));
  };
  if (canonical(serviceConfig) === canonical(shellConfig)) {
    return "same";
  }
  const installed = effective?.environment ?? managed.environment ?? {};
  const cloudflare =
    installed.CF_ACCESS_CLIENT_ID || installed.CF_ACCESS_CLIENT_SECRET
      ? "set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in this shell, then "
      : "";
  const carried = (
    ["OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"] as const
  ).flatMap((key) => {
    const value = installed[key];
    const active =
      key === "OPENCLAW_ALLOW_INSECURE_PRIVATE_WS" ? value === "1" : Boolean(value?.trim());
    return value && active ? [`${key}=${quoteCliArg(value)}`] : [];
  });
  return {
    message: `The node service reads its config from ${serviceConfig}, but this shell uses ${shellConfig}. The service was not changed.`,
    hints: [
      `To keep the service's config, ${process.platform === "win32" ? `run $env:OPENCLAW_CONFIG_PATH = ${quotePowerShellArg(serviceConfig)} in PowerShell, or set "OPENCLAW_CONFIG_PATH=${serviceConfig}" in Command Prompt,` : `set OPENCLAW_CONFIG_PATH=${quoteCliArg(serviceConfig)}`} and run the command again. Set it the same way when you change the node's settings, such as with ${formatCliCommand("openclaw config set")}.`,
      `To use ${shellConfig} instead, ${cloudflare}run ${formatCliCommand("openclaw node uninstall")}. Once that succeeds, run ${formatCliCommand("openclaw node install")}${carried.length ? ` with ${carried.join(" ")} set, as the current service has` : ""}. If OPENCLAW_CONFIG_PATH is set in a file the service reads, such as node.systemd.env or .env in the state directory, change it there first.`,
    ],
  };
}

export async function findNodeServiceConfigMismatch(): Promise<string | undefined> {
  const command = await resolveNodeService().readCommand(process.env);
  const managed = resolveManagedGatewayServiceCommand(command);
  if (!managed) {
    return undefined;
  }
  const serviceEnv = mergeGatewayServiceEnv(process.env, command);
  if (
    normalizePathForComparison(resolveStateDir(serviceEnv)) !==
    normalizePathForComparison(resolveStateDir(process.env))
  ) {
    return undefined;
  }
  const check = checkNodeServiceConfig(serviceEnv, managed, command);
  return typeof check === "object" ? [check.message, ...check.hints].join("\n") : undefined;
}

function classifyNodeRunLauncher(
  programArguments: readonly string[] | undefined,
): { launcher: string; kind: "standalone" | "wrapper" | "unidentified" } | undefined {
  const [launcher, command, action] = programArguments ?? [];
  if (!launcher || command !== "node" || action !== "run" || !path.isAbsolute(launcher)) {
    return undefined;
  }
  try {
    return { launcher, kind: isStandaloneRuntimeExecutable(launcher) ? "standalone" : "wrapper" };
  } catch {
    return { launcher, kind: "unidentified" };
  }
}

async function resolveUnsavedNodeWrapper(
  existing: ReturnType<typeof classifyNodeRunLauncher>,
  runtimeChosen: boolean,
): Promise<{ path?: string; refusal?: string }> {
  if (!existing || existing.kind === "standalone") {
    return {};
  }
  const { launcher } = existing;
  const choose = `Set OPENCLAW_WRAPPER to the wrapper to keep using one, or to an empty value to start OpenClaw directly (on Windows a single space, such as set "OPENCLAW_WRAPPER= " in Command Prompt), then run ${formatCliCommand("openclaw node install --force")} again.`;
  if (existing.kind === "unidentified") {
    return {
      refusal: `Node service starts through ${launcher}, which could not be identified as a wrapper or an OpenClaw build. ${choose}`,
    };
  }
  try {
    return { path: await resolveOpenClawWrapperPath(launcher) };
  } catch {
    if (runtimeChosen) {
      return {};
    }
    return {
      refusal: `Node service starts through ${launcher}, which is no longer an executable file. ${choose}`,
    };
  }
}
