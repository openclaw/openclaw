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
import { buildDeclaredToolAllowlistContext } from "../tool-policy-declared-context.js";
import { applyToolPolicyPipeline, type ToolPolicyFilterEvent } from "../tool-policy-pipeline.js";
import { collectExplicitDenylist } from "../tool-policy.js";
import type { AnyAgentTool } from "../tools/common.js";

// Reuse core tool construction's server-verified capability profile: group/sender
// policy can widen access, so model-controlled input must never supply it.
type FinalEffectiveToolPolicyParams = {
  // Filter only added MCP/LSP tools; core wrapping has already lost the WeakMap
  // metadata needed to safely rerun its policy pipeline.
  bundledTools: AnyAgentTool[];
  config?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  conversationCapabilityProfile: ResolvedConversationCapabilityProfile;
  warn: (message: string) => void;
  onFilter?: (event: ToolPolicyFilterEvent) => void;
  /**
   * A session lists one tool set: a tool only sender or group policy denies stays
   * listed and refuses its calls, so every sender of a shared session sends one list.
   */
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
  const applyPolicies = (
    pipelinePolicies: typeof policies,
    warn: (message: string) => void,
    onFilter?: (event: ToolPolicyFilterEvent) => void,
  ) => {
    // Core tools are absent from this subset but already validated. Suppress only
    // their unavailable warnings; the pipeline still reports unknown entries.
    const pipelineSteps = buildConversationToolPolicyPipelineSteps({
      capabilityProfile,
      policies: pipelinePolicies,
      includeRuntimeToolPolicy: false,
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
  const selected = params.fixedListing
    ? resolveTurnToolSurface({
        turnTools,
        // The listing drops only the turn's sender and group steps, so it adds no warnings.
        sessionTools: applyPolicies(
          { ...policies, groupPolicy: undefined, senderPolicy: undefined },
          () => {},
        ),
        outsideTurnReason: (name) =>
          `${name} is outside the tools this run allows. Do not retry ${name}.`,
        ownerOnlyDenied: new Set(),
      }).tools
    : turnTools;
  const assertionFor =
    capabilityProfile.policy.delegatedToolPolicy?.allow &&
    createDelegatedToolExecutionAssertion({
      config: params.config,
      capabilityProfile,
    });
  if (!assertionFor) {
    return selected;
  }
  return selected.map((tool) => {
    const assertCurrent = assertionFor(tool);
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
  });
}
