import { existsSync } from "node:fs";
import path from "node:path";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { formatConfigIssueLines } from "../config/issue-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { mergeDeep } from "../infra/deep-merge.js";
import { isPlainObject } from "../infra/plain-object.js";
import { readBoundedCliTextInput } from "./agent-message-input.js";

export type AgentExecCliOptions = {
  messageFile?: string;
  cwd?: string;
  stateDir?: string;
  config?: string;
  configOverride?: string[];
  isolated?: boolean;
  model?: string;
  thinking?: string;
  fallback?: string[];
  codeMode?: "direct" | "auto" | "code";
  localModelLean?: boolean;
  authEnvOnly?: boolean;
  timeout?: string;
  json?: boolean;
};

export async function resolveAgentExecPrompt(
  positionalMessage: string | undefined,
  messageFile: string | undefined,
): Promise<string> {
  const file = readNonBlankString(messageFile);
  if (positionalMessage !== undefined && file) {
    throw new Error("Use either the prompt argument or --message-file, not both.");
  }
  if (messageFile !== undefined && !file) {
    throw new Error("--message-file must not be empty.");
  }
  if (file) {
    return readBoundedCliTextInput(file);
  }
  if (!positionalMessage?.trim()) {
    throw new Error("Missing prompt. Pass text or use --message-file <path>.");
  }
  return positionalMessage;
}

function buildExecConfigDefaults(): OpenClawConfig {
  return {
    env: { shellEnv: { enabled: false } },
    agents: { defaults: { sandbox: { mode: "off" } } },
    tools: {
      profile: "coding",
      fs: { workspaceOnly: true },
      exec: { mode: "full" },
    },
  };
}

export async function resolveExecBaseConfig(
  opts: Pick<AgentExecCliOptions, "authEnvOnly" | "config" | "configOverride" | "isolated">,
): Promise<OpenClawConfig> {
  if (opts.configOverride?.length && opts.authEnvOnly === true) {
    throw new Error("--config-override cannot be combined with --auth-env-only.");
  }
  if (opts.config && (opts.isolated || opts.authEnvOnly === true)) {
    const conflicting = opts.isolated ? "--isolated" : "--auth-env-only";
    throw new Error(`--config cannot be combined with ${conflicting}.`);
  }
  if (opts.isolated || opts.authEnvOnly === true) {
    const { applyImplicitAgentRosterDefaults } = await import("../config/implicit-agent-roster.js");
    const { coerceConfig } = await import("../config/io.read-helpers.js");
    return coerceConfig(applyImplicitAgentRosterDefaults({}));
  }
  const { createConfigIO, getRuntimeConfigSnapshot } = await import("../config/io.js");
  const published = !opts.config && getRuntimeConfigSnapshot();
  if (published) {
    return published;
  }
  const io = createConfigIO({
    ...(opts.config ? { configPath: path.resolve(opts.config) } : {}),
    observe: false,
  });
  if (opts.config && !existsSync(io.configPath)) {
    throw new Error(`--config file not found: ${io.configPath}`);
  }
  const { config, sourceConfig, configDiagnostics } = await io.readBestEffortConfigSnapshot();
  if (configDiagnostics) {
    const { createInvalidConfigError, formatInvalidConfigDetails } =
      await import("../config/io.invalid-config.js");
    throw createInvalidConfigError(
      configDiagnostics.path,
      formatInvalidConfigDetails(configDiagnostics.issues),
    );
  }
  const { captureRuntimeConfigWithSource } =
    await import("../config/runtime-config-capture-state.js");
  const { applyConfigOverrides } = await import("../config/runtime-overrides.js");
  return captureRuntimeConfigWithSource(config, applyConfigOverrides(sourceConfig));
}

export async function applyExecConfigOverrides(
  base: OpenClawConfig,
  overrides: string[] = [],
): Promise<OpenClawConfig> {
  if (overrides.length === 0) {
    return base;
  }
  const parsed = overrides.map((value) => {
    let override: unknown;
    try {
      override = JSON.parse(value);
    } catch {
      throw new Error("--config-override must contain valid JSON.");
    }
    if (!isPlainObject(override)) {
      throw new Error("--config-override must be a JSON object.");
    }
    return override;
  });
  const merged = parsed.reduce<unknown>((config, override) => mergeDeep(config, override), base);
  const { validateConfigObjectWithPlugins } = await import("../config/validation.js");
  const result = validateConfigObjectWithPlugins(merged);
  if (!result.ok) {
    throw new Error(
      `Invalid --config-override: ${formatConfigIssueLines(result.issues, "", { normalizeRoot: true }).join("; ")}`,
    );
  }
  const { captureRuntimeConfigWithSource } =
    await import("../config/runtime-config-capture-state.js");
  const { projectConfigOntoRuntimeSourceSnapshot } =
    await import("../config/runtime-source-projection.js");
  const { coerceConfig } = await import("../config/io.read-helpers.js");
  const sourceConfig = parsed.reduce<unknown>(
    (config, override) => mergeDeep(config, override),
    projectConfigOntoRuntimeSourceSnapshot(base),
  );
  return captureRuntimeConfigWithSource(result.config, coerceConfig(sourceConfig));
}

export function buildExecRunConfig(params: {
  base: OpenClawConfig;
  cwd: string;
  opts?: Pick<AgentExecCliOptions, "localModelLean">;
}): OpenClawConfig {
  const opts = params.opts ?? {};
  const { base: inheritedBase, cwd } = params;
  const { session, ...root } = inheritedBase;
  const { store: _store, ...sessionWithoutStore } = session ?? {};
  const withoutSessionStore = session ? { ...root, session: sessionWithoutStore } : inheritedBase;
  const entries = withoutSessionStore.agents?.entries;
  const base: OpenClawConfig = entries
    ? {
        ...withoutSessionStore,
        agents: {
          ...withoutSessionStore.agents,
          entries: Object.fromEntries(
            Object.entries(entries).map(([id, entry]) => {
              const { agentDir: _agentDir, runtime, ...rest } = entry;
              if (runtime?.type !== "acp" || runtime.acp?.cwd === undefined) {
                return [id, { ...rest, workspace: cwd, ...(runtime ? { runtime } : {}) }];
              }
              const { cwd: _cwd, ...acp } = runtime.acp;
              return [id, { ...rest, workspace: cwd, runtime: { ...runtime, acp } }];
            }),
          ),
        },
      }
    : withoutSessionStore;
  return mergeDeep(mergeDeep(buildExecConfigDefaults(), base), {
    agents: {
      defaults: {
        workspace: params.cwd,
        skipBootstrap: true,
        ...(opts.localModelLean ? { experimental: { localModelLean: true } } : {}),
      },
    },
    skills: { load: { watch: false } },
  }) as OpenClawConfig; // SAFETY: Merging three typed configs preserves the OpenClawConfig shape.
}
