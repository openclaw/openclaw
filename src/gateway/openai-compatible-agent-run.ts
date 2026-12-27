import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentStreamParams, ClientToolDefinition } from "../agents/command/shared-types.js";
import type { ImageContent } from "../agents/command/types.js";
import { isClientToolNameConflictError } from "../agents/embedded-agent-runner/tool-name-allowlist.js";
import { isFailoverError, isSignalTimeoutReason } from "../agents/failover/error.js";
import { ToolAuthorizationError } from "../agents/tool-input-error.js";
import { readAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import { createDefaultDeps } from "../cli/deps.js";
import { agentCommandFromGatewayIngress } from "../commands/agent.js";
import { getRuntimeConfig } from "../config/io.js";
import { isAbortError } from "../infra/abort-signal.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../runtime.js";
import { resolveAssistantResultText } from "./agent-event-assistant-text.js";
import type { ConversationEntry } from "./agent-prompt.js";
import { usesSharedSecretGatewayMethod } from "./gateway-owner-profile.js";
import type { AuthorizedGatewayHttpRequest } from "./http-auth-utils.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { resolveOpenAiCompatError, type OpenAiCompatError } from "./openai-compat-errors.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import {
  captureGatewayOperatorRunAuthority,
  isGatewayHttpSharedSecretOwner,
} from "./operator-run-authority.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { areGatewayUploadsEnabled, GATEWAY_UPLOADS_DISABLED_MESSAGE } from "./upload-policy.js";

export type OpenAiCompatibleHttpOptions<TConfig> = GatewayHttpRequestAuthOptions & {
  config?: TConfig;
  maxBodyBytes?: number;
  resolveGatewayContext?: GatewayContextResolver;
};

export type OpenAiCompatiblePendingToolCall = {
  id: string;
  name: string;
  arguments: string;
};

// Provider failures reach this boundary as FailoverErrors and run budgets abort with a
// TimeoutError; a bare abort is Gateway-owned cancellation, not an upstream provider timeout.
function isGatewayRunCancellation(error: unknown): boolean {
  if (!error || typeof error !== "object" || isFailoverError(error) || !isAbortError(error)) {
    return false;
  }
  return !isSignalTimeoutReason("cause" in error ? error.cause : undefined);
}

export function resolveOpenAiCompatibleAgentError(
  error: unknown,
  fallback?: OpenAiCompatError["error"],
): OpenAiCompatError {
  if (isClientToolNameConflictError(error)) {
    return {
      status: 400,
      error: { message: "invalid tool configuration", type: "invalid_request_error" },
    };
  }
  if (isGatewayRunCancellation(error)) {
    return { status: 500, error: { message: "agent run was cancelled", type: "api_error" } };
  }
  return (
    resolveOpenAiCompatError(error) ?? {
      status: 500,
      error: fallback ?? { message: "internal error", type: "api_error" },
    }
  );
}

export function readOpenAiHttpRunTerminal(result: unknown): {
  runFailed: boolean;
  incompleteTurnText?: string;
  stopReason: string | undefined;
  pendingToolCalls: OpenAiCompatiblePendingToolCall[] | undefined;
} {
  const meta = asOptionalRecord(asOptionalRecord(result)?.meta);
  const stopReasonRaw = meta?.stopReason;
  const stopReason = typeof stopReasonRaw === "string" ? stopReasonRaw : undefined;
  const runFailed = readAgentRunTerminalOutcome(result) === "failed";
  // Other failures must not expose diagnostic payloads as assistant recovery text.
  const incompleteTurnText =
    runFailed &&
    stopReason === "length" &&
    asOptionalRecord(meta?.error)?.kind === "incomplete_turn"
      ? resolveAssistantResultText(result)
      : undefined;
  const pendingRaw = meta?.pendingToolCalls;
  const pendingToolCalls = Array.isArray(pendingRaw)
    ? pendingRaw.flatMap((call): OpenAiCompatiblePendingToolCall[] => {
        const record = asOptionalRecord(call);
        const id = typeof record?.id === "string" ? record.id.trim() : "";
        const name = typeof record?.name === "string" ? record.name.trim() : "";
        const argsValue = record?.arguments;
        const argumentsValue =
          typeof argsValue === "string"
            ? argsValue
            : argsValue == null
              ? ""
              : JSON.stringify(argsValue);
        return id && name ? [{ id, name, arguments: argumentsValue }] : [];
      })
    : undefined;
  return {
    runFailed,
    ...(incompleteTurnText ? { incompleteTurnText } : {}),
    stopReason,
    pendingToolCalls,
  };
}

export async function runOpenAiCompatibleAgentCommand(params: {
  message: string;
  clientConversation?: ConversationEntry[];
  images?: ImageContent[];
  clientTools?: ClientToolDefinition[];
  extraSystemPrompt?: string;
  modelOverride?: string;
  streamParams?: AgentStreamParams;
  agentId: string;
  sessionKey: string;
  runId: string;
  messageChannel: string;
  senderIsOwner: boolean;
  requestAuth: AuthorizedGatewayHttpRequest;
  operatorScopes: readonly string[];
  abortSignal?: AbortSignal;
  hasCurrentClientAuthority?: () => boolean;
  hasClientUploads?: boolean;
  resolveGatewayContext?: GatewayContextResolver;
}) {
  params.abortSignal?.throwIfAborted();
  let admitted = false;
  const assertSourceCurrent = () => {
    if (!admitted && params.hasClientUploads && !areGatewayUploadsEnabled(getRuntimeConfig())) {
      throw new ToolAuthorizationError(GATEWAY_UPLOADS_DISABLED_MESSAGE);
    }
    if (!admitted && params.hasCurrentClientAuthority?.() === false) {
      throw new ToolAuthorizationError("Gateway requester authority changed");
    }
  };
  assertSourceCurrent();
  const client = createSyntheticPluginRuntimeClient({
    authenticatedUserProfile: params.requestAuth.authenticatedUserProfile,
    operatorRoleActor: params.requestAuth.operatorRoleActor,
    openclawIdPrincipal: params.requestAuth.openclawIdPrincipal,
    scopes: [...params.operatorScopes],
  });
  // Tunnel owners also retain their authenticated device, not just owner-profile attribution.
  const requiresOperatorContext =
    isGatewayHttpSharedSecretOwner(params.requestAuth) ||
    params.requestAuth.openclawIdPrincipal !== undefined ||
    resolveGatewayOperatorRoleActor(client)?.kind === "operator";
  const gatewayContext = requiresOperatorContext ? params.resolveGatewayContext?.() : undefined;
  if (requiresOperatorContext && !gatewayContext) {
    throw new Error("OpenAI-compatible operator execution requires a current Gateway context.");
  }
  const captured = gatewayContext
    ? await captureGatewayOperatorRunAuthority({
        client,
        httpRequestAuth: params.requestAuth,
        context: {
          getRuntimeConfig: gatewayContext.getRuntimeConfig,
          getCommittedRuntimeConfig: gatewayContext.getCommittedRuntimeConfig,
          resolveGatewayContext: params.resolveGatewayContext,
        },
        sourceAuthority: params.requestAuth.operatorAccessAuthority,
        hasCurrentClientAuthority: params.hasCurrentClientAuthority,
      })
    : undefined;
  try {
    assertSourceCurrent();
    captured?.authority.assertCurrent();
    const sourceSignal = captured?.authority.signal;
    const abortSignal =
      params.abortSignal && sourceSignal
        ? AbortSignal.any([params.abortSignal, sourceSignal])
        : (params.abortSignal ?? sourceSignal);
    abortSignal?.throwIfAborted();
    const result = await agentCommandFromGatewayIngress(
      {
        message: params.message,
        clientConversation: params.clientConversation,
        images: params.images?.length ? params.images : undefined,
        clientTools: params.clientTools?.length ? params.clientTools : undefined,
        extraSystemPrompt: params.extraSystemPrompt || undefined,
        model: params.modelOverride,
        streamParams: params.streamParams,
        // Global keys still need the selected agent when several agents exist.
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        runId: params.runId,
        deliver: false,
        messageChannel: params.messageChannel,
        senderIsOwner: usesSharedSecretGatewayMethod(params.requestAuth.authMethod)
          ? captured?.authority.scopes.includes(ADMIN_SCOPE) === true
          : params.senderIsOwner,
        bestEffortDeliver: false,
        allowModelOverride: params.modelOverride !== undefined,
        abortSignal,
        operatorAuthority: captured?.authority,
        assertSourceCurrent,
        onAdmittedRunContext: (context) => {
          assertSourceCurrent();
          bindGatewayContextResolver(context, params.resolveGatewayContext);
          // Admission takes request custody; the retained run keeps its original access grant.
          admitted = true;
        },
      },
      defaultRuntime,
      createDefaultDeps(),
    );
    captured?.authority.assertCurrent();
    return result;
  } finally {
    captured?.release();
  }
}
