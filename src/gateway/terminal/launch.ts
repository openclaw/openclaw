import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentSelectionRequiredError,
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { buildRemoteCommand } from "../../agents/sandbox/remote-shell-command.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isTerminalConfigEnabled } from "./enabled.js";

type TerminalLaunchBlock =
  | { kind: "disabled" }
  | { kind: "owner-required"; message: string }
  | { kind: "unknown-agent"; agentId: string }
  | { kind: "sandboxed"; agentId: string; mode: "all" };

export type TerminalLaunchPlan = {
  agentId: string;
  cwd: string;
  shell: string;
  args: string[];
  initialCommand?: string[];
  cwdOverride?: string;
};

export type TerminalSpawnPlan = Pick<TerminalLaunchPlan, "agentId" | "shell" | "args" | "cwd">;

export type TerminalLaunchResolution =
  | { ok: true; plan: TerminalLaunchPlan }
  | { ok: false; block: TerminalLaunchBlock };

type TerminalLaunchPolicy = {
  resolve: (agentId?: string) => TerminalLaunchResolution;
  isEnabled: () => boolean;
  prepareConfig: (config: OpenClawConfig, options: { restartPending: boolean }) => void;
  commitConfig: () => void;
  acceptConfig: (options: { retireRejectedRestart: boolean }) => void;
};

function resolveTerminalLaunch(params: {
  config: OpenClawConfig;
  agentId?: string;
  configuredShell?: string;
}): TerminalLaunchResolution {
  const env = process.env;
  const requested = params.agentId?.trim();
  let agentId: string;
  try {
    agentId = requested ? normalizeAgentId(requested) : resolveDefaultAgentId(params.config);
  } catch (error) {
    if (!(error instanceof AgentSelectionRequiredError)) {
      throw error;
    }
    return { ok: false, block: { kind: "owner-required", message: error.message } };
  }
  if (requested && !listAgentIds(params.config).includes(agentId)) {
    return { ok: false, block: { kind: "unknown-agent", agentId } };
  }
  const sandbox = resolveSandboxConfigForAgent(params.config, agentId);
  if (sandbox.mode === "all") {
    return { ok: false, block: { kind: "sandboxed", agentId, mode: "all" } };
  }
  const workspaceDir = resolveAgentWorkspaceDir(params.config, agentId, env);
  const cwd = existingDirOrHome(workspaceDir, env);
  const configuredShell = params.configuredShell?.trim();
  const windows = process.platform === "win32";
  const shell =
    configuredShell ||
    (windows ? env.ComSpec?.trim() || "cmd.exe" : env.SHELL?.trim() || "/bin/bash");
  const args = configuredShell || windows ? [] : ["-l"];
  return { ok: true, plan: { agentId, cwd, shell, args } };
}

export function createTerminalLaunchPolicy(initialConfig: OpenClawConfig): TerminalLaunchPolicy {
  let activeConfig = initialConfig;
  let hasPendingRestart = false;
  let preparedConfig: OpenClawConfig | null = null;
  let appliedConfigWhileRestartPending: OpenClawConfig | null = null;
  const createRestrictions = () => ({
    disabled: false,
    blockedAgents: new Map<string, TerminalLaunchBlock>(),
  });
  const restartRestrictions = createRestrictions();
  const commitRestrictions = createRestrictions();
  const committedTerminalConfig = () => appliedConfigWhileRestartPending ?? activeConfig;
  const resolveForConfig = (config: OpenClawConfig, agentId?: string, shellConfig = config) =>
    resolveTerminalLaunch({
      config,
      agentId,
      configuredShell: shellConfig.gateway?.terminal?.shell,
    });
  const accumulateRestrictions = (
    config: OpenClawConfig,
    restrictions: ReturnType<typeof createRestrictions>,
  ) => {
    if (!isTerminalConfigEnabled(config)) {
      restrictions.disabled ||= isTerminalConfigEnabled(committedTerminalConfig());
    }
    for (const agentId of listAgentIds(activeConfig)) {
      const candidate = resolveForConfig(config, agentId);
      if (!candidate.ok) {
        restrictions.blockedAgents.set(agentId, candidate.block);
      }
    }
  };
  const clearRestrictions = (restrictions: ReturnType<typeof createRestrictions>) => {
    restrictions.disabled = false;
    restrictions.blockedAgents.clear();
  };
  const settlePreparedConfig = () => {
    preparedConfig = null;
    clearRestrictions(commitRestrictions);
    if (appliedConfigWhileRestartPending) {
      accumulateRestrictions(appliedConfigWhileRestartPending, commitRestrictions);
    }
  };
  const isEnabled = () =>
    isTerminalConfigEnabled(committedTerminalConfig()) &&
    !restartRestrictions.disabled &&
    !commitRestrictions.disabled &&
    (preparedConfig === null || isTerminalConfigEnabled(preparedConfig));

  return {
    resolve: (agentId) => {
      if (!isEnabled()) {
        return { ok: false, block: { kind: "disabled" } };
      }
      const active = resolveForConfig(activeConfig, agentId, committedTerminalConfig());
      if (!active.ok) {
        return active;
      }
      const block =
        restartRestrictions.blockedAgents.get(active.plan.agentId) ??
        commitRestrictions.blockedAgents.get(active.plan.agentId);
      if (block) {
        return { ok: false, block };
      }
      const candidateConfig = preparedConfig ?? appliedConfigWhileRestartPending;
      if (candidateConfig) {
        const prepared = resolveForConfig(candidateConfig, active.plan.agentId);
        if (!prepared.ok) {
          return prepared;
        }
      }
      return active;
    },
    isEnabled,
    prepareConfig: (config, options) => {
      if (options.restartPending) {
        hasPendingRestart = true;
        preparedConfig = null;
        accumulateRestrictions(config, restartRestrictions);
        return;
      }
      preparedConfig = config;
      accumulateRestrictions(preparedConfig, commitRestrictions);
    },
    commitConfig: () => {
      if (preparedConfig) {
        if (hasPendingRestart) {
          appliedConfigWhileRestartPending = preparedConfig;
        } else {
          activeConfig = preparedConfig;
        }
      }
      settlePreparedConfig();
    },
    acceptConfig: (options) => {
      if (options.retireRejectedRestart) {
        hasPendingRestart = false;
        clearRestrictions(restartRestrictions);
        if (appliedConfigWhileRestartPending) {
          activeConfig = appliedConfigWhileRestartPending;
        }
        appliedConfigWhileRestartPending = null;
      }
      settlePreparedConfig();
    },
  };
}

export function buildTerminalEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  env.TERM = env.TERM ?? "xterm-256color";
  if (resolveEnvironmentValue(env, "COLORTERM", platform) === undefined) {
    env.COLORTERM = "truecolor";
  }
  env.OPENCLAW_TERMINAL = "1";
  return env;
}

export function resolveTerminalSpawnPlan(plan: TerminalLaunchPlan): TerminalSpawnPlan {
  const cwd = existingDirOrHome(plan.cwdOverride ?? plan.cwd, process.env);
  const command = plan.initialCommand;
  let { shell, args } = plan;
  if (command?.length) {
    if (process.platform === "win32") {
      shell = command[0] ?? shell;
      args = command.slice(1);
    } else {
      args = ["-il", "-c", buildRemoteCommand(command)];
    }
  }
  return { agentId: plan.agentId, shell, args, cwd };
}

function existingDirOrHome(dir: string, env: NodeJS.ProcessEnv): string {
  const trimmed = dir.trim();
  const home = env.HOME?.trim() || os.homedir();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return home;
  }
  try {
    if (statSync(trimmed).isDirectory()) {
      return trimmed;
    }
  } catch {}
  return home;
}
