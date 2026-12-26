import {
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  SSEClientTransport,
  SseError,
  type SSEClientTransportOptions,
  StreamableHTTPClientTransport,
  SdkHttpError,
  SdkErrorCode,
  type StreamableHTTPClientTransportOptions,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  type FetchLike,
  type Transport,
  type JSONRPCMessage,
  isInitializeRequest,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  isSpecType,
} from "@modelcontextprotocol/client";
import { isSensitiveUrlQueryParamName } from "@openclaw/net-policy/redact-sensitive-url";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { z } from "zod";
import { sleepWithAbort } from "../infra/backoff.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { runInDetachedGuardedFetchContext } from "../infra/net/fetch-request-authority.js";
import {
  collectRequestHeaderSecretValues,
  createNormalizedSecretRedactor,
} from "../infra/request-header-secrets.js";
import { parseRetryAfterHeaderSeconds } from "../infra/retry-after.js";
import { isSecretValueRegisteredForRedaction } from "../logging/secret-redaction-registry.js";
import { monotonicDeadlineAfter } from "../shared/monotonic-time.js";
import { isMcpServiceAvailabilityError } from "./mcp-error.js";
import { recordMcpInitializeRetryDeadline } from "./mcp-startup-backoff.js";

const STREAM_RETRY_EXHAUSTED_RE = /^Maximum reconnection attempts \(\d+\) exceeded\.$/;
const SESSION_TERMINATION_TIMEOUT_MS = 5_000;

export class McpSseSessionExpiredError extends Error {}

class McpHttpResponseTooLargeError extends Error {
  readonly code = "MCP_HTTP_RESPONSE_TOO_LARGE";

  constructor(unit: "HTTP response" | "SSE event") {
    super(`MCP ${unit} exceeds ${STDIO_DEFAULT_MAX_BUFFER_SIZE} bytes`);
    this.name = "McpHttpResponseTooLargeError";
  }
}

function isMcpSseEventTooLargeError(error: Error): boolean {
  return error.message.includes(`MCP SSE event exceeds ${STDIO_DEFAULT_MAX_BUFFER_SIZE} bytes`);
}

function isEventStreamResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type");
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}

function limitMcpResponseStream<Chunk extends Uint8Array>(
  body: ReadableStream<Chunk>,
  eventStream: boolean,
  onSseLine?: (bytes: Uint8Array, complete: boolean) => void,
): ReadableStream<Chunk> {
  let messageBytes = 0;
  let retainedEventBytes = 0;
  let lineBytes = 0;
  let lineIsComment = false;
  let previousByteWasCr = false;

  const checkEventLimit = () => {
    if (retainedEventBytes + lineBytes > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
      throw new McpHttpResponseTooLargeError("SSE event");
    }
  };
  const finishEventLine = () => {
    if (lineBytes === 0) {
      retainedEventBytes = 0;
    } else if (!lineIsComment) {
      retainedEventBytes += lineBytes + 1;
    }
    lineBytes = 0;
    lineIsComment = false;
    checkEventLimit();
  };

  const reader = body.getReader();
  return new ReadableStream<Chunk>({
    async pull(controller) {
      let readResult;
      try {
        readResult = await reader.read();
      } catch (err) {
        controller.error(err);
        return;
      }
      const { done, value: chunk } = readResult;
      if (done) {
        controller.close();
        return;
      }
      try {
        if (!eventStream) {
          messageBytes += chunk.byteLength;
          if (messageBytes > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
            throw new McpHttpResponseTooLargeError("HTTP response");
          }
          controller.enqueue(chunk);
          return;
        }

        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        let cursor = previousByteWasCr && bytes[0] === 0x0a ? 1 : 0;
        if (bytes.length > 0) {
          previousByteWasCr = false;
        }
        let lf = bytes.indexOf(0x0a, cursor);
        let cr = bytes.indexOf(0x0d, cursor);
        while (cursor < bytes.length) {
          const delimiter = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr);
          const end = delimiter < 0 ? bytes.length : delimiter;
          if (end > cursor) {
            if (lineBytes === 0) {
              lineIsComment = bytes[cursor] === 0x3a;
            }
            lineBytes += end - cursor;
            previousByteWasCr = false;
            checkEventLimit();
          }
          onSseLine?.(bytes.subarray(cursor, end), delimiter >= 0);
          if (delimiter < 0) {
            break;
          }
          finishEventLine();
          previousByteWasCr = bytes[delimiter] === 0x0d;
          cursor = delimiter + 1;
          if (previousByteWasCr && bytes[cursor] === 0x0a) {
            cursor += 1;
            previousByteWasCr = false;
          }
          if (lf >= 0 && lf < cursor) {
            lf = bytes.indexOf(0x0a, cursor);
          }
          if (cr >= 0 && cr < cursor) {
            cr = bytes.indexOf(0x0d, cursor);
          }
        }
        controller.enqueue(chunk);
      } catch (err) {
        void reader.cancel(err).catch(() => undefined);
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

function limitMcpHttpResponse(response: Response): Response {
  if (!response.body) {
    return response;
  }
  return new Response(limitMcpResponseStream(response.body, isEventStreamResponse(response)), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function withMcpHttpResponseLimits(fetchFn: FetchLike): FetchLike {
  return async (input, init) => limitMcpHttpResponse(await fetchFn(input, init));
}

function throwMcpDiscoveryRateLimit(response: Response, init?: RequestInit): void {
  if (init?.method !== "POST" || response.status !== 429 || typeof init.body !== "string") {
    return;
  }
  const message: unknown = JSON.parse(init.body);
  if (
    message !== null &&
    typeof message === "object" &&
    "method" in message &&
    (message.method === "tools/list" || isInitializeRequest(message)) &&
    "id" in message
  ) {
    const seconds = parseRetryAfterHeaderSeconds(response.headers.get("retry-after"));
    const retryAfterMs =
      seconds === undefined ? undefined : monotonicDeadlineAfter(seconds * 1_000);
    if (message.method === "initialize" && retryAfterMs !== undefined) {
      recordMcpInitializeRetryDeadline(retryAfterMs);
    }
    void response.body?.cancel().catch(() => undefined);
    throw new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      message.method === "tools/list"
        ? "Error POSTing to endpoint: MCP tool listing rate limited"
        : "MCP initialization rate limited (HTTP 429)",
      {
        status: 429,
        mcpMethod: message.method,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      },
    );
  }
}

type EventSourceFetch = NonNullable<
  NonNullable<SSEClientTransportOptions["eventSourceInit"]>["fetch"]
>;
type EventSourceResponse = Awaited<ReturnType<EventSourceFetch>>;

function toEventSourceByteStream(
  body: NonNullable<EventSourceResponse["body"]>,
): ReadableStream<Uint8Array> {
  if (body instanceof ReadableStream) {
    return body;
  }
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await reader.read();
      if (result.done) {
        controller.close();
        return;
      }
      if (!(result.value instanceof Uint8Array)) {
        await reader.cancel();
        throw new TypeError("MCP SSE response body must contain byte chunks");
      }
      controller.enqueue(new Uint8Array(result.value));
    },
    async cancel() {
      await reader.cancel();
    },
  });
}

function limitMcpEventSourceResponse(
  response: EventSourceResponse,
  onEndpoint: (data: string) => void,
): Response {
  if (!response.body && response instanceof Response) {
    return response;
  }
  const headers = response instanceof Response ? response.headers : new Headers();
  if (!(response instanceof Response)) {
    for (const name of ["content-type", "www-authenticate"]) {
      const value = response.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
  }
  const observeLine =
    response.status === 200 &&
    headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream"
      ? createSseEndpointObserver(onEndpoint)
      : undefined;
  const body = response.body
    ? limitMcpResponseStream(toEventSourceByteStream(response.body), true, observeLine)
    : null;
  const limitedResponse = new Response(body, {
    status: response.status,
    ...(response instanceof Response ? { statusText: response.statusText } : {}),
    headers,
  });
  Object.defineProperties(limitedResponse, {
    url: { value: response.url },
    redirected: { value: response.redirected },
  });
  return limitedResponse;
}

function createSseEndpointObserver(onEndpoint: (data: string) => void) {
  const decoder = new TextDecoder();
  const fragments: string[] = [];
  let eventType = "";
  const dataLines: string[] = [];
  return (bytes: Uint8Array, complete: boolean) => {
    const text = decoder.decode(bytes, { stream: true });
    if (!complete) {
      fragments.push(text);
      return;
    }
    const line = fragments.length > 0 ? fragments.join("") + text : text;
    fragments.length = 0;
    if (line === "") {
      if (eventType === "endpoint" && dataLines.length > 0) {
        onEndpoint(dataLines.join("\n"));
      }
      eventType = "";
      dataLines.length = 0;
      return;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
    if (field === "event") {
      eventType = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  };
}

export function createMcpHttpErrorRedactor(url: URL, headers?: HeadersInit) {
  const values = new Set<string>();
  for (const part of [url.href, url.pathname, ...url.pathname.split("/")]) {
    if (isSecretValueRegisteredForRedaction(part)) {
      values.add(part);
    }
    try {
      const decoded = decodeURIComponent(part);
      if (isSecretValueRegisteredForRedaction(decoded)) {
        values.add(decoded);
      }
    } catch {}
  }
  for (const [name, value] of url.searchParams) {
    if (isSensitiveUrlQueryParamName(name) || isSecretValueRegisteredForRedaction(value)) {
      values.add(value);
    }
  }
  let redact: ReturnType<typeof createNormalizedSecretRedactor> | undefined;
  return {
    observeAuthorization: (authorization: string) => {
      for (const value of collectRequestHeaderSecretValues({ authorization })) {
        if (!values.has(value)) {
          values.add(value);
          redact = undefined;
        }
      }
    },
    redact: (message: string) => {
      if (!redact) {
        for (const [name, value] of new Headers(headers)) {
          if (
            isSensitiveUrlQueryParamName(name) ||
            name === "proxy-authorization" ||
            name === "x-goog-api-key" ||
            name === "cookie" ||
            isSecretValueRegisteredForRedaction(value)
          ) {
            for (const secret of collectRequestHeaderSecretValues(
              { [name]: value },
              { includeCookieComponents: true },
            )) {
              values.add(secret);
            }
          }
        }
        redact = createNormalizedSecretRedactor([...values]);
      }
      return redact(message);
    },
  };
}

export abstract class OpenClawMcpHttpTransport implements Transport {
  constructor(private readonly redactErrorMessage: (message: string) => string) {}

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  invalidReply?: string;
  discoveryRequests?: Map<string, string>;
  protected closed = false;
  private closeEmitted = false;

  protected emitClose(): void {
    if (this.closeEmitted) {
      return;
    }
    this.closeEmitted = true;
    this.discoveryRequests = undefined;
    this.onclose?.();
  }

  protected emitError(error: Error): void {
    if (!this.closed) {
      this.onerror?.(error);
    }
  }

  protected trackRequest(message: JSONRPCMessage): void {
    if (isJSONRPCRequest(message)) {
      this.discoveryRequests?.set(String(message.id), message.method);
    }
  }

  private checkDiscoveryReply(message: JSONRPCMessage): void {
    if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) {
      return;
    }
    const id = String(message.id);
    const method = this.discoveryRequests?.get(id);
    if (method === undefined) {
      this.recordInvalidReply("a reply with an unknown request id");
    } else if (
      method === "server/discover" &&
      isJSONRPCResultResponse(message) &&
      !isSpecType.DiscoverResult(message.result)
    ) {
      this.recordInvalidReply("an invalid result");
    } else {
      this.invalidReply = undefined;
    }
    this.discoveryRequests?.delete(id);
  }

  private recordInvalidReply(reply: string): void {
    const method = [...(this.discoveryRequests?.values() ?? [])].at(-1);
    if (method !== undefined) {
      this.invalidReply = `${reply} during ${method}`;
    }
  }

  protected abstract readonly transport: Transport & { setProtocolVersion(version: string): void };
  protected abstract onTransportError(error: Error): void;

  async start(): Promise<void> {
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onmessage = (message) => {
      this.checkDiscoveryReply(message);
      this.onmessage?.(
        "error" in message
          ? {
              ...message,
              error: { ...message.error, message: this.redactErrorMessage(message.error.message) },
            }
          : message,
      );
    };
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onclose = () => this.emitClose();
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onerror = (error) => {
      if (error instanceof SyntaxError || error instanceof z.ZodError) {
        this.recordInvalidReply("a malformed JSON-RPC message");
      }
      this.onTransportError(error);
    };
    await this.transport.start();
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.transport.close();
    this.emitClose();
  }

  setProtocolVersion(version: string): void {
    this.transport.setProtocolVersion(version);
  }

  abstract send(message: JSONRPCMessage): Promise<void>;
}

export class OpenClawSSEClientTransport extends OpenClawMcpHttpTransport {
  protected readonly transport: SSEClientTransport;
  private announcedEndpoint?: string;
  private eventStreamFailure?: unknown;
  private sessionReplacedError?: McpSseSessionExpiredError;

  constructor(
    url: URL,
    options?: SSEClientTransportOptions,
    redactErrorMessage = createMcpHttpErrorRedactor(url, options?.requestInit?.headers).redact,
    private readonly startInOwnerContext = false,
  ) {
    super(redactErrorMessage);
    const baseFetch = options?.fetch ?? fetch;
    const limitedFetch = withMcpHttpResponseLimits(baseFetch);
    const eventSourceInit = options?.eventSourceInit;
    const configuredEventSourceFetch = eventSourceInit?.fetch;
    this.transport = new SSEClientTransport(url, {
      ...options,
      fetch: async (input, init) => {
        const response = await limitedFetch(input, init);
        throwMcpDiscoveryRateLimit(response, init);
        if (init?.method === "POST" && response.status === 404) {
          const text = await response.text().catch(() => null);
          throw new McpSseSessionExpiredError(`Error POSTing to endpoint (HTTP 404): ${text}`);
        }
        if (
          init?.method === "POST" &&
          response.status >= 400 &&
          !(response.status === 401 && options?.authProvider)
        ) {
          const text = await response.text().catch(() => null);
          throw new SdkHttpError(
            SdkErrorCode.ClientHttpNotImplemented,
            `Error POSTing to endpoint (HTTP ${response.status}): ${text}`,
            { status: response.status, statusText: response.statusText, text },
          );
        }
        return response;
      },
      eventSourceInit: {
        ...eventSourceInit,
        fetch: async (eventUrl, init) => {
          let raw: EventSourceResponse;
          try {
            raw = await (configuredEventSourceFetch ?? baseFetch)(eventUrl, init);
          } catch (error) {
            this.eventStreamFailure = error;
            throw error;
          }
          return limitMcpEventSourceResponse(raw, (data) =>
            this.handleAnnouncedEndpoint(data, url),
          );
        },
      },
    });
  }

  override start(): Promise<void> {
    return this.startInOwnerContext
      ? runInDetachedGuardedFetchContext(() => super.start())
      : super.start();
  }

  private handleAnnouncedEndpoint(data: string, url: URL): void {
    let endpoint: string;
    try {
      endpoint = new URL(data, url).href;
    } catch {
      return;
    }
    if (this.announcedEndpoint === undefined) {
      this.announcedEndpoint = endpoint;
      return;
    }
    if (endpoint === this.announcedEndpoint || this.sessionReplacedError) {
      return;
    }
    this.sessionReplacedError = new McpSseSessionExpiredError(
      `MCP SSE server reconnected onto a replacement session endpoint: ${endpoint}`,
    );
    materializeErrorStack(this.sessionReplacedError);
    this.emitError(this.sessionReplacedError);
    void this.close();
    setTimeout(() => void this.transport.close(), 0).unref();
  }

  protected onTransportError(error: Error): void {
    if (error instanceof SseError && error.code === undefined) {
      if (isMcpServiceAvailabilityError(this.eventStreamFailure, "sse")) {
        error.cause = this.eventStreamFailure;
      }
      this.eventStreamFailure = undefined;
    }
    this.emitError(error);
    if (
      isMcpSseEventTooLargeError(error) ||
      (error instanceof SseError && error.code !== undefined)
    ) {
      void this.close();
      setTimeout(() => void this.transport.close(), 0).unref();
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.sessionReplacedError) {
      throw this.sessionReplacedError;
    }
    if (this.closed) {
      throw new Error("MCP SSE transport is closed");
    }
    this.trackRequest(message);
    await this.transport.send(message);
  }
}

export class OpenClawStreamableHTTPClientTransport extends OpenClawMcpHttpTransport {
  protected readonly transport: StreamableHTTPClientTransport;
  readonly hasPerRequestStream = true;
  postRefused?: boolean;
  private readonly url: URL;
  private readonly cleanupFetch: FetchLike;
  private readonly requestInit?: RequestInit;
  private failedStartupSessionId?: string;
  private pendingExpiredNotificationGet = false;
  private terminatedSessionId?: string;

  constructor(
    url: URL,
    options: StreamableHTTPClientTransportOptions = {},
    private readonly modernClientCapabilities?: ClientCapabilities,
    redactErrorMessage = createMcpHttpErrorRedactor(url, options.requestInit?.headers).redact,
  ) {
    super(redactErrorMessage);
    this.url = url;
    this.cleanupFetch = options.fetch ?? fetch;
    this.requestInit = options.requestInit;
    const runtimeFetch: FetchLike = async (input, init) => {
      if (this.closed) {
        throw new Error("MCP Streamable HTTP transport is closed");
      }
      const post = init?.method === "POST";
      if (post) {
        this.postRefused = false;
      }
      const fetchResponse = async () =>
        limitMcpHttpResponse(
          await this.cleanupFetch(input, init).catch((error: unknown) => {
            if (post && !init.signal?.aborted) {
              this.postRefused = true;
            }
            throw error;
          }),
        );
      let response = await fetchResponse();
      if (
        response.status === 429 &&
        init?.method === "POST" &&
        typeof init.body === "string" &&
        isInitializeRequest(JSON.parse(init.body))
      ) {
        for (let retry = 0; retry < 2 && response.status === 429; retry += 1) {
          if (response.headers.has("mcp-session-id")) {
            break;
          }
          const retryAfterSeconds = parseRetryAfterHeaderSeconds(
            response.headers.get("retry-after"),
          );
          if (retryAfterSeconds !== undefined) {
            // A connection timeout can interrupt the wait before another response arrives.
            recordMcpInitializeRetryDeadline(monotonicDeadlineAfter(retryAfterSeconds * 1_000));
          }
          let remainingMs = Math.ceil((retryAfterSeconds ?? 2 ** retry) * 1_000);
          void response.body?.cancel().catch(() => undefined);
          while (remainingMs > 0) {
            const delayMs = Math.min(remainingMs, MAX_TIMER_TIMEOUT_MS);
            await sleepWithAbort(delayMs, init.signal ?? undefined);
            remainingMs -= delayMs;
          }
          init.signal?.throwIfAborted();
          if (this.closed) {
            throw new Error("MCP Streamable HTTP transport is closed");
          }
          response = await fetchResponse();
        }
      }
      if (post && (response.status === 401 || response.status === 403)) {
        this.postRefused = true;
      }
      if (init?.method === "POST" && !response.ok && this.transport.sessionId === undefined) {
        this.failedStartupSessionId =
          response.headers.get("mcp-session-id") || this.failedStartupSessionId;
      }
      throwMcpDiscoveryRateLimit(response, init);
      if (init?.method === "GET" && !response.ok) {
        void response.body?.cancel().catch(() => undefined);
      }
      if (init?.method === "GET" && response.status === 404 && this.sessionId !== undefined) {
        this.pendingExpiredNotificationGet = true;
      }
      return response;
    };
    this.transport = new StreamableHTTPClientTransport(url, {
      ...options,
      fetch: runtimeFetch,
    });
  }

  get sessionId(): string | undefined {
    return this.transport.sessionId ?? this.failedStartupSessionId;
  }

  get protocolVersion(): string | undefined {
    return this.transport.protocolVersion;
  }

  protected onTransportError(error: Error): void {
    if (this.closed) {
      setTimeout(() => void this.transport.close(), 0).unref();
      return;
    }
    this.emitError(error);
    const sessionExpired =
      this.pendingExpiredNotificationGet && error instanceof SdkHttpError && error.status === 404;
    if (sessionExpired) {
      this.pendingExpiredNotificationGet = false;
    }
    if (
      isMcpSseEventTooLargeError(error) ||
      sessionExpired ||
      STREAM_RETRY_EXHAUSTED_RE.test(error.message)
    ) {
      void this.close();
    }
  }

  async send(message: JSONRPCMessage, options?: Parameters<Transport["send"]>[1]): Promise<void> {
    this.trackRequest(message);
    if (
      this.modernClientCapabilities &&
      "method" in message &&
      (message.method === "server/discover" || (this.protocolVersion ?? "") >= "2026-07-28")
    ) {
      return this.transport.send(
        {
          ...message,
          params: {
            ...message.params,
            _meta: {
              ...message.params?._meta,
              [CLIENT_CAPABILITIES_META_KEY]: this.modernClientCapabilities,
            },
          },
        },
        options,
      );
    }
    return this.transport.send(message, options);
  }

  async terminateSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || sessionId === this.terminatedSessionId) {
      return;
    }
    const headers = new Headers(this.requestInit?.headers);
    headers.set("mcp-session-id", sessionId);
    if (this.protocolVersion) {
      headers.set("mcp-protocol-version", this.protocolVersion);
    }
    const response = await this.cleanupFetch(this.url, {
      ...this.requestInit,
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(SESSION_TERMINATION_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok && response.status !== 404 && response.status !== 405) {
      throw new SdkHttpError(
        SdkErrorCode.ClientHttpFailedToTerminateSession,
        `Failed to terminate session: ${response.statusText}`,
        { status: response.status, statusText: response.statusText },
      );
    }
    this.terminatedSessionId = sessionId;
  }
}
