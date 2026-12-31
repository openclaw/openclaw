import fs from "node:fs/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { withTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { parseClaudeCodeVersion } from "./claude-code-version-requirement.js";
import { supportsClaudeDynamicSystemPromptSections } from "./cli-shared.js";
import { resolveClaudeTerminalExecutable } from "./session-catalog-executable.js";

const log = createSubsystemLogger("anthropic-cli-version");

type VersionProbe = {
  key: string | undefined;
  version: string | undefined;
  result: Promise<string | undefined>;
};

async function readExecutableIdentity(executable: string): Promise<string> {
  const realPath = await fs.realpath(executable);
  const stat = await fs.stat(realPath);
  return JSON.stringify([executable, realPath, stat.mtimeMs, stat.size]);
}

export function createClaudeCodeVersionProbe(api: OpenClawPluginApi) {
  let current: VersionProbe | undefined;
  const probe = async (executable: string | undefined, initialFailure: string) => {
    let failure = initialFailure;
    try {
      if (executable) {
        failure = "probe-error";
        const result = await withTimeout(
          api.runtime.system.runCommandWithTimeout([executable, "--version"], {
            timeoutMs: resolveTimeoutMs("plugin.anthropic.cli-version-probe", 1_500, api.config),
            killProcessTree: true,
            killGraceMs: resolveTimeoutMs(
              "plugin.anthropic.cli-version-kill-grace",
              100,
              api.config,
            ),
            maxOutputBytes: { stdout: 1_024, stderr: 1_024 },
            terminateOnOutputLimit: true,
          }),
          resolveTimeoutMs("plugin.anthropic.cli-version-probe", 1_500, api.config),
        );
        failure = "command-failed";
        if (result.code === 0 && !result.outputLimitExceeded) {
          const version = parseClaudeCodeVersion(result.stdout);
          if (version) {
            return version;
          }
          failure = "unparseable-output";
        }
      }
    } catch {}
    log.warn(
      `Claude Code version probe: ${failure}; OAuth requests keep the built-in version floor`,
    );
    return undefined;
  };
  const resolveVersion = async () => {
    let executable: string | undefined;
    let key: string | undefined;
    let failure = "executable-missing";
    try {
      executable = resolveClaudeTerminalExecutable(process.env, {
        pathStrategy: "direct",
      })?.executable;
      if (executable) {
        failure = "probe-error";
        key = await withTimeout(
          readExecutableIdentity(executable),
          resolveTimeoutMs("plugin.anthropic.cli-version-probe", 1_500, api.config),
        );
      }
      if (current && current.key === key) {
        return current.result;
      }
      if (
        key &&
        resolveClaudeTerminalExecutable(process.env, { pathStrategy: "direct" })?.executable !==
          executable
      ) {
        key = undefined;
      }
    } catch {
      key = undefined;
      failure = "probe-error";
    }
    const next: VersionProbe = {
      key,
      version: undefined,
      result: probe(key ? executable : undefined, failure).then((version) => {
        next.version = version;
        return version;
      }),
    };
    current = next;
    return next.result;
  };
  return {
    resolveVersion,
    ensureDynamicSystemPromptSectionsSupport: async () => {
      await resolveVersion();
    },
    supportsDynamicSystemPromptSections: () =>
      supportsClaudeDynamicSystemPromptSections(current?.version),
  };
}
