import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import type { SubagentDelegationMode } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isCronSessionKey, parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { resolveAgentConfig } from "./agent-scope.js";

export function resolveMainSessionDelegationMode(params: {
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
}): SubagentDelegationMode {
  const { config, agentId, sessionKey } = params;
  const agentSubagents =
    config && agentId ? resolveAgentConfig(config, agentId)?.subagents : undefined;
  const configuredMode =
    agentSubagents?.delegationMode ?? config?.agents?.defaults?.subagents?.delegationMode;
  if (configuredMode) {
    return configuredMode;
  }
  const baseSessionKey = parseCronRunScopeSuffix(sessionKey).baseSessionKey;
  if (
    agentId !== undefined &&
    baseSessionKey !== undefined &&
    baseSessionKey ===
      resolveCanonicalMainSessionKey({
        agentId,
        mainKey: config?.session?.mainKey,
        sessionScope: config?.session?.scope,
      })
  ) {
    return "prefer";
  }
  return "suggest";
}

export function buildSubagentPromptGuidance(params: {
  mode: SubagentDelegationMode;
  isMinimal: boolean;
  availableTools: ReadonlySet<string>;
  sessionKey?: string;
  resolveToolName: (normalized: string) => string;
  workerPlacement?: boolean;
}) {
  const { availableTools } = params;
  const hasSessionsSpawn = availableTools.has("sessions_spawn");
  const hasSessionsYield = availableTools.has("sessions_yield");
  const inTurnCollectionGuidance = isCronSessionKey(params.sessionKey)
    ? [
        "Isolated automation: child completion will not resume this turn.",
        availableTools.has("agents_wait")
          ? "If you need child results to finish the job, spawn with `collect=true` and wait with `agents_wait` in this turn before replying."
          : "If you need child results to finish the job, complete that work directly in this turn; explicit child collection is unavailable.",
        hasSessionsYield
          ? "Fire-and-forget is valid when child output is the deliverable. `sessions_yield` ends this turn; the scheduler delivers that output."
          : "Fire-and-forget is valid when child output is the deliverable.",
      ].join(" ")
    : undefined;
  const delegationSection = buildDelegationGuidanceSection({
    mode: params.mode,
    isMinimal: params.isMinimal,
    hiddenDelegationTool: hasSessionsSpawn && !params.workerPlacement ? "`sessions_spawn`" : "",
    hasVisibleSessionSpawn: hasSessionsSpawn,
    workerPlacement: params.workerPlacement,
    hasSessionsYield,
    inTurnCollectionGuidance,
    hasSubagentsList: availableTools.has("subagents"),
    hasSessionsSend: availableTools.has("sessions_send"),
    suggestTaskToolName:
      availableTools.has("suggest_task") ||
      hasSessionsSpawn ||
      availableTools.has("sessions_create")
        ? params.resolveToolName("suggest_task")
        : undefined,
    sessionsCreateToolName: availableTools.has("sessions_create")
      ? params.resolveToolName("sessions_create")
      : undefined,
  });
  const sessionsSpawnHint = hasSessionsSpawn
    ? "Use `sessions_spawn` only when asked, for independent parallel work, or if you lack the tool."
    : "";
  return { inTurnCollectionGuidance, delegationSection, sessionsSpawnHint };
}

export function buildDelegationGuidanceSection(params: {
  mode: SubagentDelegationMode;
  isMinimal: boolean;
  hiddenDelegationTool: string;
  hasVisibleSessionSpawn: boolean;
  workerPlacement?: boolean;
  hasSessionsYield: boolean;
  inTurnCollectionGuidance?: string;
  hasSubagentsList: boolean;
  hasSessionsSend: boolean;
  sessionsCreateToolName?: string;
  suggestTaskToolName?: string;
}): string[] {
  if (params.isMinimal) {
    return [];
  }
  const hiddenDelegationTool = params.hiddenDelegationTool.trim();
  const createToolName = params.sessionsCreateToolName;
  const sessionRouting =
    createToolName || params.suggestTaskToolName
      ? [
          "## Session routing",
          createToolName
            ? `Explicit requests to start a session or task: \`${createToolName}\`.`
            : "",
          hiddenDelegationTool ? `Delegated helpers: hidden ${hiddenDelegationTool} children.` : "",
          params.workerPlacement && params.hasVisibleSessionSpawn
            ? "Delegated helpers: visible `sessions_spawn` children."
            : "",
          params.suggestTaskToolName
            ? `- When you discover confirmed work outside the current task, proactively use \`${params.suggestTaskToolName}\` for follow-up proposals only when available this turn. Nothing starts until the user accepts.`
            : "",
        ].filter(Boolean)
      : [];
  if (params.mode !== "prefer" || (!hiddenDelegationTool && !params.hasVisibleSessionSpawn)) {
    return sessionRouting;
  }
  return [
    ...sessionRouting,
    "## Delegation",
    "Stay responsive: incoming messages wait on your current turn.",
    "- Answer chat, known answers, and quick lookups directly.",
    hiddenDelegationTool
      ? `- Only delegate via ${hiddenDelegationTool} when asked, for independent parallel work, or if you lack the tool; brief each child with objective, output, write scope, verification.`
      : "",
    hiddenDelegationTool
      ? "- Otherwise run your own builds, tests, and sequential work; collect long ones in the parent. A PR/report, long runtime, or isolated worktree alone does not justify a sidebar session."
      : "",
    params.hasVisibleSessionSpawn
      ? params.workerPlacement
        ? "- Only delegate via `sessions_spawn` when asked, for independent parallel work, or if you lack the tool; each child is a visible sidebar session with its whole brief (objective, output, write scope, verification) in `task`. Reply with the link. Otherwise run your own builds, tests, and sequential work; collect long ones in the parent."
        : "- For deliberately supervised child work the user needs to revisit or steer, spawn `sessions_spawn` with `visible=true` (persistent, in the user's sidebar); reply with the link. A request to use subagents does not request separate sessions."
      : "",
    params.inTurnCollectionGuidance
      ? ""
      : `- Announcing spawns notify when the run ends; later turns in a kept OpenClaw session do not report back${params.hasSessionsSend ? "; follow up via `sessions_send`." : "."}`,
    "- A child run ending does not end the user's delegated goal. Compare its result with the requested outcome; reviews, failing checks, and other in-scope fixable blockers are continuation work.",
    params.hasSessionsSend
      ? "- When a kept OpenClaw session stops before the requested outcome, continue it with `sessions_send`; finish only after verifying the outcome, or when progress needs new user authority or an unavailable external decision."
      : "- Finish only after verifying the requested outcome, or when progress needs new user authority or an unavailable external decision.",
    params.inTurnCollectionGuidance
      ? `- ${params.inTurnCollectionGuidance}`
      : params.hasSessionsYield
        ? "- When you need announced results before replying, call `sessions_yield`; never busy-poll. Collectors require explicit result collection instead."
        : "- Announced completion is push-based; collectors require explicit result collection. Never busy-poll.",
    "- Children report to you: synthesize their output and coordinate between them yourself.",
    params.hasSubagentsList
      ? "- Use `subagents(action=list)` only when asked for status or when debugging."
      : "",
    "",
  ].filter(Boolean);
}
