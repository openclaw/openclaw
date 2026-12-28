import fs from "node:fs";
import {
  normalizePromptCapabilityIds,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
} from "@openclaw/ai/internal/shared";
import { internalSessionEffectsBaseKey } from "../config/sessions/internal-session-key.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { escapeRegExp } from "../shared/regexp.js";
import { sanitizeForPromptLiteral } from "./sanitize-for-prompt.js";
import type { SystemPromptRuntimeInfo } from "./system-prompt.types.js";

const BLIND_WORKSPACE_PLACEHOLDER = "<workspace>";

export const TURN_ENVIRONMENT_HEADING = "## Turn Environment";

export function blindRuntime(
  runtimeInfo: SystemPromptRuntimeInfo | undefined,
): SystemPromptRuntimeInfo | undefined {
  if (!runtimeInfo?.blind) {
    return runtimeInfo;
  }
  const {
    model: _model,
    defaultModel: _defaultModel,
    agentId: _agentId,
    agentName: _agentName,
    sessionKey: _sessionKey,
    sessionId: _sessionId,
    sessionUrl: _sessionUrl,
    repoRoot: _repoRoot,
    ...environment
  } = runtimeInfo;
  return environment;
}

function realpathOrUndefined(value: string): string | undefined {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return undefined;
  }
}

export function blindWorkspace(
  prompt: string,
  params: { workspaceDir: string; runtimeInfo?: SystemPromptRuntimeInfo },
): string {
  if (!params.runtimeInfo?.blind) {
    return prompt;
  }
  const roots = new Set<string>();
  for (const candidate of [params.workspaceDir, realpathOrUndefined(params.workspaceDir)]) {
    const root = candidate?.trim().replace(/[\\/]+$/u, "");
    if (root) {
      roots.add(root);
      roots.add(sanitizeForPromptLiteral(root));
    }
  }
  let withheld = prompt;
  for (const root of [...roots].toSorted((a, b) => b.length - a.length)) {
    withheld = withheld.replace(
      new RegExp(`(?<![\\w.~-])${escapeRegExp(root)}(?![\\w.~-])`, "gu"),
      BLIND_WORKSPACE_PLACEHOLDER,
    );
  }
  return withheld.replace(
    /^Working directory: .*$/mu,
    (line) =>
      `${line}\n${BLIND_WORKSPACE_PLACEHOLDER} stands for a withheld path; use paths relative to the working directory.`,
  );
}

export function buildRuntimeLine(
  runtimeInfo?: SystemPromptRuntimeInfo,
  runtimeChannel?: string,
  runtimeCapabilities: string[] = [],
): string {
  const normalizedRuntimeCapabilities = normalizePromptCapabilityIds(runtimeCapabilities);
  const { baseSessionKey: cronBaseKey } = parseCronRunScopeSuffix(runtimeInfo?.sessionKey);
  const baseSessionKey = (cronBaseKey && internalSessionEffectsBaseKey(cronBaseKey)) ?? cronBaseKey;
  const fields = {
    name: runtimeInfo?.agentName,
    agent: runtimeInfo?.agentId,
    session: baseSessionKey && sanitizeForPromptLiteral(baseSessionKey),
    sessionUrl: runtimeInfo?.sessionUrl && sanitizeForPromptLiteral(runtimeInfo.sessionUrl),
    host: runtimeInfo?.host,
    repo: runtimeInfo?.repoRoot,
    os: runtimeInfo?.os && `${runtimeInfo.os}${runtimeInfo.arch ? ` (${runtimeInfo.arch})` : ""}`,
    arch: runtimeInfo?.os ? undefined : runtimeInfo?.arch,
    node: runtimeInfo?.node,
    active_node: runtimeInfo?.activeNode && sanitizeForPromptLiteral(runtimeInfo.activeNode),
    active_node_identity: runtimeInfo?.activeNodeIdentity,
    model: runtimeInfo?.model,
    default_model: runtimeInfo?.defaultModel,
    shell: runtimeInfo?.shell,
    channel: runtimeChannel,
    channel_capabilities: runtimeChannel && (normalizedRuntimeCapabilities.join(",") || "none"),
  };
  return `Runtime: ${formatRuntimeFields(fields)}`;
}

function formatRuntimeFields(fields: Record<string, string | undefined>): string {
  return Object.entries(fields)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${value}`)
    .join(" | ");
}

export function buildSessionRuntimeLine(runtimeInfo?: SystemPromptRuntimeInfo): string {
  return buildRuntimeLine(
    runtimeInfo && { ...runtimeInfo, activeNode: undefined, activeNodeIdentity: undefined },
  );
}

export function buildTurnRuntimeLine(
  runtimeInfo?: SystemPromptRuntimeInfo,
  runtimeChannel?: string,
  runtimeCapabilities: string[] = [],
): string | undefined {
  const fields = formatRuntimeFields({
    channel: runtimeChannel,
    channel_capabilities:
      runtimeChannel && (normalizePromptCapabilityIds(runtimeCapabilities).join(",") || "none"),
    active_node: runtimeInfo?.activeNode && sanitizeForPromptLiteral(runtimeInfo.activeNode),
    active_node_identity: runtimeInfo?.activeNodeIdentity,
  });
  return fields ? `This turn: ${fields}` : undefined;
}
export function completeSystemPromptRuntime(
  systemPrompt: string,
  environment: SystemPromptRuntimeInfo,
): string {
  return systemPrompt.replace(
    SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
    () =>
      ` | ${buildRuntimeLine(environment).slice("Runtime: ".length)}${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}`,
  );
}
