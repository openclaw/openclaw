import { existsSync } from "node:fs";
import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getCommandPositionalsWithRootOptions } from "../infra/cli-root-options.js";
import { deriveGlobalDotEnvPaths } from "../infra/dotenv-global-paths.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { resolveEffectiveHomeDir } from "../infra/home-dir.js";
import { PROXY_ENV_KEYS as CLI_PROXY_ENV_KEYS } from "../infra/net/proxy-env.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import type {
  resolveManifestCommandAliasOwner,
  resolveManifestCliCommandSurfaceOwner,
  resolveManifestToolOwner,
} from "../plugins/manifest-command-aliases.runtime.js";
import { isRemoteAgentDispatchInvocation, resolveCliArgvInvocation } from "./argv-invocation.js";
import { isSimpleCommandHelpInvocation, rewriteUpdateFlagArgv } from "./argv.js";
import {
  resolveCliCommandPathPolicy,
  resolveCliNetworkProxyPolicy,
} from "./command-path-policy.js";
import { isReservedNonPluginCommandRoot } from "./command-registration-policy.js";
import {
  consumeGatewayFastPathRootOptionToken,
  consumeGatewayRunOptionToken,
} from "./gateway-run-argv.js";
import { getCoreCliCommandDescriptors } from "./program/core-command-descriptors.js";
import { getSubCliCommandMetadata } from "./program/subcli-command-metadata.js";
import type { BareRootLaunchTarget } from "./run-main.gateway-types.js";

export const TUI_REQUIRES_TTY =
  "OpenClaw TUI needs an interactive TTY. Use `openclaw agent --local ...` for automation.";

export function requireInteractiveTty(message: string): boolean {
  if (process.stdin.isTTY && process.stdout.isTTY) {
    return true;
  }
  console.error(message);
  process.exitCode = 1;
  return false;
}

const ROOT_HELP_ALIASES = new Set(["help"]);
const SETUP_ONBOARD_CONFIGURE_HELP_COMMANDS = new Set(["setup", "onboard", "configure"]);
const BARE_PARENT_DEFAULT_HELP_COMMANDS = new Set([
  ...getCoreCliCommandDescriptors()
    .filter((descriptor) => descriptor.parentDefaultHelp)
    .map((descriptor) => descriptor.name),
  ...getSubCliCommandMetadata()
    .filter((descriptor) => descriptor.parentDefaultHelp)
    .map((descriptor) => descriptor.name),
]);
export async function loadCliStartupDotEnv(
  invocation: ReturnType<typeof resolveCliArgvInvocation>,
  loadGlobalEnv: boolean,
): Promise<void> {
  if (isRemoteAgentDispatchInvocation(invocation)) {
    const { loadGatewayDispatchCliDotEnv } = await import("./gateway-dispatch-dotenv.js");
    await loadGatewayDispatchCliDotEnv();
  } else {
    const { loadCliDotEnv } = await import("./dotenv.js");
    loadCliDotEnv({ loadGlobalEnv });
  }
}

export function shouldLoadCliDotEnv(loadGlobalEnv: boolean): boolean {
  const cwd = tryProcessCwd();
  if (cwd && existsSync(path.join(cwd, ".env"))) {
    return true;
  }
  if (!loadGlobalEnv) {
    return false;
  }
  const stateEnvPath = path.join(resolveStateDir(), ".env");
  // Soft home resolution: the gate must not throw when no HOME/USERPROFILE/OPENCLAW_HOME
  // is available (e.g. a minimal container with an explicit absolute state dir). The
  // gateway.env fallback is skipped in that case, matching the loader's own guard.
  const { globalEnvPaths, gatewayEnvPath } = deriveGlobalDotEnvPaths({
    stateEnvPath,
    home: resolveEffectiveHomeDir(),
    env: process.env,
  });
  return [...globalEnvPaths, ...(gatewayEnvPath ? [gatewayEnvPath] : [])].some((filePath) =>
    existsSync(filePath),
  );
}

export function isGatewayRunFastPathArgv(argv: string[]): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  if (invocation.hasHelpOrVersion) {
    return false;
  }
  const args = argv.slice(2);
  let sawGateway = false;
  let sawRun = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--") {
      return false;
    }
    const rootConsumed = consumeGatewayFastPathRootOptionToken(args, index);
    if (rootConsumed > 0) {
      index += rootConsumed - 1;
      continue;
    }
    if (!sawGateway) {
      if (arg !== "gateway") {
        return false;
      }
      sawGateway = true;
      continue;
    }
    const consumed = consumeGatewayRunOptionToken(args, index);
    if (consumed > 0) {
      index += consumed - 1;
      continue;
    }
    if (!sawRun && arg === "run") {
      sawRun = true;
      continue;
    }
    return false;
  }

  return sawGateway;
}

export function isAgentExecInvocation(commandPath: string[]): boolean {
  return commandPath[0] === "agent" && commandPath[1] === "exec";
}

function isBareParentDefaultHelpArgv(argv: string[]): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  const [primary, extra] = invocation.commandPath;
  return !invocation.hasHelpOrVersion && primary !== undefined && extra === undefined
    ? BARE_PARENT_DEFAULT_HELP_COMMANDS.has(primary)
    : false;
}

export function shouldEnsureCliPath(argv: string[]): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  if (
    invocation.hasHelpOrVersion ||
    shouldHandleBareRoot(argv) ||
    isBareParentDefaultHelpArgv(argv)
  ) {
    return false;
  }
  return resolveCliCommandPathPolicy(invocation.commandPath).ensureCliPath;
}

export function shouldUseRootHelpFastPath(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  return (
    env.OPENCLAW_DISABLE_CLI_STARTUP_HELP_FAST_PATH !== "1" &&
    (invocation.isRootHelpInvocation ||
      (invocation.commandPath.length === 1 &&
        ROOT_HELP_ALIASES.has(invocation.commandPath[0] ?? "") &&
        invocation.hasHelpOrVersion))
  );
}

export function shouldUseSetupOnboardConfigureHelpFastPath(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.OPENCLAW_DISABLE_CLI_STARTUP_HELP_FAST_PATH === "1") {
    return false;
  }
  return isSimpleCommandHelpInvocation(argv, SETUP_ONBOARD_CONFIGURE_HELP_COMMANDS);
}

export function shouldHandleBareRoot(argv: string[]): boolean {
  return (
    getCommandPositionalsWithRootOptions(argv, {
      commandPath: [],
      maxPositionals: 1,
      mode: "command-path",
    })?.length === 0
  );
}

export function shouldStartProxyForCli(argv: string[]): boolean {
  const policyArgv = rewriteUpdateFlagArgv(argv);
  const invocation = resolveCliArgvInvocation(policyArgv);
  const [primary] = invocation.commandPath;
  if (invocation.hasHelpOrVersion || !primary) {
    return false;
  }
  if (isBareParentDefaultHelpArgv(policyArgv)) {
    return false;
  }
  return resolveCliNetworkProxyPolicy(policyArgv) === "default";
}

/** Bare `openclaw` has no command path, so its launch target decides the TTY rule and proxy routing. */
export function resolveBareRootLaunchPolicy(target: BareRootLaunchTarget): {
  ttyMessage: string;
  startProxy: boolean;
} {
  if (target.kind === "remote-gateway-inference") {
    return {
      ttyMessage:
        "Remote Gateway inference setup needs an interactive TTY. Re-run `openclaw` in a terminal connected to this Gateway.",
      startProxy: false,
    };
  }
  if (target.kind === "onboarding") {
    // Onboarding probes providers from this process, like `openclaw onboard`.
    return {
      ttyMessage: target.classic
        ? "OpenClaw config is invalid. Run `openclaw doctor --fix` before onboarding."
        : "Onboarding needs an interactive TTY. Use `openclaw onboard --non-interactive --accept-risk ...` for automation.",
      startProxy: true,
    };
  }
  // The local TUI runs the agent here, like `tui --local`; a Gateway-bound TUI keeps
  // its direct control-plane connection.
  return { ttyMessage: TUI_REQUIRES_TTY, startProxy: target.local };
}

export function isDebugProxyCaptureEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isTruthyEnvValue(env.OPENCLAW_DEBUG_PROXY_ENABLED) ||
    isTruthyEnvValue(env.OPENCLAW_DEBUG_PROXY_REQUIRE)
  );
}

export function shouldBootstrapCliProxyBeforeFastPath(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isDebugProxyCaptureEnvEnabled(env)) {
    return true;
  }
  return CLI_PROXY_ENV_KEYS.some((key) => normalizeOptionalString(env[key]) !== undefined);
}

function formatExcludedPluginCommand(command: string, owner: string): string {
  return owner === command
    ? `The \`openclaw ${command}\` command is unavailable because ` +
        `\`plugins.allow\` excludes "${command}". Add "${command}" to ` +
        `\`plugins.allow\` if you want that bundled plugin CLI surface.`
    : `"${command}" is not a plugin; it is a command provided by the ` +
        `"${owner}" plugin. Add "${owner}" to \`plugins.allow\` ` +
        `instead of "${command}".`;
}

export function resolveMissingPluginCommandMessage(
  pluginId: string,
  config?: OpenClawConfig,
  options?: {
    resolveCommandAliasOwner?: typeof resolveManifestCommandAliasOwner;
    resolveToolOwner?: typeof resolveManifestToolOwner;
    resolveCliCommandSurfaceOwner?: typeof resolveManifestCliCommandSurfaceOwner;
  },
): string | null {
  const normalizedPluginId = normalizeLowercaseStringOrEmpty(pluginId);
  if (!normalizedPluginId) {
    return null;
  }
  const allow =
    Array.isArray(config?.plugins?.allow) && config.plugins.allow.length > 0
      ? config.plugins.allow
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => normalizeOptionalLowercaseString(entry))
          .filter(Boolean)
      : [];
  const commandAlias = options?.resolveCommandAliasOwner?.({
    command: normalizedPluginId,
    config,
  });
  const parentPluginId = commandAlias?.pluginId;
  if (parentPluginId) {
    if (allow.length > 0 && !allow.includes(parentPluginId)) {
      return formatExcludedPluginCommand(normalizedPluginId, parentPluginId);
    }
    if (config?.plugins?.entries?.[parentPluginId]?.enabled === false) {
      return (
        `The \`openclaw ${normalizedPluginId}\` command is unavailable because ` +
        `\`plugins.entries.${parentPluginId}.enabled=false\`. Re-enable that entry if you want ` +
        "the bundled plugin command surface."
      );
    }
    if (
      commandAlias.kind !== "runtime-slash" &&
      commandAlias.enabledByDefault !== true &&
      config?.plugins?.entries?.[parentPluginId]?.enabled !== true
    ) {
      return (
        `The \`openclaw ${normalizedPluginId}\` command is provided by the ` +
        `"${parentPluginId}" plugin, but that bundled plugin is disabled by default. Run ` +
        `\`openclaw plugins enable ${parentPluginId}\` to enable that CLI surface.`
      );
    }
    if (commandAlias.kind === "runtime-slash") {
      const cliHint = commandAlias.cliCommand
        ? `Use \`openclaw ${commandAlias.cliCommand}\` for related CLI operations, or `
        : "Use ";
      return (
        `"${normalizedPluginId}" is a runtime slash command (/${normalizedPluginId}), not a CLI command. ` +
        `It is provided by the "${parentPluginId}" plugin. ` +
        `${cliHint}\`/${normalizedPluginId}\` in a chat session.`
      );
    }
  }

  if (isReservedNonPluginCommandRoot(normalizedPluginId)) {
    return null;
  }

  const toolOwner = options?.resolveToolOwner?.({
    toolName: normalizedPluginId,
    config,
  });
  if (toolOwner) {
    // Availability metadata does not override the owning plugin's allowlist or disablement.
    const ownerEnabled =
      config?.plugins?.entries?.[toolOwner.pluginId]?.enabled !== false &&
      (allow.length === 0 || allow.includes(toolOwner.pluginId));
    if (ownerEnabled) {
      // Per-account / per-tool runtime gates (e.g. Feishu's
      // channels.feishu.enabled / tools.<x> toggles) are not declarable as
      // manifest configSignals, so a positive manifest-availability signal
      // proves "could be loaded if config permits", not "currently registered".
      // Soften the wording when the runtime resolver could only prove
      // manifest-level ownership.
      if (toolOwner.availability === "manifest-only") {
        return (
          `"${normalizedPluginId}" may be provided by the "${toolOwner.pluginId}" plugin ` +
          `as an agent tool, not a CLI subcommand. ` +
          "Run `openclaw --help` to see available CLI subcommands."
        );
      }
      return (
        `"${normalizedPluginId}" is an agent tool available from the "${toolOwner.pluginId}" plugin, ` +
        `not a CLI subcommand. Use it from an agent turn (model tool-use), not the CLI. ` +
        "Run `openclaw --help` to see available CLI subcommands."
      );
    }
  }

  if (allow.length > 0 && !allow.includes(normalizedPluginId)) {
    if (parentPluginId && allow.includes(parentPluginId)) {
      return null;
    }
    const cliCommandSurfaceOwner = options?.resolveCliCommandSurfaceOwner?.({
      command: normalizedPluginId,
      config,
    });
    const normalizedCliCommandSurfaceOwner =
      normalizeOptionalLowercaseString(cliCommandSurfaceOwner);
    if (!normalizedCliCommandSurfaceOwner) {
      return null;
    }
    if (allow.includes(normalizedCliCommandSurfaceOwner)) {
      return null;
    }
    return formatExcludedPluginCommand(normalizedPluginId, normalizedCliCommandSurfaceOwner);
  }
  if (config?.plugins?.entries?.[normalizedPluginId]?.enabled === false) {
    return (
      `The \`openclaw ${normalizedPluginId}\` command is unavailable because ` +
      `\`plugins.entries.${normalizedPluginId}.enabled=false\`. Re-enable that entry if you want ` +
      "the bundled plugin CLI surface."
    );
  }
  return null;
}
