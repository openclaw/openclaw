import { attemptTerminal, type EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import { readCodexPluginConfig } from "./config-parsing.js";

export type CodexCyberFailoverConfig = {
  mode: "auto" | "off";
  cooloffMs: number;
};

const DEFAULT_CYBER_FAILOVER: CodexCyberFailoverConfig = {
  mode: "auto",
  cooloffMs: 600_000,
};

export function resolveCodexCyberFailoverConfig(pluginConfig: unknown): CodexCyberFailoverConfig {
  const configured = readCodexPluginConfig(pluginConfig).appServer?.cyberFailover;
  if (!configured) {
    return DEFAULT_CYBER_FAILOVER;
  }
  return {
    mode: configured.mode ?? DEFAULT_CYBER_FAILOVER.mode,
    cooloffMs: configured.cooloffMs ?? DEFAULT_CYBER_FAILOVER.cooloffMs,
  };
}

export type CodexCyberWorkspace = {
  agentId?: string | undefined;
  authProfileId?: string | undefined;
};

const unavailableTargets = new Map<string, number>();
const MAX_UNAVAILABLE_TARGETS = 256;
const inFlightProbes = new Set<string>();

function targetKey(model: string, workspace: CodexCyberWorkspace | undefined): string {
  const normalized = model.trim().toLowerCase();
  const slashIndex = normalized.lastIndexOf("/");
  return [
    workspace?.agentId?.trim().toLowerCase() ?? "",
    workspace?.authProfileId?.trim().toLowerCase() ?? "",
    slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized,
  ].join("\u0000");
}

export function reserveCodexCyberProbe(params: {
  model: string;
  workspace?: CodexCyberWorkspace;
}): () => void {
  const key = targetKey(params.model, params.workspace);
  inFlightProbes.add(key);
  return () => {
    inFlightProbes.delete(key);
  };
}

export function recordCodexCyberTargetUnavailable(params: {
  model: string;
  workspace?: CodexCyberWorkspace;
  cooloffMs: number;
}): void {
  if (params.cooloffMs <= 0) {
    return;
  }
  const now = Date.now();
  for (const [key, expiresAt] of unavailableTargets) {
    if (expiresAt <= now) {
      unavailableTargets.delete(key);
    }
  }
  while (unavailableTargets.size >= MAX_UNAVAILABLE_TARGETS) {
    const oldest = unavailableTargets.keys().next();
    if (oldest.done) {
      break;
    }
    unavailableTargets.delete(oldest.value);
  }
  unavailableTargets.set(targetKey(params.model, params.workspace), now + params.cooloffMs);
}

export type CodexCyberEscalationPlan =
  | { kind: "escalate"; model: string; cyberAccessProgram: "daybreak_blue" }
  | {
      kind: "skip";
      reason:
        | "disabled"
        | "already_elevated"
        | "no_target"
        | "not_replay_safe"
        | "target_unavailable"
        | "probe_in_flight";
    };

export function planCodexCyberEscalation(params: {
  config: CodexCyberFailoverConfig;
  currentModel: string | undefined;
  replaySafe: boolean;
  currentAccessProgram?: "standard" | "daybreakBlue" | "daybreakRed";
  workspace?: CodexCyberWorkspace;
}): CodexCyberEscalationPlan {
  const { config } = params;
  if (config.mode !== "auto") {
    return { kind: "skip", reason: "disabled" };
  }
  if (!params.replaySafe) {
    return { kind: "skip", reason: "not_replay_safe" };
  }
  if (
    params.currentAccessProgram === "daybreakBlue" ||
    params.currentAccessProgram === "daybreakRed"
  ) {
    return { kind: "skip", reason: "already_elevated" };
  }
  if (!params.currentModel?.trim()) {
    return { kind: "skip", reason: "no_target" };
  }
  const key = targetKey(params.currentModel, params.workspace);
  const now = Date.now();
  const expiresAt = unavailableTargets.get(key);
  if (expiresAt !== undefined && expiresAt <= now) {
    unavailableTargets.delete(key);
  } else if (expiresAt !== undefined) {
    return { kind: "skip", reason: "target_unavailable" };
  }
  if (inFlightProbes.has(key)) {
    return { kind: "skip", reason: "probe_in_flight" };
  }
  return { kind: "escalate", model: params.currentModel, cyberAccessProgram: "daybreak_blue" };
}

export type CodexCyberAttemptOutcome = Pick<
  EmbeddedRunAttemptResult,
  | "terminal"
  | "lastAssistant"
  | "currentAttemptAssistant"
  | "replayMetadata"
  | "runtimeContinuationStarted"
>;

export type CodexCyberAttemptVerdict = {
  cyberRefused: boolean;
  replaySafe: boolean;
  answered: boolean;
  unavailable: boolean;
};

const AUTHORIZATION_FAILURE_RE = /\b(401|403)\b|unauthorized|not authorized|forbidden/i;

export function readCodexCyberAttemptVerdict(
  result: CodexCyberAttemptOutcome | undefined,
): CodexCyberAttemptVerdict {
  const message = result?.currentAttemptAssistant;
  const refusals = message?.role === "assistant" ? (message.diagnostics ?? []) : [];
  const cyberRefused =
    result?.terminal.kind === "ok" &&
    refusals.some(
      (d) =>
        d.type === "provider_refusal" &&
        d.details?.category === "cyber" &&
        d.details?.provider === "openai",
    );
  const promptError = result ? attemptTerminal.project(result.terminal).promptError : undefined;
  const failed = promptError !== undefined && promptError !== null;
  const answered =
    !failed &&
    message?.role === "assistant" &&
    !refusals.some((d) => d.type === "provider_refusal") &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted";
  const errorTexts = [
    typeof promptError === "string" ? promptError : undefined,
    promptError instanceof Error ? promptError.message : undefined,
    result?.lastAssistant?.errorMessage,
    message?.errorMessage,
  ];
  return {
    cyberRefused,
    replaySafe:
      result?.replayMetadata?.replaySafe === true && result.runtimeContinuationStarted !== true,
    answered,
    unavailable: errorTexts.some((t) => t !== undefined && AUTHORIZATION_FAILURE_RE.test(t)),
  };
}
