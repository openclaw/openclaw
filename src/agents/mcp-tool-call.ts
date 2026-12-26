import {
  Client as SdkClient,
  ProtocolError,
  SdkHttpError,
  type Request,
  type RequestMethod,
  type RequestOptions,
  type ResultTypeMap,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { startDiagnosticMcpRequest } from "../infra/diagnostic-trace-propagation.js";
import { isMcpRequestTimeoutError, McpSessionInputRefusalError } from "./mcp-error.js";
import { mcpToolCallOutcomeSchema } from "./mcp-sdk-compatibility.js";

type MethodArgs<M extends RequestMethod> = [
  request: { method: M; params?: Record<string, unknown> },
  options?: RequestOptions,
];
type SchemaArgs<S extends StandardSchemaV1> = [
  request: Request,
  schema: S,
  options?: RequestOptions,
];

type RequestArgs = MethodArgs<RequestMethod> | SchemaArgs<StandardSchemaV1>;

function hasExplicitSchema(args: RequestArgs): args is SchemaArgs<StandardSchemaV1> {
  return args[1] !== undefined && "~standard" in args[1];
}

function failureForError(error: unknown, signal: AbortSignal | undefined) {
  if (signal?.aborted && !isMcpRequestTimeoutError(signal.reason)) {
    return { type: "cancelled" };
  }
  if (error instanceof ProtocolError) {
    const rpcCode = String(error.code);
    return { type: rpcCode, rpcCode };
  }
  if (error instanceof SdkHttpError) {
    return { type: String(error.status) };
  }
  return { type: isMcpRequestTimeoutError(error) ? "timeout" : "_OTHER" };
}

export class Client extends SdkClient {
  traceTarget?: { serverName: string; transport: "stdio" | "sse" | "streamable-http" };

  override request<M extends RequestMethod>(...args: MethodArgs<M>): Promise<ResultTypeMap[M]>;
  override request<S extends StandardSchemaV1>(
    ...args: SchemaArgs<S>
  ): Promise<StandardSchemaV1.InferOutput<S>>;
  override request(...args: RequestArgs): Promise<unknown> {
    const { method, params } = args[0];
    const span =
      this.traceTarget &&
      startDiagnosticMcpRequest({
        ...this.traceTarget,
        method,
        toolName:
          method === "tools/call" && typeof params?.name === "string" ? params.name : undefined,
      });
    if (!span) {
      return this.sendRequest(args);
    }
    return runWithDiagnosticTraceContext(span.trace, async () => {
      let failure;
      try {
        const result = await this.sendRequest(args);
        if (isRecord(result) && result.isError === true) {
          failure = { type: "_OTHER" };
        }
        return result;
      } catch (error) {
        const options = hasExplicitSchema(args) ? args[2] : args[1];
        failure = failureForError(error, options?.signal);
        throw error;
      } finally {
        span.end(failure);
      }
    });
  }

  protected sendRequest(args: RequestArgs): Promise<unknown> {
    if (hasExplicitSchema(args)) {
      return super.request(...args);
    }
    return super.request(args[0], args[1]);
  }
}

export class SessionMcpClient extends Client {
  protected override _getRequestHandler(method: string): never {
    throw new McpSessionInputRefusalError(method);
  }

  protected override sendRequest(args: RequestArgs): Promise<unknown> {
    if (hasExplicitSchema(args)) {
      return super.sendRequest(args);
    }
    const [request, options] = args;
    if (request.method === "tools/call") {
      if (this.getProtocolEra() === "modern") {
        this.acceptResultType("tools/call", "task");
      }
      return super.sendRequest([request, mcpToolCallOutcomeSchema, options]);
    }
    return super.sendRequest(args);
  }
}
