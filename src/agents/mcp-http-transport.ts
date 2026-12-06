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
} from "@modelcontextprotocol/client";
import { isSensitiveUrlQueryParamName } from "@openclaw/net-policy/redact-sensitive-url";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import {
  collectRequestHeaderSecretValues,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import {
  isSecretValueRegisteredForRedaction,
  MIN_SECRET_VALUE_LENGTH,
} from "../logging/secret-redaction-registry.js";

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
  // Match the SDK stdio cap per MCP message. Resetting at each SSE event keeps
  // long-lived streams healthy without allowing one event to grow unbounded.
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
        // Keep both delimiter positions so many short lines cannot repeatedly
        // scan the rest of the chunk for an absent delimiter.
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
  // EventSource needs redirect and auth response metadata. Replace only the
  // body so the size boundary does not change its connection behavior.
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

// Reuse the size limiter's linear CR/LF scanner, including split CRLF handling.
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

// An unlabeled route or field has no secret metadata. Look for opaque token material,
// not ordinary words, versions, or counters that could also appear in an error.
function isMcpCredentialValue(value: string): boolean {
  if (isSecretValueRegisteredForRedaction(value)) {
    return true;
  }
  if (value.length < 16 || /\s/u.test(value) || /^\d+$/u.test(value)) {
    return false;
  }
  return (
    /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{24}/iu.test(value) ||
    (value.match(/[A-Za-z0-9_+/=-]{16,}/gu) ?? []).some(
      (run) =>
        /[a-z]/iu.test(run) &&
        (/[a-z]\d+[a-z]|\d[a-z]+\d/iu.test(run) ||
          (/[A-Z]{2}/u.test(run) && (run.match(/[a-z][A-Z]/gu)?.length ?? 0) >= 3)),
    )
  );
}

function decodeMcpPath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A remote error can quote its own endpoint or credentials outside a recognizable header. */
export function createMcpHttpErrorRedactor(url: URL, headers?: HeadersInit) {
  const pathAndQuery = new Set<string>();
  for (const part of url.pathname.split("/")) {
    const decoded = decodeMcpPath(part);
    if (isMcpCredentialValue(decoded)) {
      pathAndQuery.add(decoded);
      pathAndQuery.add(part);
    }
  }
  if (pathAndQuery.size) {
    pathAndQuery.add(url.pathname);
    pathAndQuery.add(decodeMcpPath(url.pathname));
  }
  for (const field of url.search.slice(1).split("&")) {
    const equals = field.indexOf("=");
    const entry = new URLSearchParams(field).entries().next().value;
    if (
      equals >= 0 &&
      entry &&
      (isSensitiveUrlQueryParamName(entry[0]) || isMcpCredentialValue(entry[1]))
    ) {
      pathAndQuery.add(entry[1]);
      pathAndQuery.add(field.slice(equals + 1));
    }
  }
  const sentAuthorizations = new Set<string>();
  let mask: ReturnType<typeof createExactSecretValueRedactor> | undefined;
  return {
    observeAuthorization: (value: string) => {
      if (!sentAuthorizations.has(value)) {
        sentAuthorizations.add(value);
        mask = undefined;
      }
    },
    redact: (message: string) => {
      if (!mask) {
        const values = [
          ...pathAndQuery,
          ...collectRequestHeaderSecretValues(
            [...new Headers(headers)].filter(
              ([name, value]) =>
                isSensitiveUrlQueryParamName(name) ||
                /(?:^|-)(?:api-?key|password|credential|secret|authorization|cookie)$/u.test(
                  name,
                ) ||
                isMcpCredentialValue(value),
            ),
          ),
          ...[...sentAuthorizations].flatMap((authorization) =>
            collectRequestHeaderSecretValues({ authorization }),
          ),
        ];
        mask = createExactSecretValueRedactor(
          values.flatMap((value) => {
            const bytes = Buffer.from(value);
            return [value, bytes.toString("base64"), bytes.toString("base64url")];
          }),
          { doublePercentEncoded: true, minSubstringLength: MIN_SECRET_VALUE_LENGTH },
        );
      }
      return mask(message, false);
    },
  };
}

abstract class OpenClawMcpHttpTransport implements Transport {
  constructor(private readonly redactErrorMessage: (message: string) => string) {}

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  protected closed = false;
  private closeEmitted = false;

  protected emitClose(): void {
    if (this.closeEmitted) {
      return;
    }
    this.closeEmitted = true;
    this.onclose?.();
  }

  protected emitError(error: Error): void {
    if (!this.closed) {
      this.onerror?.(error);
    }
  }

  protected abstract readonly transport: Transport & { setProtocolVersion(version: string): void };
  protected abstract onTransportError(error: Error): void;

  async start(): Promise<void> {
    // The SDK transport exposes callback properties rather than EventTarget listeners.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onmessage = (message) =>
      this.onmessage?.(
        "error" in message
          ? {
              ...message,
              error: { ...message.error, message: this.redactErrorMessage(message.error.message) },
            }
          : message,
      );
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onclose = () => this.emitClose();
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    this.transport.onerror = (error) => this.onTransportError(error);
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

/** Converts legacy SSE terminal HTTP failures into the lifecycle close the SDK omits. */
export class OpenClawSSEClientTransport extends OpenClawMcpHttpTransport {
  protected readonly transport: SSEClientTransport;
  private announcedEndpoint?: string;
  private sessionReplacedError?: McpSseSessionExpiredError;

  constructor(
    url: URL,
    options?: SSEClientTransportOptions,
    redactErrorMessage = createMcpHttpErrorRedactor(url, options?.requestInit?.headers).redact,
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
        // The SDK discards POST status codes. Preserve session expiration for
        // the runtime owner without closing before the failed request settles.
        if (init?.method === "POST" && response.status === 404) {
          const text = await response.text().catch(() => null);
          throw new McpSseSessionExpiredError(`Error POSTing to endpoint (HTTP 404): ${text}`);
        }
        return response;
      },
      eventSourceInit: {
        ...eventSourceInit,
        fetch: async (eventUrl, init) => {
          const raw = configuredEventSourceFetch
            ? await configuredEventSourceFetch(eventUrl, init)
            : await baseFetch(eventUrl, init);
          return limitMcpEventSourceResponse(raw, (data) =>
            this.handleAnnouncedEndpoint(data, url),
          );
        },
      },
    });
  }

  // The SDK changes its POST endpoint on reconnect without reinitializing it.
  // Retire a replacement session before a tool call can reach that endpoint.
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
    // EventSource can arm its reconnect timer after this callback returns.
    // Close again on the next turn so that new timer cannot survive.
    setTimeout(() => void this.transport.close(), 0).unref();
  }

  protected onTransportError(error: Error): void {
    this.emitError(error);
    if (
      isMcpSseEventTooLargeError(error) ||
      (error instanceof SseError && error.code !== undefined)
    ) {
      void this.close();
      // EventSource schedules reconnect after its error callback returns.
      // Close again on the next turn so that new timer cannot survive.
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
    await this.transport.send(message);
  }
}

/** Owns Streamable HTTP notification recovery and stateful cleanup. */
export class OpenClawStreamableHTTPClientTransport extends OpenClawMcpHttpTransport {
  protected readonly transport: StreamableHTTPClientTransport;
  /** Protocol 2026-07-28 cancels a request by closing its own response stream. */
  readonly hasPerRequestStream = true;
  /** Whether the last POST was refused: it could not be sent, or sign-in was rejected. */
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
      const response = limitMcpHttpResponse(
        await this.cleanupFetch(input, init).catch((error: unknown) => {
          // Giving up on a silent server aborts its request; that is not a refusal.
          if (post && !init.signal?.aborted) {
            this.postRefused = true;
          }
          throw error;
        }),
      );
      if (post && (response.status === 401 || response.status === 403)) {
        this.postRefused = true;
      }
      if (init?.method === "GET" && !response.ok) {
        // Notification GETs have no error-body contract. Do not let a body that stays open block recovery.
        void response.body?.cancel().catch(() => undefined);
      }
      if (init?.method === "POST" && !response.ok && this.transport.sessionId === undefined) {
        // V2 only records successful handshakes. A failed startup can still allocate a session.
        this.failedStartupSessionId =
          response.headers.get("mcp-session-id") || this.failedStartupSessionId;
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
      // SDK reconnect callbacks can finish after close() cleared their old timer.
      // Defer a second close so any timer armed later in that callback is cancelled.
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
    // The SDK shares capabilities between eras. Use the actual transport version when
    // projecting the modern envelope, including the probe before negotiation completes.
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

  /** Uses a fresh request signal because failed initialization makes the SDK's signal unusable. */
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
    // A terminated session is no longer addressable; MCP servers report 404
    // for that id, which is already the desired outcome of cleanup.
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
