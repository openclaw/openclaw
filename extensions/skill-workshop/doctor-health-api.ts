import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { HealthCheck, HealthFinding } from "openclaw/plugin-sdk/health";
import { resolveEffectiveEnableState } from "openclaw/plugin-sdk/plugin-config-runtime";
import { resolveSkillWorkshopConfig } from "./src/config.js";
import {
  detectSkillWorkshopReviewRuntimeDiagnostic,
  detectSkillWorkshopToolPolicyDiagnostic,
  type ExplainToolAvailability,
  type ResolveAgentCliRuntime,
} from "./src/tool-policy-diagnostic.js";

const SKILL_WORKSHOP_TOOL_POLICY_CHECK_ID = "skill-workshop/tool-policy";

function createSkillWorkshopToolPolicyCheck(host: {
  explainToolAvailability: ExplainToolAvailability;
  resolveAgentCliRuntime: ResolveAgentCliRuntime;
}): HealthCheck {
  return {
    id: SKILL_WORKSHOP_TOOL_POLICY_CHECK_ID,
    kind: "plugin",
    source: "skill-workshop",
    description: "Autonomous Skill Workshop review has a supported runtime and callable tool.",
    async detect(ctx) {
      const pluginActive = resolveEffectiveEnableState({
        id: "skill-workshop",
        origin: "bundled",
        rootConfig: ctx.cfg,
        enabledByDefault: true,
      }).enabled;
      const workshopEnabled =
        pluginActive && resolveSkillWorkshopConfig(ctx.cfg).autonomous.mode !== "off";
      const listedAgentIds = listAgentIds(ctx.cfg);
      const diagnostics = (
        await Promise.all(
          (listedAgentIds.length > 0 ? listedAgentIds : [undefined]).flatMap((agentId) => {
            const params = {
              ...host,
              config: ctx.cfg,
              workshopEnabled,
              ...(agentId ? { agentId } : {}),
            };
            return [
              detectSkillWorkshopToolPolicyDiagnostic(params),
              detectSkillWorkshopReviewRuntimeDiagnostic(params),
            ];
          }),
        )
      ).filter((diagnostic) => diagnostic !== null);
      return diagnostics.map<HealthFinding>(
        ({ agentId, detail, fix, requirement, severity, source }) => {
          const warning = severity === "warning";
          return {
            checkId: SKILL_WORKSHOP_TOOL_POLICY_CHECK_ID,
            docsUrl: "https://docs.openclaw.ai/tools/skill-workshop",
            severity,
            message: detail,
            path: source,
            target: agentId,
            category: warning ? "fix-now" : undefined,
            requirement: warning
              ? (requirement ??
                "Autonomous Skill Workshop review requires the skill_workshop tool.")
              : undefined,
            fixHint: warning ? fix : undefined,
          };
        },
      );
    },
  };
}

export function registerSkillWorkshopDoctorChecks(host: {
  getHealthCheck: (id: string) => HealthCheck | undefined;
  registerHealthCheck: (check: HealthCheck) => void;
  explainToolAvailability: ExplainToolAvailability;
  resolveAgentCliRuntime: ResolveAgentCliRuntime;
}): void {
  if (host.getHealthCheck(SKILL_WORKSHOP_TOOL_POLICY_CHECK_ID)) {
    return;
  }
  host.registerHealthCheck(
    createSkillWorkshopToolPolicyCheck({
      explainToolAvailability: host.explainToolAvailability,
      resolveAgentCliRuntime: host.resolveAgentCliRuntime,
    }),
  );
}
