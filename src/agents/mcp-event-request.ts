import { randomUUID } from "node:crypto";
import type { Transport, JSONRPCMessage } from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logWarn } from "../logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { VERSION } from "../version.js";
import type { SessionMcpRequesterScope } from "./agent-bundle-mcp-types.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

export const MCP_EVENTS_PROTOCOL_VERSION = "2026-07-28";
export type McpEventRequestMethod =
  | "server/discover"
  | "events/list"
  | "events/subscribe"
  | "events/unsubscribe";

/** SEP-2243 field value: plain when header-safe ASCII, otherwise the Base64 sentinel form. */
function encodeMcpHeaderValue(value: string): string {
  const plain =
    value.length > 0 &&
    value === value.trim() &&
    !(value.startsWith("=?base64?") && value.endsWith("?=")) &&
    /^[\t\x20-\x7e]*$/u.test(value);
  return plain ? value : "=?base64?" + Buffer.from(value, "utf8").toString("base64") + "?=";
}

type McpParamType = "string" | "integer" | "boolean";
type McpParamDeclaration = { path: string[]; headerName: string; type: McpParamType };

function isMcpParamType(value: unknown): value is McpParamType {
  return value === "string" || value === "integer" || value === "boolean";
}
const MCP_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Keywords whose value is one subschema, or an array of subschemas (JSON Schema 2020-12 and
// draft-07). Only these and the map keywords below are schema positions; every other keyword
// value (const, enum, default, examples, required, dependentRequired, unknown or vendor
// keywords) is data, and an `x-mcp-header` key inside it is not an annotation.
const MCP_SUBSCHEMA_KEYWORDS = [
  "items",
  "prefixItems",
  "additionalItems",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contains",
  "propertyNames",
  "contentSchema",
  "not",
  "if",
  "then",
  "else",
  "allOf",
  "anyOf",
  "oneOf",
];
// Keywords whose value maps names or patterns to subschemas. The map's own keys are names,
// never keywords. `dependencies` also allows an array of property names, which is data.
const MCP_SUBSCHEMA_MAP_KEYWORDS = [
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
];

type McpRoutingFault = { reason: string; path: string[]; header?: string };

/** What a caller across the plugin boundary can test structurally: `kind`, never the argument value. */
class McpEventRoutingError extends Error {
  constructor(
    readonly kind: "invalid_routing_argument" | "invalid_routing_schema",
    message: string,
    readonly argument: string | undefined,
    readonly header: string | undefined,
  ) {
    super(message);
    this.name = "McpEventRoutingError";
  }
}

function describeMcpPath(path: string[]): string {
  return (path.length === 0 ? "(root)" : path.join(".")).slice(0, 128);
}

/**
 * Collect the `x-mcp-header` annotations of an event type's `inputSchema` using the
 * Streamable HTTP transport's constraints for tool parameters: the annotation sits on a
 * string, integer or boolean property reachable through `properties` only, carries an
 * RFC 9110 token, and is unique ignoring case. An annotation that breaks a constraint is
 * reported in `faults` and left out of `declarations`. Only schema positions are walked, so
 * an `x-mcp-header` key inside keyword data is ignored, while one on a node in any other
 * subschema position is a fault.
 */
function readMcpParamDeclarations(inputSchema: unknown): {
  declarations: McpParamDeclaration[];
  faults: McpRoutingFault[];
} {
  const declarations: McpParamDeclaration[] = [];
  const faults: McpRoutingFault[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, path: string[], reachable: boolean): void => {
    if (!isRecord(node)) {
      return;
    }
    if (Object.hasOwn(node, "x-mcp-header")) {
      const name = node["x-mcp-header"];
      // The header name is reported only when it is a token, so a fault never echoes arbitrary server text.
      const header =
        typeof name === "string" && MCP_HEADER_TOKEN.test(name) ? name.slice(0, 64) : undefined;
      if (!reachable || path.length === 0) {
        faults.push({
          reason: "x-mcp-header is only allowed on properties reached through properties",
          path,
          header,
        });
      } else if (typeof name !== "string" || !MCP_HEADER_TOKEN.test(name)) {
        faults.push({ reason: "x-mcp-header must be an RFC 9110 token", path, header });
      } else if (!isMcpParamType(node.type)) {
        faults.push({
          reason: "x-mcp-header is only allowed on string, integer or boolean properties",
          path,
          header,
        });
      } else if (seen.has(name.toLowerCase())) {
        faults.push({ reason: "x-mcp-header names must be unique ignoring case", path, header });
      } else {
        seen.add(name.toLowerCase());
        declarations.push({ path, headerName: name, type: node.type });
      }
    }
    if (isRecord(node.properties)) {
      for (const [property, child] of Object.entries(node.properties)) {
        visit(child, [...path, property], reachable);
      }
    }
    for (const keyword of MCP_SUBSCHEMA_KEYWORDS) {
      const value = node[keyword];
      for (const child of Array.isArray(value) ? value : [value]) {
        visit(child, path, false);
      }
    }
    for (const keyword of MCP_SUBSCHEMA_MAP_KEYWORDS) {
      const value = node[keyword];
      if (isRecord(value)) {
        for (const child of Object.values(value)) {
          visit(child, path, false);
        }
      }
    }
  };
  visit(inputSchema, [], true);
  return { declarations, faults };
}

/**
 * An event type left out of an `events/list` result, with the property path and header name of
 * its first invalid annotation. It lets the caller that holds a binding for that type say which
 * server-side annotation to correct, as the type is no longer in `events`.
 */
type McpExcludedEventType = { name: string; argument: string; header?: string };

/**
 * SEP-3415: a client MUST exclude an event type whose `x-mcp-header` annotations break the
 * transport's constraints from the `events/list` result, and SHOULD log a warning. This applies
 * the same scan that governs the request headers, so the catalog never offers an event type that
 * subscribe would refuse. A result of an unexpected shape passes through for the caller to reject.
 */
function omitMcpEventTypesWithInvalidHeaders(list: unknown): unknown {
  if (!isRecord(list) || !Array.isArray(list.events)) {
    return list;
  }
  const excluded: McpExcludedEventType[] = [];
  const events = list.events.filter((event: unknown) => {
    if (!isRecord(event)) {
      return true;
    }
    const { faults } = readMcpParamDeclarations(event.inputSchema);
    const fault = faults[0];
    if (!fault) {
      return true;
    }
    const name = typeof event.name === "string" ? event.name.slice(0, 64) : "(unnamed)";
    logWarn(
      "Ignoring MCP event type " +
        JSON.stringify(name) +
        ": inputSchema is invalid: " +
        fault.reason,
    );
    if (typeof event.name === "string" && event.name.length <= 256 && excluded.length < 100) {
      excluded.push({
        name: event.name,
        argument: describeMcpPath(fault.path),
        ...(fault.header ? { header: fault.header } : {}),
      });
    }
    return false;
  });
  return events.length === list.events.length
    ? list
    : { ...list, events, excludedEventTypes: excluded };
}

/** Streamable HTTP value conversion: a string as is, an integer in the JS safe range as decimal, a boolean as true or false. */
function formatMcpParamValue(value: unknown, type: McpParamType): string | undefined {
  if (type === "string") {
    return typeof value === "string" ? value : undefined;
  }
  if (type === "integer") {
    return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;
  }
  return typeof value === "boolean" ? String(value) : undefined;
}

/**
 * Mcp-Name and Mcp-Param-* headers SEP-3415 requires on the requests that carry an event name.
 * A schema with a forbidden annotation fails subscribe and refresh, because the event type must
 * not be offered, and so does an argument value that does not match its declared type. Unsubscribe
 * still goes out with the valid headers so cleanup is not stranded.
 */
function buildMcpEventRoutingHeaders(
  method: McpEventRequestMethod,
  requestParams: Record<string, unknown> | undefined,
  inputSchema?: unknown,
): Record<string, string> {
  const name = requestParams?.name;
  if (typeof name !== "string") {
    return {};
  }
  const headers: Record<string, string> = { "Mcp-Name": encodeMcpHeaderValue(name) };
  if (inputSchema === undefined) {
    return headers;
  }
  const { declarations, faults } = readMcpParamDeclarations(inputSchema);
  if (faults.length > 0) {
    const reason = "MCP event inputSchema is invalid: " + faults[0]?.reason + ".";
    if (method !== "events/unsubscribe") {
      throw new McpEventRoutingError(
        "invalid_routing_schema",
        reason,
        describeMcpPath(faults[0]?.path ?? []),
        undefined,
      );
    }
    logWarn(reason + " Unsubscribing without the invalid headers.");
  }
  for (const { path, headerName, type } of declarations) {
    let value: unknown = requestParams?.arguments;
    for (const key of path) {
      // Only properties the JSON body carries count, never ones inherited from Object.prototype.
      value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    }
    if (value === undefined || value === null) {
      continue;
    }
    const text = formatMcpParamValue(value, type);
    if (text === undefined) {
      const reason =
        "MCP event argument " +
        JSON.stringify(path.join(".")) +
        " must be " +
        (type === "integer" ? "an integer within the safe range" : "a " + type) +
        " to send as Mcp-Param-" +
        headerName +
        ".";
      if (method !== "events/unsubscribe") {
        throw new McpEventRoutingError(
          "invalid_routing_argument",
          reason,
          describeMcpPath(path),
          headerName.slice(0, 64),
        );
      }
      logWarn(reason + " Unsubscribing without that header.");
      continue;
    }
    headers["Mcp-Param-" + headerName] = encodeMcpHeaderValue(text);
  }
  return headers;
}

/** Carries the JSON-RPC `code` so a caller across the plugin boundary can test it structurally. */
class McpEventRequestError extends Error {
  constructor(
    readonly code: number,
    reason?: string,
  ) {
    super("MCP Events request failed (code " + code + (reason ? ", reason " + reason : "") + ")");
    this.name = "McpEventRequestError";
  }
}

class McpEventTransportError extends Error {
  constructor(diagnostic: string) {
    super(diagnostic, { cause: diagnostic });
  }
}

export async function requestMcpEvent(params: {
  serverName: string;
  server: unknown;
  method: McpEventRequestMethod;
  params?: Record<string, unknown>;
  /** The event type's `inputSchema` from `events/list`, which names the `x-mcp-header` arguments. */
  inputSchema?: unknown;
  cfg?: OpenClawConfig;
  agentDir?: string;
  requesterScope?: SessionMcpRequesterScope;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<unknown> {
  params.assertCurrent();
  const config = resolveMcpTransportConfig(params.serverName, params.server);
  if (config?.kind !== "http" || config.transportType !== "streamable-http") {
    throw new Error("MCP Events requires a configured Streamable HTTP server.");
  }
  const deadline = AbortSignal.timeout(config.requestTimeoutMs);
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertCurrent();
  };
  const [{ resolveMcpTransport }, { redactMcpDiagnosticError }] = await Promise.all([
    import("./mcp-transport.js"),
    import("./mcp-error.js"),
  ]);
  assertCurrent();
  const resolved = resolveMcpTransport(params.serverName, params.server, {
    cfg: params.cfg,
    agentDir: params.agentDir,
    requesterScope: params.requesterScope,
    // SEP-3415: events/subscribe and events/unsubscribe carry the event name and any annotated arguments.
    requestHeaders: {
      "Mcp-Method": params.method,
      ...buildMcpEventRoutingHeaders(params.method, params.params, params.inputSchema),
    },
    beforeRequest: assertCurrent,
  });
  if (!resolved || resolved.transportType !== "streamable-http") {
    throw new Error("MCP Events connection is unavailable for this subscription owner.");
  }
  const transport = resolved.transport;
  transport.setProtocolVersion(MCP_EVENTS_PROTOCOL_VERSION);
  const id = randomUUID();
  const response = createDeferredCore<unknown>();
  void response.promise.catch(() => undefined);
  const callbacks = {
    onmessage: (message: JSONRPCMessage) => {
      if (!("id" in message) || message.id !== id) {
        return;
      }
      if ("error" in message) {
        const reason = isRecord(message.error.data) ? message.error.data.reason : undefined;
        response.reject(
          new McpEventRequestError(
            message.error.code,
            typeof reason === "string" && /^[a-z_]{1,64}$/.test(reason) ? reason : undefined,
          ),
        );
      } else if ("result" in message) {
        response.resolve(message.result);
      } else {
        response.reject(new Error("MCP Events received an invalid response."));
      }
    },
    onerror: (error: Error) => response.reject(error),
    onclose: () => response.reject(new Error("MCP Events connection closed.")),
  } satisfies Pick<Transport, "onmessage" | "onerror" | "onclose">;
  Object.assign(transport, callbacks);
  const onAbort = () => response.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  let sending: Promise<void> | undefined;
  try {
    assertCurrent();
    await transport.start();
    assertCurrent();
    sending = transport.send({
      jsonrpc: "2.0",
      id,
      method: params.method,
      params: {
        ...params.params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "openclaw", version: VERSION },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    void sending.catch(response.reject);
    const result = await response.promise;
    assertCurrent();
    return params.method === "events/list" ? omitMcpEventTypesWithInvalidHeaders(result) : result;
  } catch (error) {
    if (error instanceof McpEventRequestError) {
      throw error;
    }
    throw new McpEventTransportError(redactMcpDiagnosticError(error));
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      await transport.close();
      await sending?.catch(() => undefined);
    } finally {
      Object.assign(transport, { onmessage: undefined, onerror: undefined, onclose: undefined });
    }
  }
}
