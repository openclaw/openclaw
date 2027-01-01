import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { runWithDelegatedMcpToolCallAuthority } from "../agent-bundle-mcp-request-context.js";
import { isAgentToolExecutionAvailable } from "../agent-tool-availability.js";
import { wrapAgentToolExecutionContext } from "../agent-tool-metadata.js";
import { resolveTurnToolSurface } from "../agent-tools.turn-authority.js";
import type { ResolvedConversationCapabilityProfile } from "../conversation-capability-profile.js";
import {
  buildConversationToolPolicyPipelineSteps,
  createDelegatedToolExecutionAssertion,
  resolveConversationToolPolicies,
} from "../conversation-tool-policy-pipeline.js";
import { holdParticipationTool } from "../participation-access-hold.js";
import { buildDeclaredToolAllowlistContext } from "../tool-policy-declared-context.js";
import { applyToolPolicyPipeline, type ToolPolicyFilterEvent } from "../tool-policy-pipeline.js";
import { collectExplicitDenylist } from "../tool-policy.js";
import type { AnyAgentTool } from "../tools/common.js";

type FinalEffectiveToolPolicyParams = {
  bundledTools: AnyAgentTool[];
  config?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  conversationCapabilityProfile: ResolvedConversationCapabilityProfile;
  warn?: (message: string) => void;
  onFilter?: (event: ToolPolicyFilterEvent) => void;
  fixedListing?: boolean;
};

export function applyFinalEffectiveToolPolicy(
  params: FinalEffectiveToolPolicyParams,
): AnyAgentTool[] {
  if (params.bundledTools.length === 0) {
    return params.bundledTools;
  }
  const capabilityProfile = params.conversationCapabilityProfile;
  const policies = resolveConversationToolPolicies({ capabilityProfile });
  const participationCeiling = capabilityProfile.policy.operatorAuthority?.participationCeiling;
  const applyPolicies = (
    pipelinePolicies: typeof policies,
    warn: ((message: string) => void) | undefined,
    onFilter?: (event: ToolPolicyFilterEvent) => void,
    includeParticipation = true,
  ) => {
    const pipelineSteps = buildConversationToolPolicyPipelineSteps({
      capabilityProfile,
      policies: pipelinePolicies,
      includeRuntimeToolPolicy: false,
      includeParticipation,
    }).map((step) => Object.assign({}, step, { suppressUnavailableCoreToolWarning: true }));
    return applyToolPolicyPipeline({
      tools: params.bundledTools,
      toolMeta: getPluginToolMeta,
      warn,
      steps: pipelineSteps,
      onFilter,
      declaredToolAllowlist: buildDeclaredToolAllowlistContext({
        config: params.config,
        workspaceDir: params.workspaceDir,
        metadataSnapshot: params.metadataSnapshot,
        toolDenylist: collectExplicitDenylist(pipelineSteps.map((step) => step.policy)),
      }),
    });
  };
  const turnTools = applyPolicies(policies, params.warn, params.onFilter);
  const assertionFor =
    capabilityProfile.policy.delegatedToolPolicy?.allow &&
    createDelegatedToolExecutionAssertion({
      config: params.config,
      capabilityProfile,
    });
  const delegate = (tool: AnyAgentTool): AnyAgentTool => {
    const assertCurrent = assertionFor && assertionFor(tool);
    if (!assertCurrent || !isAgentToolExecutionAvailable(tool)) {
      return tool;
    }
    const run = <R>(operation: () => Promise<R>) => {
      assertCurrent();
      return runWithDelegatedMcpToolCallAuthority(assertCurrent, operation);
    };
    const wrap = <T extends AnyAgentTool>(source: T): T =>
      wrapAgentToolExecutionContext(
        source,
        (...args) => run(() => source.execute(...args)),
        run,
        wrap,
      );
    return wrap(tool);
  };
  const selected = params.fixedListing
    ? resolveTurnToolSurface({
        turnTools,
        sessionTools: applyPolicies(
          { ...policies, groupPolicy: undefined, senderPolicy: undefined },
          undefined,
          undefined,
          false,
        ),
        outsideTurnReason: (name) =>
          `${name} is outside the tools this run allows. Do not retry ${name}.`,
        participation: participationCeiling
          ? {
              toolsBeforeParticipation: applyPolicies(policies, undefined, undefined, false),
              gate: (tool, admitted) =>
                holdParticipationTool(tool, participationCeiling, delegate(admitted)),
            }
          : undefined,
        ownerOnlyDenied: new Set(),
      }).tools
    : turnTools;
  return assertionFor ? selected.map(delegate) : selected;
}
