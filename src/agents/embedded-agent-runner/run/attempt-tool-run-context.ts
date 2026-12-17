import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import type { GroupToolPolicyConfig } from "../../../config/types.tools.js";
import {
  freezeDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { getCurrentSessionControllerOwner } from "../../../sessions/session-controller.context.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import type { EmbeddedRunTrigger } from "../../run-trigger.js";
import { mergeForcedEmbeddedAttemptToolsAllow } from "./attempt-tool-construction-plan.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import {
  projectEmbeddedConversationContext,
  projectEmbeddedSenderRoutingContext,
  type EmbeddedConversationContextKey,
  type EmbeddedSenderRoutingContextKey,
} from "./shared-run-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type AttemptToolRunFacts = Pick<
  RunEmbeddedAgentParams,
  | EmbeddedConversationContextKey
  | EmbeddedSenderRoutingContextKey
  | "admittedRunContext"
  | "preparedRunAdmission"
  | "pinnedWidgetAuthoring"
  | "toolBindings"
  | "chatId"
  | "hasRepliedRef"
  | "messageToolFinalByDefault"
>;

export function buildEmbeddedAttemptToolRunContext(
  params: AttemptToolRunFacts & {
    model?: Pick<EmbeddedRunAttemptParams["model"], "provider" | "id">;
    thinkLevel?: ThinkLevel;
    fastMode?: EmbeddedRunAttemptParams["fastMode"];
    thinkingExplicit?: boolean;
    trigger?: EmbeddedRunTrigger;
    jobId?: string;
    memoryFlushWritePath?: string;
    memoryFlushTools?: RunEmbeddedAgentParams["memoryFlushTools"];
    toolsAllow?: string[];
    forceMessageTool?: boolean;
    swarmCollector?: boolean;
    swarmOutputSchema?: Record<string, unknown>;
    conversationToolPolicy?: GroupToolPolicyConfig;
    trace?: DiagnosticTraceContext;
    currentInboundAudio?: boolean;
    sessionId?: string;
    sessionKey?: string;
    replyOperation?: { readonly acceptedSteeredInboundAudio: boolean };
  },
  overrides: { forceMessageTool?: boolean; trace?: DiagnosticTraceContext } = params,
) {
  const { currentInboundAudio } = params;
  const currentOwner = getCurrentSessionControllerOwner();
  const replyOperation =
    params.replyOperation ??
    (currentOwner?.sessionId === params.sessionId && currentOwner?.key === params.sessionKey
      ? currentOwner
      : undefined);
  const runtimeToolAllowlist = mergeForcedEmbeddedAttemptToolsAllow(params.toolsAllow, {
    forceMessageTool: overrides.forceMessageTool,
    forceToolNames:
      params.swarmCollector && params.swarmOutputSchema ? ["structured_output"] : undefined,
  });
  return {
    ...projectEmbeddedConversationContext(params),
    ...projectEmbeddedSenderRoutingContext(params),
    pinnedWidgetAuthoring: params.pinnedWidgetAuthoring,
    toolBindings: params.toolBindings,
    nativeChannelId: params.chatId,
    pluginExecutionAuthority: readRunOperatorAuthority(params),
    hasRepliedRef: params.hasRepliedRef,
    messageToolFinalByDefault: params.messageToolFinalByDefault,
    requesterThinkingLevel: params.thinkLevel,
    requesterFastMode: params.fastMode,
    requesterThinkingExplicit: params.thinkingExplicit,
    requesterModel: params.model
      ? { provider: params.model.provider, model: params.model.id }
      : undefined,
    trigger: params.trigger,
    jobId: params.jobId,
    memoryFlushWritePath: params.memoryFlushWritePath,
    memoryFlushTools: params.memoryFlushTools,
    swarmCollector: params.swarmCollector,
    swarmOutputSchema: params.swarmOutputSchema,
    currentInboundAudio,
    hasCurrentInboundAudio: () =>
      currentInboundAudio === true || replyOperation?.acceptedSteeredInboundAudio === true,
    ...(runtimeToolAllowlist ? { runtimeToolAllowlist } : {}),
    ...(params.conversationToolPolicy
      ? { conversationToolPolicy: params.conversationToolPolicy }
      : {}),
    ...(overrides.trace ? { trace: freezeDiagnosticTraceContext(overrides.trace) } : {}),
  };
}
