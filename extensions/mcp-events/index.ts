import {
  definePluginEntry,
  type OpenClawPluginServiceContextV2,
} from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord as record } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveMcpEventSourceOptions, resolveMcpEventsConfig } from "./src/config.js";
import { createCallbackHandler } from "./src/http.js";
import { CALLBACK_PREFIX, MCP_EVENTS_PROFILE } from "./src/protocol.js";
import { McpEventsService } from "./src/service.js";
import type { EventCron } from "./src/types.js";

const McpEventsParameters = {
  type: "object",
  properties: {
    serverName: { type: "string", minLength: 1, maxLength: 256 },
    cursor: { type: "string", minLength: 1, maxLength: 16384 },
  },
  required: ["serverName"],
  additionalProperties: false,
};

function currentCron(context: OpenClawPluginServiceContextV2): EventCron {
  const cron = context.getCron?.();
  if (!cron?.readEventSources || !cron.runEvent) {
    throw new Error("MCP Events requires Gateway event-driven automation admission");
  }
  return { readEventSources: cron.readEventSources, runEvent: cron.runEvent };
}

export function getMcpEventsDiagnostics(service: McpEventsService) {
  return [
    ...[...service.bindings.values()].map(({ facts, live }) => ({
      bindingId: facts.bindingId,
      jobId: facts.jobId,
      sourceIdentity: facts.sourceIdentity,
      serverName: facts.serverName,
      name: facts.definition.name,
      profile: MCP_EVENTS_PROFILE,
      status: !live
        ? "revoked"
        : facts.refreshBefore && facts.refreshBefore <= service.now
          ? "expired"
          : facts.status,
      refreshBefore: facts.refreshBefore,
      replayAvailable: facts.cursor !== null,
      truncated: facts.truncated,
      failures: facts.failures,
      nextAttemptAt: facts.nextAttemptAt,
      cleanupPending: facts.cleanupPending,
      lastError: facts.lastError,
      updatedAt: facts.updatedAt,
    })),
    ...[...service.unavailable.values()].map(({ source, attempts }) => ({
      jobId: source.jobId,
      sourceIdentity: source.sourceIdentity,
      serverName: typeof source.options.server === "string" ? source.options.server : undefined,
      name: typeof source.options.name === "string" ? source.options.name : undefined,
      profile: MCP_EVENTS_PROFILE,
      status: "unavailable",
      lastError: "source_unavailable",
      failures: attempts,
    })),
  ];
}

export default definePluginEntry({
  id: "mcp-events",
  name: "MCP Events",
  description: "Authenticated MCP webhook events for authored automations.",
  configSchema: { parse: resolveMcpEventsConfig },
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => ({
          name: "mcp_events",
          label: "MCP Events",
          description:
            "List events and schedule templates from a configured MCP server by serverName. Pass nextCursor as cursor for another page.",
          parameters: McpEventsParameters,
          execute: async (_id, input) => {
            context.assertInvocationCurrent();
            const params = record(input);
            if (
              !params ||
              typeof params.serverName !== "string" ||
              !params.serverName.trim() ||
              (params.cursor !== undefined && typeof params.cursor !== "string")
            ) {
              throw new Error("Expected a configured serverName and optional cursor");
            }
            const result = await api.runtime.gateway.request("mcp.events.list", {
              agentId: context.agentId,
              serverName: params.serverName,
              ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
            });
            context.assertInvocationCurrent();
            return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
          },
        }),
      },
      {
        names: ["mcp_events"],
        promptGuidance:
          "To set up notifications from an MCP server, call mcp_events first. Use the matching catalog schedule as job.schedule in automations. Fill options.arguments from inputSchema with the required values and requested filters. Ask for missing values. Use an agentTurn payload without a trigger or polling interval. A subscription keeps receiving matching events, including repeats with the same ID.",
      },
    );
    if (api.registrationMode !== "full") {
      return;
    }
    let service: McpEventsService | undefined;
    api.registerHttpRoute({
      path: CALLBACK_PREFIX,
      auth: "plugin",
      match: "prefix",
      handler: createCallbackHandler(() => service),
    });
    api.on("cron_changed", (event) => {
      if (event.action === "finished") {
        service?.requestDrain(event.jobId);
      } else if (
        event.action === "added" ||
        event.action === "updated" ||
        event.action === "removed"
      ) {
        service?.requestReconcile();
      }
    });
    api.on("cron_reconciled", () => {
      service?.requestReconcile();
    });
    api.registerGatewayMethod(
      "mcp-events.status",
      ({ respond }) => {
        respond(true, {
          running: Boolean(service),
          profile: MCP_EVENTS_PROFILE,
          subscriptions: service ? getMcpEventsDiagnostics(service) : [],
        });
      },
      { scope: "operator.admin" },
    );
    api.registerService({
      id: "mcp-events",
      apiVersion: 2,
      reload: { configPrefixes: ["plugins.entries.mcp-events", "mcp"] },
      validateCronEventOptions(options) {
        resolveMcpEventSourceOptions(options);
      },
      async start(context: OpenClawPluginServiceContextV2) {
        const config = resolveMcpEventsConfig(
          context.config.plugins?.entries?.["mcp-events"]?.config,
        );
        if (!context.mcpEvents?.prepareSource) {
          throw new Error(
            "MCP Events requires the Gateway's source authority and scheduler capabilities",
          );
        }
        currentCron(context);
        const active = new McpEventsService({
          runtime: api.runtime,
          config,
          scheduler: context.scheduler,
          prepareSource: context.mcpEvents.prepareSource,
          cron: {
            readEventSources: () => currentCron(context).readEventSources(),
            runEvent: (id, input) => currentCron(context).runEvent(id, input),
          },
          logger: context.logger,
        });
        service = active;
        try {
          await active.start();
        } catch (error) {
          service = undefined;
          await active.stop();
          throw error;
        }
      },
      async stop() {
        const active = service;
        service = undefined;
        await active?.stop();
      },
    });
  },
});
