import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getSessionMcpRequestSignal,
  runWithSessionMcpRequestSignal,
} from "../agents/agent-bundle-mcp-request-context.js";
import {
  createMcpClientElicitationHandler,
  runWithMcpElicitationHandler,
} from "../agents/mcp-client-elicitation.js";
import type { McpAppFormOrigin, McpFormResourceUpload } from "../agents/mcp-ui-resource.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
export async function callMcpAppToolWithElicitation(params: {
  options: GatewayRequestHandlerOptions;
  origin: McpAppFormOrigin;
  toolName: string;
  input: Record<string, unknown>;
  assertCurrent: () => void;
  signal?: AbortSignal;
  uploadResources?: McpFormResourceUpload;
  _meta?: Record<string, unknown>;
}) {
  const signals = [params.options.signal, params.signal, getSessionMcpRequestSignal()].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertCurrent();
    params.origin.assertCurrent();
  };
  assertCurrent();
  const questions = new Map<string, import("./question-manager.js").QuestionObservation>();
  const retireQuestions = () => {
    const manager = params.options.context.questionManager;
    for (const [id, observation] of questions) {
      try {
        if (manager && observation.isCurrent() && observation.record.status === "pending") {
          manager.cancel(id, "mcp-app-request-retired");
        }
      } catch (error) {
        logWarn(`mcp-app: question cleanup failed: ${formatErrorMessage(error)}`);
      }
      questions.delete(id);
    }
  };
  signal.addEventListener("abort", retireQuestions, { once: true });
  const gatewayCall: import("../agents/harness/gateway-question-dispatch.js").AgentQuestionDispatcher =
    {
      version: 2,
      call: async ({ method, params: requestParams, signal: requestSignal, authority }) => {
        const assertDispatchCurrent = () => {
          assertCurrent();
          if (authority.kind === "source-bound") {
            authority.assertCurrent();
          }
        };
        assertDispatchCurrent();
        const { handleGatewayRequest } = await import("./server-methods.js");
        assertDispatchCurrent();
        return await new Promise<unknown>((resolve, reject) => {
          void handleGatewayRequest({
            req: { type: "req", id: randomUUID(), method, params: requestParams },
            client: params.options.client,
            context: params.options.context,
            methodRegistry: params.options.context.getGatewayMethodRegistry?.(),
            isWebchatConnect: params.options.isWebchatConnect,
            signal: requestSignal ?? signal,
            sessionMutationCommitGuard: assertDispatchCurrent,
            hasCurrentClientAuthority: params.options.hasCurrentClientAuthority,
            respond: (ok, result, error) => {
              if (!ok) {
                reject(new Error(error?.message ?? "App question request failed"));
                return;
              }
              if (method === "question.request") {
                const id = asOptionalRecord(result)?.id;
                const observation =
                  typeof id === "string"
                    ? params.options.context.questionManager?.observe(id)
                    : undefined;
                if (observation && typeof id === "string") {
                  questions.set(id, observation);
                  if (signal.aborted) {
                    retireQuestions();
                  }
                }
              }
              resolve(result);
            },
          }).catch(reject);
        });
      },
    };
  const handler = createMcpClientElicitationHandler({
    sessionKey: params.origin.sessionKey,
    agentId: params.origin.agentId,
    assertCurrent,
    gatewayCall,
    prepareResourceContext: async (request) => {
      const { createMcpAppFormResourceContext } = await import("./mcp-app-form-resources.js");
      assertCurrent();
      return createMcpAppFormResourceContext({
        snapshot: request.snapshot,
        signal: request.signal,
        origin: params.origin,
        uploadResources: params.uploadResources,
      });
    },
  });
  try {
    return await runWithSessionMcpRequestSignal(signal, () =>
      runWithMcpElicitationHandler(handler, () =>
        params.origin.runtime.callTool(params.origin.serverName, params.toolName, params.input, {
          ...(params._meta ? { _meta: params._meta } : {}),
          assertCurrent,
        }),
      ),
    );
  } finally {
    signal.removeEventListener("abort", retireQuestions);
    retireQuestions();
  }
}
