import {
  Client,
  type Request,
  type RequestMethod,
  type RequestOptions,
  type ResultTypeMap,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { McpSessionInputRefusalError } from "./mcp-error.js";
import { mcpToolCallOutcomeSchema } from "./mcp-sdk-compatibility.js";

export { Client };

type MethodArgs<M extends RequestMethod> = [
  request: { method: M; params?: Record<string, unknown> },
  options?: RequestOptions,
];
type SchemaArgs<S extends StandardSchemaV1> = [
  request: Request,
  schema: S,
  options?: RequestOptions,
];

function hasExplicitSchema(
  args: MethodArgs<RequestMethod> | SchemaArgs<StandardSchemaV1>,
): args is SchemaArgs<StandardSchemaV1> {
  return args[1] !== undefined && "~standard" in args[1];
}

export class SessionMcpClient extends Client {
  protected override _getRequestHandler(method: string): never {
    throw new McpSessionInputRefusalError(method);
  }

  override request<M extends RequestMethod>(...args: MethodArgs<M>): Promise<ResultTypeMap[M]>;
  override request<S extends StandardSchemaV1>(
    ...args: SchemaArgs<S>
  ): Promise<StandardSchemaV1.InferOutput<S>>;
  override request(
    ...args: MethodArgs<RequestMethod> | SchemaArgs<StandardSchemaV1>
  ): Promise<unknown> {
    if (hasExplicitSchema(args)) {
      return super.request(...args);
    }
    const [request, options] = args;
    if (request.method === "tools/call") {
      if (this.getProtocolEra() === "modern") {
        this.acceptResultType("tools/call", "task");
      }
      return super.request(request, mcpToolCallOutcomeSchema, options);
    }
    return super.request(request, options);
  }
}
