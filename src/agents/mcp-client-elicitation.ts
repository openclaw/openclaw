import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { assertionSucceeds } from "../shared/assertion.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";

export const MCP_ELICITATION_TIMEOUT_MS = 600_000;

export type McpElicitationHandler = (request: {
  method: "elicitation/create" | "openai/elicitation/create";
  requestId?: string | number;
  params: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<{
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}>;
const handlers = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpElicitationHandler"),
  () => new AsyncLocalStorage<McpElicitationHandler>(),
);
export function runWithMcpElicitationHandler<T>(handler: McpElicitationHandler, run: () => T): T {
  return handlers.run(handler, run);
}
const urlPresenters = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpElicitationUrlPresenter"),
  () => new AsyncLocalStorage<(url: string) => void>(),
);
/**
 * Agent turns show URL requests as the reply's Connect card. The card reaches the user
 * only after the tool call returns, so the request is answered `cancel` at once.
 */
export function runWithMcpUrlPresenter<T>(present: (url: string) => void, run: () => T): T {
  return urlPresenters.run(present, run);
}
/** Capture the current tool caller for harness-native, out-of-band requests. */
export function captureMcpClientElicitation() {
  const handler = handlers.getStore();
  if (!handler) {
    return undefined;
  }
  const restore = AsyncLocalStorage.snapshot();
  return {
    signal: getSessionMcpRequestSignal(),
    handle: (request: Parameters<McpElicitationHandler>[0]) => restore(handler, request),
  };
}

/** Transport adapter only: the shared structured-input compiler owns form semantics. */
export function createMcpClientElicitationHandler(params: {
  sessionKey: string;
  agentId?: string;
  assertCurrent: () => void;
  gatewayCall?:
    | import("./harness/gateway-question-dispatch.js").AgentHarnessQuestionGatewayCall
    | import("./harness/gateway-question-dispatch.js").AgentQuestionDispatcher;
  /**
   * Shows the question in the chat that started the run. Without it, only the
   * Control UI shows the question card, as for runs with no chat.
   */
  delivery?: import("./harness/user-input-bridge.js").RunAgentHarnessGatewayQuestionParams["delivery"];
  prepareResourceContext?: (request: {
    requestId: string | number;
    snapshot: Record<string, unknown>;
    signal: AbortSignal;
  }) => Promise<{
    context: import("./harness/structured-input-boundary.js").StructuredInputResourceContext;
    dispose: () => void | Promise<void>;
  }>;
}): McpElicitationHandler {
  return async (request) => {
    params.assertCurrent();
    const [
      {
        compileStructuredInputForm,
        compileStructuredInputUrl,
        snapshotStructuredInput,
        isStructuredInputRecord,
      },
      { runStructuredInput },
      { ProtocolError, ProtocolErrorCode },
    ] = await Promise.all([
      import("./harness/structured-input.js"),
      import("./harness/structured-input-execution.js"),
      import("@modelcontextprotocol/client"),
    ]);
    params.assertCurrent();
    const rich = request.method === "openai/elicitation/create";
    const value = snapshotStructuredInput(request.params, { richForm: rich });
    if (!isStructuredInputRecord(value)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Malformed MCP elicitation request");
    }
    const resource =
      rich && params.prepareResourceContext && value.mode !== "url"
        ? await params.prepareResourceContext({
            requestId: request.requestId ?? randomUUID(),
            snapshot: value,
            signal: request.signal,
          })
        : undefined;
    try {
      const input =
        value.mode === "url"
          ? compileStructuredInputUrl({
              url: value.url,
              elicitationId: value.elicitationId,
              message: value.message,
              fallbackMessage: "MCP server needs input",
              protocolName: "MCP",
            })
          : compileStructuredInputForm({
              schema: value.requestedSchema,
              message: typeof value.message === "string" ? value.message : undefined,
              fallbackMessage: "MCP server needs input",
              options: {
                protocolName: rich ? "OpenAI" : "MCP",
                allowRichForms: rich,
                ...(resource ? { resourceContext: resource.context } : {}),
                allowEmptyForm: true,
                minimumChoiceCount: 1,
                allowEnumNames: true,
                metadata: { secretPath: ["isSecret"] },
              },
            });
      if (input.kind === "unsupported") {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, input.message);
      }
      // Question cards render only field questions, so the server's description of the action
      // has to travel with the first one.
      const [first] = !rich && input.plan.kind === "form" ? input.plan.fields : [];
      if (first && input.plan.kind === "form" && typeof value.message === "string") {
        first.question = {
          ...first.question,
          question: `${input.plan.intro}\n\n${first.question.question}`,
        };
      }
      const presentUrl = urlPresenters.getStore();
      if (input.plan.kind === "url" && input.plan.question.url && presentUrl) {
        presentUrl(input.plan.question.url);
        return { action: "cancel" };
      }
      const result = await runStructuredInput({
        input,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        timeoutMs: MCP_ELICITATION_TIMEOUT_MS,
        delivery: params.delivery ?? {},
        gatewayCall: params.gatewayCall,
        signal: request.signal,
        isActive: () => assertionSucceeds(() => params.assertCurrent()),
      });
      params.assertCurrent();
      return result.status === "answered"
        ? { action: "accept", content: result.content }
        : {
            action:
              result.status === "declined" || result.status === "unsupported"
                ? "decline"
                : "cancel",
          };
    } finally {
      await resource?.dispose();
    }
  };
}
