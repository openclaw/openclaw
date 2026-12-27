import {
  Client as SdkClient,
  isSpecType,
  ProtocolError,
  SdkHttpError,
  type Request,
  type RequestMethod,
  type RequestOptions,
  type ResultTypeMap,
  type StandardSchemaV1,
  type Transport,
} from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  type DiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import {
  deferMcpToolSuccess,
  getMcpTraceOwner,
  type McpToolTraceOptions,
  runWithRestoredMcpTrace,
  startDiagnosticMcpRequest,
} from "../infra/diagnostic-trace-propagation.js";
import type { BundleMcpSession } from "./agent-bundle-mcp-runtime-shared.js";
import { isMcpConnectTimeout } from "./mcp-client-lifecycle.js";
import { isMcpRequestTimeoutError, McpSessionInputRefusalError } from "./mcp-error.js";
import { mcpToolCallOutcomeSchema } from "./mcp-sdk-compatibility.js";
import { runInDetachedMcpStartupContext } from "./mcp-startup-backoff.js";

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
  if (isMcpConnectTimeout(error) || isMcpConnectTimeout(signal?.reason)) {
    return { type: "timeout" };
  }
  if (signal?.aborted) {
    const reason = signal.reason;
    return {
      type:
        isMcpRequestTimeoutError(reason) ||
        (reason instanceof DOMException && reason.name === "TimeoutError")
          ? "timeout"
          : "cancelled",
    };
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

export async function traceMcpHandshake(
  {
    serverName,
    transportType,
    transport,
  }: Pick<BundleMcpSession, "serverName" | "transportType" | "transport">,
  connect: () => Promise<void>,
): Promise<void> {
  const active = getActiveDiagnosticTraceContext();
  if (!active) {
    return connect();
  }
  const parent = getMcpTraceOwner(active);
  const methods: {
    send: (this: Transport, ...args: Parameters<Transport["send"]>) => Promise<void>;
  } = transport;
  const send = methods.send;
  let pending: ((failure?: { type: string; rpcCode?: string }) => void) | undefined;
  let pendingSignal: AbortSignal | undefined;
  let receivedResult = false;
  const tracedSend: Transport["send"] = async (message, options) => {
    if (
      receivedResult &&
      "method" in message &&
      (message.method === "notifications/initialized" || message.method === "subscriptions/listen")
    ) {
      pending?.();
    }
    if (
      !("method" in message && "id" in message) ||
      (message.method !== "server/discover" && message.method !== "initialize")
    ) {
      return send.call(transport, message, options);
    }
    pending?.(receivedResult ? undefined : { type: "timeout" });
    receivedResult = false;
    const span = startDiagnosticMcpRequest(
      { serverName, transport: transportType, method: message.method },
      parent,
    );
    if (!span) {
      return send.call(transport, message, options);
    }
    const receive = transport.onmessage;
    const finish: NonNullable<typeof pending> = (failure) => {
      if (pending !== finish) {
        return;
      }
      pending = undefined;
      if (transport.onmessage === onReply) {
        Object.assign(transport, { onmessage: receive });
      }
      span.end(failure);
    };
    const onReply: NonNullable<Transport["onmessage"]> = (reply, extra) => {
      if ("id" in reply && reply.id === message.id && !("method" in reply)) {
        if ("error" in reply) {
          const code = String(reply.error.code);
          finish({ type: code, rpcCode: code });
        } else if (
          message.method === "server/discover" &&
          !isSpecType.DiscoverResult(reply.result)
        ) {
          finish({ type: "_OTHER" });
        } else {
          receivedResult = true;
        }
      }
      receive?.(reply, extra);
    };
    pending = finish;
    pendingSignal = options?.requestSignal;
    Object.assign(transport, { onmessage: onReply });
    try {
      await runWithRestoredMcpTrace(span.trace, () => send.call(transport, message, options));
    } catch (error) {
      finish(failureForError(error, options?.requestSignal));
      throw error;
    }
  };
  methods.send = tracedSend;
  try {
    await connect();
    pending?.(receivedResult ? undefined : { type: "_OTHER" });
  } catch (error) {
    pending?.(failureForError(error, pendingSignal));
    throw error;
  } finally {
    if (methods.send === tracedSend) {
      methods.send = send;
    }
  }
}

const startupParents = new WeakMap<SdkClient, DiagnosticTraceContext>();

export async function runDetachedMcpCatalogSetup<T>(
  client: SdkClient,
  start: () => Promise<T>,
): Promise<T> {
  const parent = getActiveDiagnosticTraceContext();
  if (!parent) {
    return runInDetachedMcpStartupContext(start);
  }
  startupParents.set(client, getMcpTraceOwner(parent));
  try {
    return await runInDetachedMcpStartupContext(start);
  } finally {
    startupParents.delete(client);
  }
}

export class Client extends SdkClient {
  traceTarget?: { serverName: string; transport: "stdio" | "sse" | "streamable-http" };

  override async listen(...args: Parameters<SdkClient["listen"]>): ReturnType<SdkClient["listen"]> {
    const span =
      this.traceTarget &&
      startDiagnosticMcpRequest(
        { ...this.traceTarget, method: "subscriptions/listen" },
        startupParents.get(this),
      );
    if (!span) {
      return super.listen(...args);
    }
    try {
      const subscription = await super.listen(...args);
      span.end();
      return subscription;
    } catch (error) {
      span.end(failureForError(error, args[1]?.signal));
      throw error;
    }
  }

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
      const options: (RequestOptions & McpToolTraceOptions) | undefined = hasExplicitSchema(args)
        ? args[2]
        : args[1];
      let result: unknown;
      try {
        result = await this.sendRequest(args);
      } catch (error) {
        span.end(failureForError(error, options?.signal));
        throw error;
      }
      const completed =
        method === "tasks/get" && isRecord(result) && result.status === "completed"
          ? result
          : undefined;
      const output = completed ? completed.result : result;
      const defer = (method === "tools/call" || completed) && options?.[deferMcpToolSuccess];
      if (isRecord(output) && output.isError === true) {
        span.end({ type: "_OTHER" });
      } else if (defer) {
        defer((failure) => span.end(failure));
      } else {
        span.end();
      }
      return result;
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
