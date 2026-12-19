import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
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

type SkillWorkshopAvailabilityReport = Awaited<ReturnType<ExplainToolAvailability>>;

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

function resolveSkillWorkshopBlock(report: SkillWorkshopAvailabilityReport) {
  const [tool] = report.tools;
  return tool?.available === false ? tool.block : undefined;
}

export async function isSkillWorkshopDeniedForAgent(
  explainToolAvailability: ExplainToolAvailability,
  config: OpenClawConfig,
  agentId: string,
): Promise<boolean> {
  const report = await explainSkillWorkshopAvailability(explainToolAvailability, config, agentId);
  return resolveSkillWorkshopBlock(report)?.stage === "deny";
}

function describeToolPolicy(
  report: SkillWorkshopAvailabilityReport,
  block: ReturnType<typeof resolveSkillWorkshopBlock>,
): SkillWorkshopToolPolicyDiagnostic | null {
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

function describeReviewHarness(
  config: OpenClawConfig,
  agentId: string,
  harness: string,
): SkillWorkshopToolPolicyDiagnostic {
  const agentPath = `agents.entries.${agentId}`;
  return {
    agentId,
    source: resolveAgentConfig(config, agentId)?.model
      ? `${agentPath}.model`
      : "agents.defaults.model",
    detail: `Agent ${JSON.stringify(agentId)} gets no background skill review while its model runs on the ${JSON.stringify(harness)} harness.`,
    fix: `Set ${agentPath}.model to a model that runs on the embedded OpenClaw harness or the Codex app-server harness. To opt the agent out instead, add "skill_workshop" to ${agentPath}.tools.deny.`,
    severity: "warning",
    requirement:
      "Background skill review needs a harness that reports the resolved model and whether the skill_workshop tool was available.",
  };
}

export async function detectSkillWorkshopDiagnostics(params: {
  explainToolAvailability: ExplainToolAvailability;
  resolveAgentCliRuntime: ResolveAgentCliRuntime;
  config: OpenClawConfig;
  workshopEnabled: boolean;
  agentId?: string;
}): Promise<SkillWorkshopToolPolicyDiagnostic[]> {
  if (!params.workshopEnabled) {
    return [];
  }
  const report = await explainSkillWorkshopAvailability(
    params.explainToolAvailability,
    params.config,
    params.agentId,
  );
  const block = resolveSkillWorkshopBlock(report);
  if (block?.stage === "deny") {
    return [];
  }
  const harness = await params.resolveAgentCliRuntime({
    config: params.config,
    agentId: report.agentId,
  });
  return [
    describeToolPolicy(report, block),
    harness ? describeReviewHarness(params.config, report.agentId, harness) : null,
  ].filter((diagnostic) => diagnostic !== null);
}
