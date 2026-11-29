import {
  Client,
  type Request,
  type RequestMethod,
  type RequestOptions,
  type ResultTypeMap,
  type StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { McpSessionInputRefusalError } from "./mcp-error.js";
import { mcpCallToolResultSchema } from "./mcp-sdk-compatibility.js";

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

/** Keep the published session result contract when SDK callTool adds transport headers. */
export class SessionMcpClient extends Client {
  // The SDK looks up an embedded input handler on every round, including after a
  // state-only deferral. A deferral can resume, but it cannot authorize client input.
  protected override _getRequestHandler(method: string) {
    if (this.getProtocolEra() === "modern") {
      throw new McpSessionInputRefusalError(method);
    }
    // oxlint-disable-next-line no-underscore-dangle -- Delegate legacy lookups to the SDK's documented protected accessor.
    return super._getRequestHandler(method);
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
      return super.request(request, mcpCallToolResultSchema, options);
    }
    return super.request(request, options);
  }
}
