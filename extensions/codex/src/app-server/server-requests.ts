import { isDeepStrictEqual } from "node:util";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { AsyncWorkScope } from "openclaw/plugin-sdk/concurrency-runtime";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { addSafeTimeoutDelayGraceMs } from "openclaw/plugin-sdk/number-runtime";
import {
  dynamicToolResponseGraceMs,
  resolveDynamicToolServerRequestTimeoutMs,
} from "./dynamic-tool-execution.js";
import { createCodexElicitationResponse } from "./elicitation-response.js";
import { readCodexDynamicToolCallParams } from "./protocol-validators.js";
import { isJsonObject, type JsonValue, type RpcRequest, type RpcResponse } from "./protocol.js";

export class CodexServerRequestResolvedError extends Error {
  constructor() {
    super("Codex server request resolved by another client");
    this.name = "CodexServerRequestResolvedError";
  }
}

export type CodexServerRequestHandler = (
  request: Required<Pick<RpcRequest, "id" | "method">> & { params?: JsonValue },
  signal?: AbortSignal,
  setExecutionTimeoutMs?: (timeoutMs: number | null) => void,
) => Promise<JsonValue | undefined> | JsonValue | undefined;

type ServerRequest = Parameters<CodexServerRequestHandler>[0];

export class CodexServerRequests {
  readonly handlers = new Set<CodexServerRequestHandler>();
  private readonly refreshWork = new AsyncWorkScope();
  private closed = false;
  private closing: Promise<void> | undefined;
  private readonly active = new Map<
    string | number,
    {
      threadId: JsonValue | undefined;
      controller: AbortController;
      readRequest?: ServerRequest;
    }
  >();

  constructor(
    private readonly respond: (response: RpcResponse) => void,
    private readonly config?: Parameters<typeof resolveDynamicToolServerRequestTimeoutMs>[1],
  ) {}

  resolve(params: JsonValue | undefined): void {
    if (!isJsonObject(params) || typeof params.threadId !== "string") {
      return;
    }
    const id = params.requestId;
    if (typeof id !== "string" && typeof id !== "number") {
      return;
    }
    const request = this.active.get(id);
    if (request?.threadId === params.threadId) {
      this.active.delete(id);
      request.controller.abort(new CodexServerRequestResolvedError());
    }
  }

  close(error: Error): Promise<void> {
    this.closed = true;
    this.closing ??= this.refreshWork.drain();
    const requests = [...this.active.values()];
    this.active.clear();
    for (const request of requests) {
      request.controller.abort(error);
    }
    return this.closing;
  }

  async handle(request: ServerRequest): Promise<void> {
    if (this.closed) {
      return;
    }
    const dynamicTool = request.method === "item/tool/call";
    const previous = this.active.get(request.id);
    const call = dynamicTool ? readCodexDynamicToolCallParams(request.params) : undefined;
    if (previous?.readRequest && isDeepStrictEqual(previous.readRequest, request)) {
      return;
    }
    const controller = new AbortController();
    const entry = {
      threadId: isJsonObject(request.params) ? request.params.threadId : undefined,
      controller,
      readRequest: call?.tool === "read" ? request : undefined,
    };
    this.active.set(request.id, entry);
    if (previous?.readRequest) {
      previous.controller.abort(new CodexServerRequestResolvedError());
    }
    const deadline = createDeferred<JsonValue | undefined>();
    const onAbort = () => deadline.resolve(undefined);
    controller.signal.addEventListener("abort", onAbort, { once: true });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timeoutMs = resolveDynamicToolServerRequestTimeoutMs(call, this.config);
    let settled = false;
    let executionTimeoutResolved = false;
    const armTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        embeddedAgentLog.warn("codex app-server server request timed out", {
          id: request.id,
          method: request.method,
          timeoutMs,
        });
        deadline.resolve(
          failedToolResponse(
            `OpenClaw dynamic tool call timed out after ${timeoutMs}ms before sending a response to Codex.`,
          ),
        );
        controller.abort(new Error("codex app-server server request timed out"));
      }, timeoutMs);
      timeout.unref?.();
    };
    const setExecutionTimeoutMs = (executionTimeoutMs: number | null) => {
      if (
        settled ||
        controller.signal.aborted ||
        executionTimeoutResolved ||
        (executionTimeoutMs !== null &&
          (!Number.isFinite(executionTimeoutMs) || executionTimeoutMs <= 0))
      ) {
        return;
      }
      executionTimeoutResolved = true;
      if (executionTimeoutMs === null) {
        clearTimeout(timeout);
        return;
      }
      timeoutMs = addSafeTimeoutDelayGraceMs(
        executionTimeoutMs,
        dynamicToolResponseGraceMs(this.config),
      );
      armTimeout();
    };
    if (dynamicTool) {
      armTimeout();
    }
    const run = async () => {
      for (const handler of this.handlers) {
        if (controller.signal.aborted) {
          return undefined;
        }
        const result = await handler(
          request,
          controller.signal,
          dynamicTool ? setExecutionTimeoutMs : undefined,
        );
        if (result !== undefined) {
          return result;
        }
      }
      return undefined;
    };
    try {
      const work =
        request.method === "account/chatgptAuthTokens/refresh"
          ? this.refreshWork.track(run)
          : run();
      const result = await Promise.race([work, deadline.promise]);
      if (this.active.get(request.id) === entry) {
        this.respond({
          id: request.id,
          result: result === undefined ? defaultServerRequestResponse(request) : result,
        });
      }
    } catch (error) {
      if (this.active.get(request.id) === entry) {
        embeddedAgentLog.warn("codex app-server server request handler failed", {
          id: request.id,
          method: request.method,
          error,
        });
        this.respond({
          id: request.id,
          error: { code: -32603, message: coerceErrorMessage(error) },
        });
      }
    } finally {
      settled = true;
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", onAbort);
      if (this.active.get(request.id) === entry) {
        this.active.delete(request.id);
      }
    }
  }
}

function defaultServerRequestResponse(request: ServerRequest): JsonValue {
  if (request.method === "item/tool/call") {
    return failedToolResponse(
      "OpenClaw did not register a handler for this tool call. Native Codex subagents cannot run OpenClaw tools: ask the parent agent to call this tool, or ask it to use sessions_spawn for a worker that needs OpenClaw tools.",
    );
  }
  if (
    request.method === "item/commandExecution/requestApproval" ||
    request.method === "item/fileChange/requestApproval"
  ) {
    return { decision: "decline" };
  }
  if (request.method === "item/permissions/requestApproval") {
    return { permissions: {}, scope: "turn" };
  }
  if (request.method === "item/tool/requestUserInput") {
    return { answers: {} };
  }
  if (request.method === "mcpServer/elicitation/request") {
    return createCodexElicitationResponse("decline", null, {
      message: "OpenClaw has no interactive handler for this elicitation.",
    });
  }
  return {};
}

function failedToolResponse(text: string): JsonValue {
  return {
    contentItems: [{ type: "inputText", text }],
    success: false,
  };
}
