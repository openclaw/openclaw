import { resolveAgentConfig, resolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { resolveSkillWorkshopToolConstructionBlock } from "./tool-availability.js";

const SKILL_WORKSHOP_TOOL_NAME = "skill_workshop";

export type ExplainToolAvailability = (
  params: Parameters<PluginRuntime["agent"]["explainToolAvailability"]>[0] & {
    config: OpenClawConfig;
  },
) => ReturnType<PluginRuntime["agent"]["explainToolAvailability"]>;

export type ResolveAgentCliRuntime = (params: {
  config: OpenClawConfig;
  agentId: string;
}) => Promise<string | undefined>;

type SkillWorkshopToolPolicyDiagnostic = {
  agentId: string;
  source: string;
  detail: string;
  fix: string;
  severity: "info" | "warning";
  requirement?: string;
};

function explainSkillWorkshopAvailability(
  explainToolAvailability: ExplainToolAvailability,
  config: OpenClawConfig,
  agentId?: string,
) {
  return explainToolAvailability({
    config,
    ...(agentId ? { agentId } : {}),
    toolNames: [SKILL_WORKSHOP_TOOL_NAME],
  });
}

export async function isSkillWorkshopDeniedForAgent(
  explainToolAvailability: ExplainToolAvailability,
  config: OpenClawConfig,
  agentId: string,
): Promise<boolean> {
  const [tool] = (await explainSkillWorkshopAvailability(explainToolAvailability, config, agentId))
    .tools;
  return tool?.available === false && tool.block.stage === "deny";
}

export async function detectSkillWorkshopToolPolicyDiagnostic(params: {
  explainToolAvailability: ExplainToolAvailability;
  config: OpenClawConfig;
  workshopEnabled: boolean;
  agentId?: string;
}): Promise<SkillWorkshopToolPolicyDiagnostic | null> {
  if (!params.workshopEnabled) {
    return null;
  }
  const report = await explainSkillWorkshopAvailability(
    params.explainToolAvailability,
    params.config,
    params.agentId,
  );
  const [tool] = report.tools;
  const block = tool?.available === false ? tool.block : undefined;
  if (block?.stage === "deny") {
    return null;
  }
  const { agentId, sandbox } = report;
  const constructionBlock = resolveSkillWorkshopToolConstructionBlock({
    sandboxed: sandbox.mode !== "off",
  });
  if (constructionBlock) {
    const detail = `${sandbox.source}: ${JSON.stringify(sandbox.mode)}. ${sandbox.mode === "non-main" ? "In non-main sessions, " : ""}${constructionBlock.detail}`;
    return {
      agentId,
      source: sandbox.source,
      detail: block ? `${detail} ${block.detail}` : detail,
      fix: block
        ? "Review the tool policy for unsandboxed sessions, or use the openclaw skills workshop CLI."
        : constructionBlock.fix,
      severity: block ? "warning" : "info",
    };
  }
  if (!block) {
    return null;
  }
  const { source = block.stage, detail, fix } = block;
  return { agentId, source, detail, fix, severity: "warning" };
}

export async function detectSkillWorkshopReviewRuntimeDiagnostic(params: {
  explainToolAvailability: ExplainToolAvailability;
  resolveAgentCliRuntime: ResolveAgentCliRuntime;
  config: OpenClawConfig;
  workshopEnabled: boolean;
  agentId?: string;
}): Promise<SkillWorkshopToolPolicyDiagnostic | null> {
  if (!params.workshopEnabled) {
    return null;
  }
  const agentId = params.agentId ?? resolveDefaultAgentId(params.config);
  const runtime = await params.resolveAgentCliRuntime({ config: params.config, agentId });
  if (
    !runtime ||
    (await isSkillWorkshopDeniedForAgent(params.explainToolAvailability, params.config, agentId))
  ) {
    return null;
  }
  const source = resolveAgentConfig(params.config, agentId)?.model
    ? `agents.entries.${agentId}.model`
    : "agents.defaults.model";
  return {
    agentId,
    source,
    detail: `${source}: background review is unavailable on CLI runtime ${JSON.stringify(runtime)} because it does not report the resolved model and skill_workshop availability.`,
    fix: "Background review needs a runtime that reports them, such as the embedded OpenClaw runtime or the Codex app-server harness.",
    severity: "warning",
    requirement:
      "Background review requires a runtime that reports its resolved model and skill_workshop availability.",
  };
}
