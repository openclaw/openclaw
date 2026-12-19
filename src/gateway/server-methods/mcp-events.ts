import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { MCP_EVENTS_PROTOCOL_VERSION, requestMcpEvent } from "../../agents/mcp-event-request.js";
import { validateJsonSchemaValue } from "../../plugins/schema-validator.js";
import {
  prepareMcpEventConnection,
  projectMcpEventRequester,
  type McpEventPrincipal,
} from "../../plugins/service-mcp-events.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import { readCronCallerScope } from "./cron-caller-scope.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

function projectCatalog(value: unknown, serverName: string) {
  if (
    !isRecord(value) ||
    !Array.isArray(value.events) ||
    value.events.length > 1000 ||
    Buffer.byteLength(JSON.stringify(value), "utf8") > 1_048_576 ||
    (value.nextCursor !== undefined && !boundedString(value.nextCursor, 16_384))
  ) {
    throw new Error("Invalid MCP Events catalog response.");
  }
  const events = value.events.map((event: unknown) => {
    if (
      !isRecord(event) ||
      !boundedString(event.name, 256) ||
      !isStringArray(event.delivery) ||
      !(isRecord(event.inputSchema) || typeof event.inputSchema === "boolean") ||
      !(isRecord(event.payloadSchema) || typeof event.payloadSchema === "boolean")
    ) {
      throw new Error("Invalid MCP Events catalog definition.");
    }
    return {
      name: event.name,
      ...(typeof event.description === "string"
        ? { description: truncateUtf16Safe(event.description, 4096) }
        : {}),
      delivery: event.delivery,
      inputSchema: event.inputSchema,
      payloadSchema: event.payloadSchema,
      schedule: {
        kind: "event",
        source: "mcp-events",
        options: { server: serverName, name: event.name, arguments: {} },
      },
    };
  });
  return {
    events: events.filter((event) => event.delivery.includes("webhook")),
    ...(value.nextCursor !== undefined ? { nextCursor: value.nextCursor } : {}),
  };
}

export async function readMcpEventCatalog(
  params: Parameters<typeof prepareMcpEventConnection>[0] & {
    signal?: AbortSignal;
    cursor?: string;
    watch?: Readonly<Record<string, unknown>>;
  },
) {
  const { serverName, signal, watch } = params;
  let cursor = params.cursor;
  const connection = await prepareMcpEventConnection(params);
  try {
    const discovered = await requestMcpEvent({
      ...connection,
      serverName,
      method: "server/discover",
      signal,
      assertCurrent: connection.assertCurrent,
    });
    connection.assertCurrent();
    if (
      !isRecord(discovered) ||
      !Array.isArray(discovered.supportedVersions) ||
      !discovered.supportedVersions.includes(MCP_EVENTS_PROTOCOL_VERSION) ||
      !isRecord(discovered.capabilities) ||
      !Object.hasOwn(discovered.capabilities, "events")
    ) {
      throw new Error("This MCP server does not advertise the supported Events protocol.");
    }
    const seen = new Set<string>();
    for (;;) {
      const result = projectCatalog(
        await requestMcpEvent({
          ...connection,
          serverName,
          method: "events/list",
          params: typeof cursor === "string" ? { cursor } : {},
          signal,
          assertCurrent: connection.assertCurrent,
        }),
        serverName,
      );
      connection.assertCurrent();
      if (!watch) {
        return result;
      }
      const selected = result.events.find((entry) => entry.name === watch.name);
      if (selected) {
        if (
          !validateJsonSchemaValue({ schema: selected.inputSchema, value: watch.arguments ?? {} })
            .ok
        ) {
          throw new TypeError("Check the event filters.");
        }
        return result;
      }
      const next = result.nextCursor;
      if (typeof next !== "string" || seen.has(next) || seen.size >= 99) {
        throw new TypeError("The event is unavailable.");
      }
      seen.add(next);
      cursor = next;
    }
  } finally {
    connection.release();
  }
}

export const mcpEventsHandlers: GatewayRequestHandlers = {
  "mcp.events.list": async (options) => {
    const { params, client, context, respond, signal } = options;
    if (
      Object.keys(params).some((key) => !["agentId", "serverName", "cursor"].includes(key)) ||
      !boundedString(params.serverName, 256) ||
      (params.agentId !== undefined && !boundedString(params.agentId, 128)) ||
      (params.cursor !== undefined && !boundedString(params.cursor, 16_384))
    ) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "Expected {agentId?, serverName, cursor?}.",
      );
      return;
    }
    const serverName = params.serverName;
    const cursor = params.cursor;
    const cfg = context.getRuntimeConfig();
    const registry = context.getGatewayMethodRegistry?.();
    if (
      !registry
        ?.descriptors()
        .some((entry) => entry.owner.kind === "plugin" && entry.owner.pluginId === "mcp-events")
    ) {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        "Enable the MCP Events plugin to browse event sources.",
      );
      return;
    }
    const caller = readCronCallerScope(client);
    const resolved = resolveAgentIdOrRespondError({
      cfg,
      respond,
      rawAgentId: params.agentId ?? caller?.agentId,
    });
    if (!resolved) {
      return;
    }
    if (caller && caller.agentId !== resolved.agentId) {
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        "MCP Events catalog is bound to the caller's agent.",
      );
      return;
    }
    const requester = caller?.toolsAllowProvenance?.channelRequester;
    const principal: McpEventPrincipal = {
      agentId: resolved.agentId,
      ...(caller
        ? {
            sessionKey: caller.sessionKey,
            account: {
              id: caller.accountId,
              channel:
                caller.toolsAllowProvenance?.callerOrigin?.kind === "external"
                  ? caller.toolsAllowProvenance.callerOrigin.channel
                  : undefined,
            },
          }
        : {}),
      ...(requester ? { requester: projectMcpEventRequester(requester) } : {}),
    };
    const assertCurrent = () => {
      signal?.throwIfAborted();
      client?.connectionSignal?.throwIfAborted();
      options.sessionMutationCommitGuard?.();
      if (context.getGatewayMethodRegistry?.() !== registry) {
        throw new Error("The MCP Events plugin restarted. Retry the catalog request.");
      }
    };
    try {
      assertCurrent();
      const result = await readMcpEventCatalog({
        cfg,
        principal,
        serverName,
        assertCurrent,
        signal,
        cursor: typeof cursor === "string" ? cursor : undefined,
      });
      respond(true, { serverName, ...result }, undefined);
    } catch {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        "MCP event catalog unavailable. Check the server's Events support, your account connection, and current access.",
      );
    }
  },
};
