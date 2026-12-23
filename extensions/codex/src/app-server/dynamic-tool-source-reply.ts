import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  captureToolAuthoredSourceReply,
  resolveMessageToolSourceReplyFinal,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexDynamicToolRuntimeResponse } from "./dynamic-tool-response-state.js";
import { CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE } from "./protocol.js";

export function applyCurrentMessageProvider(
  toolName: string,
  args: Record<string, unknown>,
  currentProvider: string | undefined,
): Record<string, unknown> {
  const hasProvider =
    (typeof args.provider === "string" && args.provider.trim().length > 0) ||
    (typeof args.channel === "string" && args.channel.trim().length > 0);
  const provider = currentProvider?.trim();
  if (toolName !== "message" || hasProvider || !provider) {
    return args;
  }
  return { ...args, provider };
}

export type CodexToolResultSourceReply = {
  toolConfirmed: boolean;
  final: boolean | undefined;
};

export function resolveCodexToolResultSourceReply(params: {
  canDeliverSourceReply: boolean | undefined;
  toolName: string;
  call: { callId: string; turnId: string; namespace?: string | null };
  resultIsError: boolean;
  rawResult: AgentToolResult<unknown>;
  result: AgentToolResult<unknown>;
  deliveredSourceReply: boolean;
  executedArgs: Record<string, unknown>;
  finalByDefault?: boolean;
  runId: string | undefined;
  response: CodexDynamicToolRuntimeResponse;
}): CodexToolResultSourceReply {
  const messageTool = params.toolName === "message";
  const toolConfirmed =
    messageTool &&
    !params.resultIsError &&
    (params.rawResult.terminate === true || params.result.terminate === true);
  const confirmed = messageTool && (toolConfirmed || params.deliveredSourceReply);
  const final = confirmed
    ? resolveMessageToolSourceReplyFinal(params.executedArgs, params.finalByDefault)
    : undefined;
  const payload =
    params.canDeliverSourceReply === true &&
    !params.resultIsError &&
    params.call.namespace === CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE
      ? captureToolAuthoredSourceReply({
          result: params.result,
          toolCallId: params.call.callId,
          idempotencyScope: params.runId ?? params.call.turnId,
        })
      : undefined;
  const toolAuthoredFinal = Boolean(payload);
  const continuesSourceReplyProgress = confirmed && final === false;
  const terminate =
    toolAuthoredFinal ||
    ((params.rawResult.terminate === true || params.result.terminate === true) &&
      !continuesSourceReplyProgress) ||
    [params.rawResult, params.result].some(
      ({ details }) =>
        isRecord(details) &&
        (details.yielded === true ||
          (typeof details.status === "string" &&
            details.status.trim().toLowerCase() === "yielded")),
    ) ||
    (confirmed && final === true) ||
    undefined;
  params.response.terminate = terminate;
  params.response.finalSourceReplyDelivered =
    (params.deliveredSourceReply && final === true) || undefined;
  if (payload) {
    params.response.toolAuthoredSourceReply = {
      ...payload,
      toolAuthoredForTurnId: params.call.turnId,
    };
  }
  return { toolConfirmed, final };
}
