import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { resolveStateDir } from "../config/paths.js";
import { quoteCmdScriptArg } from "../daemon/cmd-argv.js";
import { renderCmdSetAssignment } from "../daemon/cmd-set.js";
import { GATEWAY_SERVICE_RUNTIME_PID_ENV } from "../daemon/constants.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { installAgentGitShim } from "./agent-git-shim-install.js";
import { AGENT_GITHUB_SHIM } from "./agent-github-shim.js";
import { writeTextAtomic } from "./json-files.js";
import { resolveCurrentOpenClawCliInvocation } from "./openclaw-cli-invocation.js";
import { resolveStableNodePath } from "./stable-node-path.js";
import { SUPERVISOR_HINT_ENV_VARS } from "./supervisor-markers.js";

const AGENT_CLI_BIN_DIR = path.join("tmp", "agent-cli");
const AGENT_GIT_BIN_DIR = path.join("tmp", "agent-git");
const AGENT_GITHUB_BIN_DIR = path.join("tmp", "agent-github");
const GATEWAY_IDENTITY_ENV_KEYS = [
  ...SUPERVISOR_HINT_ENV_VARS,
  GATEWAY_SERVICE_RUNTIME_PID_ENV,
  "OPENCLAW_SERVICE_MANAGED_ENV_KEYS",
  "OPENCLAW_GATEWAY_PORT",
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
];
const GATEWAY_AGENT_CLI_STATE_KEY = Symbol.for("openclaw.gatewayAgentCliShim");
const gatewayAgentCliState = resolveGlobalSingleton(
  GATEWAY_AGENT_CLI_STATE_KEY,
  (): {
    binDir?: string;
    gitBinDir?: string;
    githubBinDir?: string;
    launcherPath?: string;
    launcherDir?: string;
  } => ({}),
  () => clearGatewayAgentCliShim(),
);

export async function prepareGatewayAgentCliShim(): Promise<void> {
  clearGatewayAgentCliShim();
  const env = process.env;
  const platform = process.platform;
  const invocation = resolveCurrentOpenClawCliInvocation([]);
  const command = await resolveStableNodePath(invocation.command);
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  const binDir = path.join(resolveStateDir(env), AGENT_CLI_BIN_DIR);
  const executablePath = path.join(binDir, platform === "win32" ? "openclaw.cmd" : "openclaw");
  const instanceDir = path.join(binDir, "instances", randomUUID());
  const instancePath = path.join(instanceDir, path.basename(executablePath));
  const args = [...invocation.args, ...(profile ? ["--profile", profile] : [])];
  const context = { delayedExpansion: false };
  const render = (entries: [string, string][]) =>
    entries.map(([key, value]) =>
      platform === "win32"
        ? renderCmdSetAssignment(key, value, context)
        : `export ${key}=${quoteCliArg(value)}`,
    );
  const environment = render(Object.entries(invocation.env ?? {}));
  const identity = GATEWAY_IDENTITY_ENV_KEYS.flatMap((key) => {
    const value = env[key];
    if (!value) {
      return [];
    }
    const [assignment] = render([[key, value]]);
    return [
      platform === "win32"
        ? `if not defined ${key} ${assignment}`
        : `[ -n "\${${key}+x}" ] || ${assignment}`,
    ];
  });
  const selectedState = `${env.OPENCLAW_STATE_DIR ?? ""}|${env.OPENCLAW_CONFIG_PATH ?? ""}`;
  const content =
    platform === "win32"
      ? [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          ...environment,
          ...(identity.length > 0
            ? [
                `if not "%OPENCLAW_STATE_DIR%|%OPENCLAW_CONFIG_PATH%"=="${selectedState.replace(/%/g, "%%")}" goto launch`,
                ...identity,
                ":launch",
              ]
            : []),
          `${[command, ...args].map((arg) => quoteCmdScriptArg(arg, context)).join(" ")} %*`,
          "",
        ].join("\r\n")
      : `#!/bin/sh
set -eu
${[
  ...environment,
  ...(identity.length > 0
    ? [
        `if [ "\${OPENCLAW_STATE_DIR-}|\${OPENCLAW_CONFIG_PATH-}" = ${quoteCliArg(selectedState)} ]; then`,
        ...identity.map((line) => `  ${line}`),
        "fi",
      ]
    : []),
].join("\n")}
exec ${[command, ...args].map(quoteCliArg).join(" ")} "$@"
`;

  await fs.mkdir(instanceDir, { recursive: true, mode: 0o700 });
  await fs.chmod(binDir, 0o700).catch(() => undefined);
  await fs.chmod(instanceDir, 0o700).catch(() => undefined);
  await writeTextAtomic(instancePath, content, {
    mode: 0o700,
    dirMode: 0o700,
    durable: false,
    tempPrefix: "openclaw-agent-cli",
  });
  gatewayAgentCliState.launcherPath = instancePath;
  gatewayAgentCliState.launcherDir = instanceDir;
  const wrapper =
    platform === "win32"
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${quoteCmdScriptArg(instancePath, { delayedExpansion: false })} %*\r\n`
      : `#!/bin/sh\nset -eu\nexec ${quoteCliArg(instancePath)} "$@"\n`;
  await writeTextAtomic(executablePath, wrapper, {
    mode: 0o700,
    dirMode: 0o700,
    durable: false,
    tempPrefix: "openclaw-agent-cli-wrapper",
  });
  gatewayAgentCliState.binDir = binDir;
  if (platform !== "win32") {
    const gitBinDir = path.join(resolveStateDir(env), AGENT_GIT_BIN_DIR);
    await installAgentGitShim(gitBinDir, env.PATH ?? "");
    gatewayAgentCliState.gitBinDir = gitBinDir;

    const githubBinDir = path.join(resolveStateDir(env), AGENT_GITHUB_BIN_DIR);
    const githubBin = quoteCliArg(githubBinDir);
    const files = {
      gh: AGENT_GITHUB_SHIM,
      git: AGENT_GITHUB_SHIM,
      "bash-env": `case $PATH in ${githubBin}:*) ;; *) PATH=${githubBin}:$PATH ;; esac\n`,
    };
    for (const [name, script] of Object.entries(files)) {
      await writeTextAtomic(path.join(githubBinDir, name), script, {
        mode: 0o700,
        dirMode: 0o700,
        durable: false,
        tempPrefix: "openclaw-agent-github",
      });
    }
    gatewayAgentCliState.githubBinDir = githubBinDir;
  }
}

export function omitGatewayIdentityEnv(env: Record<string, string>): Record<string, string> {
  if (!gatewayAgentCliState.binDir) {
    return env;
  }
  for (const key of GATEWAY_IDENTITY_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

export const getGatewayAgentGitBinDir = () => gatewayAgentCliState.gitBinDir;

export const getGatewayAgentGitHubBinDir = () => gatewayAgentCliState.githubBinDir;

export function clearGatewayAgentCliShim(): void {
  const launcherPath = gatewayAgentCliState.launcherPath;
  const launcherDir = gatewayAgentCliState.launcherDir;
  if (!launcherPath || !launcherDir) {
    gatewayAgentCliState.binDir = undefined;
    gatewayAgentCliState.gitBinDir = undefined;
    gatewayAgentCliState.githubBinDir = undefined;
    return;
  }
  try {
    fsSync.unlinkSync(launcherPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }
  try {
    fsSync.rmdirSync(launcherDir);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") {
      throw error;
    }
  }
  gatewayAgentCliState.binDir = undefined;
  gatewayAgentCliState.gitBinDir = undefined;
  gatewayAgentCliState.githubBinDir = undefined;
  gatewayAgentCliState.launcherPath = undefined;
  gatewayAgentCliState.launcherDir = undefined;
}

export function mergeGatewayAgentCliPath(configured?: string[]): string[] | undefined {
  const merged = normalizeUniqueStringEntries([
    ...(gatewayAgentCliState.binDir ? [gatewayAgentCliState.binDir] : []),
    ...(gatewayAgentCliState.gitBinDir ? [gatewayAgentCliState.gitBinDir] : []),
    ...(configured ?? []),
  ]);
  return merged.length > 0 ? merged : undefined;
}

export function omitGatewayAgentCliPath(entries: readonly string[]): string[] {
  return entries.filter(
    (entry) => entry !== gatewayAgentCliState.binDir && entry !== gatewayAgentCliState.gitBinDir,
  );
}
