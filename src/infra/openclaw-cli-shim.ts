import fs from "node:fs/promises";
import path from "node:path";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { resolveStateDir } from "../config/paths.js";
import { quoteCmdScriptArg } from "../daemon/cmd-argv.js";
import { renderCmdSetAssignment } from "../daemon/cmd-set.js";
import { GATEWAY_SERVICE_RUNTIME_PID_ENV } from "../daemon/constants.js";
import { runExec } from "../process/exec.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { buildAgentGitShimInstallCommand } from "./agent-git-shim-install.js";
import { AGENT_GITHUB_SHIM } from "./agent-github-shim.js";
import { writeTextAtomic } from "./json-files.js";
import {
  resolveCurrentOpenClawCliInvocation,
  type OpenClawCliInvocation,
} from "./openclaw-cli-invocation.js";
import { resolveStableNodePath } from "./stable-node-path.js";
import { SUPERVISOR_HINT_ENV_VARS } from "./supervisor-markers.js";
import { encodeWindowsLauncherScript } from "./windows-launcher-encoding.js";

const AGENT_CLI_BIN_DIR = path.join("tmp", "agent-cli");
const AGENT_GIT_BIN_DIR = path.join("tmp", "agent-git");
const AGENT_GITHUB_BIN_DIR = path.join("tmp", "agent-github");
// How a CLI or nested Gateway finds, authenticates to, and supervises the running Gateway.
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
  (): { binDir?: string; gitBinDir?: string; githubBinDir?: string } => ({}),
  (state) => {
    state.binDir = undefined;
    state.gitBinDir = undefined;
    state.githubBinDir = undefined;
  },
);

/**
 * Materialize the exact running Gateway CLI as an agent-visible PATH command.
 * The generated launcher is a runtime tool contract, not persisted product state.
 */
export async function prepareGatewayAgentCliShim(
  options: {
    env?: NodeJS.ProcessEnv;
    invocation?: OpenClawCliInvocation;
    onUnavailable?: (error: unknown) => void;
    platform?: NodeJS.Platform;
    stateDir?: string;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const invocation = options.invocation ?? resolveCurrentOpenClawCliInvocation([]);
  // The launcher outlives this process: a version-pinned interpreter (Homebrew
  // Cellar) is removed by the next runtime upgrade and strands every shim call
  // until the Gateway restarts, so prefer an upgrade-stable path when one exists.
  const command = await resolveStableNodePath(invocation.command);
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  const binDir = path.join(options.stateDir ?? resolveStateDir(env), AGENT_CLI_BIN_DIR);
  const executablePath = path.join(binDir, platform === "win32" ? "openclaw.cmd" : "openclaw");
  const args = [...invocation.args, ...(profile ? ["--profile", profile] : [])];
  const context = { delayedExpansion: false };
  const render = (entries: [string, string][]) =>
    entries.map(([key, value]) =>
      platform === "win32"
        ? renderCmdSetAssignment(key, value, context)
        : `export ${key}=${quoteCliArg(value)}`,
    );
  const environment = render(Object.entries(invocation.env ?? {}));
  // Exec children do not inherit Gateway identity. Grant it back only while the caller
  // still selects this Gateway's state, so a scratch state never reaches this Gateway;
  // a value the caller set on purpose wins.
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
          // Own expansion before assigning source paths or forwarding literal user bangs.
          "@echo off",
          "setlocal DisableDelayedExpansion",
          ...environment,
          ...(identity.length > 0
            ? [
                // Windows paths cannot contain quotes, so the caller's values cannot end the operand.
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

  await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
  await fs.chmod(binDir, 0o700).catch(() => undefined);
  if (platform === "win32") {
    // cmd.exe reads .cmd files in the active OEM code page, so preserve the
    // existing Windows launcher encoding contract before atomically publishing.
    let encodedContent: Buffer;
    try {
      encodedContent = encodeWindowsLauncherScript({ format: "cmd", content });
    } catch (error) {
      // An unrepresentable path must not turn an optional agent command into a
      // Gateway startup failure. Leave any existing file untouched and keep it
      // out of the process PATH because it may contain stale invocation data.
      gatewayAgentCliState.binDir = undefined;
      options.onUnavailable?.(error);
      return;
    }
    await replaceFileAtomic({
      filePath: executablePath,
      content: encodedContent,
      mode: 0o700,
      dirMode: 0o700,
      copyFallbackOnPermissionError: true,
      syncTempFile: false,
      syncParentDir: false,
      tempPrefix: "openclaw-agent-cli",
    });
  } else {
    await writeTextAtomic(executablePath, content, {
      mode: 0o700,
      dirMode: 0o700,
      durable: false,
      tempPrefix: "openclaw-agent-cli",
    });
  }
  gatewayAgentCliState.binDir = binDir;
  if (platform !== "win32") {
    const gitBinDir = path.join(resolveStateDir(env), AGENT_GIT_BIN_DIR);
    await runExec("/bin/sh", ["-c", buildAgentGitShimInstallCommand(gitBinDir)], {
      timeoutMs: 10_000,
    });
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

/** Withhold Gateway identity from an exec child once the Gateway CLI launcher can grant it back. */
export function omitGatewayIdentityEnv(env: Record<string, string>): Record<string, string> {
  if (!gatewayAgentCliState.binDir) {
    return env;
  }
  for (const key of GATEWAY_IDENTITY_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/** Contains only the portable Git tool; safe to mount read-only inside a sandbox. */
export const getGatewayAgentGitBinDir = () => gatewayAgentCliState.gitBinDir;

export const getGatewayAgentGitHubBinDir = () => gatewayAgentCliState.githubBinDir;

/** Clear a prepared launcher after startup failure; normal Gateway close resets it globally. */
export function clearGatewayAgentCliShim(): void {
  gatewayAgentCliState.binDir = undefined;
  gatewayAgentCliState.gitBinDir = undefined;
  gatewayAgentCliState.githubBinDir = undefined;
}

/** Prepend the prepared Gateway CLI ahead of operator-configured exec PATH entries. */
export function mergeGatewayAgentCliPath(configured?: string[]): string[] | undefined {
  const merged = normalizeUniqueStringEntries([
    ...(gatewayAgentCliState.binDir ? [gatewayAgentCliState.binDir] : []),
    ...(gatewayAgentCliState.gitBinDir ? [gatewayAgentCliState.gitBinDir] : []),
    ...(configured ?? []),
  ]);
  return merged.length > 0 ? merged : undefined;
}

/** Drop the Gateway-local CLI shim, e.g. before judging operator PATH entries for remote hosts. */
export function omitGatewayAgentCliPath(entries: readonly string[]): string[] {
  return entries.filter(
    (entry) => entry !== gatewayAgentCliState.binDir && entry !== gatewayAgentCliState.gitBinDir,
  );
}
