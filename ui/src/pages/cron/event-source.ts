import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import {
  isJsonSchemaValueValid,
  type JsonSchemaValue,
} from "@openclaw/normalization-core/json-schema";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import type { CronFieldErrors, CronFormState } from "../../lib/cron/types.ts";
import { formatUiError } from "../../lib/format-error.ts";

const catalogRecoveryMessages = new Set([
  "Enable the MCP Events plugin to browse event sources.",
  "MCP event catalog unavailable. Check the server's Events support, your account connection, and current access.",
]);

export type McpEventDefinition = {
  name: string;
  description?: string;
  delivery?: string[];
  inputSchema: JsonSchemaValue;
  payloadSchema: JsonSchemaValue;
};
export type McpEventSubscription = {
  jobId: string;
  sourceIdentity: string;
  serverName: string;
  name: string;
  status: string;
  truncated: boolean;
  lastError?: string;
  /** Why the Gateway refused to build the request headers. Names a property and header, never a value. */
  lastErrorDetail?: {
    reason: string;
    argument?: string;
    header?: string;
  };
  nextAttemptAt?: number;
};

/** The explanation and corrective action for a refused routing argument or annotation, if the detail has a known reason. */
export function describeRoutingFailure(
  detail: McpEventSubscription["lastErrorDetail"],
): { message: string; action: string; header?: string } | undefined {
  if (
    detail?.reason !== "invalid_routing_argument" &&
    detail?.reason !== "invalid_routing_schema"
  ) {
    return undefined;
  }
  const argument = detail.argument ?? "";
  return detail.reason === "invalid_routing_argument"
    ? {
        message: t("cron.events.routingArgumentRefused", { argument }),
        action: t("cron.events.routingArgumentAction"),
        header: detail.header,
      }
    : {
        message: t("cron.events.routingSchemaRefused", { argument }),
        action: t("cron.events.routingSchemaAction"),
        header: detail.header,
      };
}
export type CronEventSourceView = {
  available: boolean;
  servers: string[] | null;
  serversError: string | null;
  loading: boolean;
  error: { message: string; detail?: string } | null;
  events: McpEventDefinition[];
  subscriptions: McpEventSubscription[];
  statusError: string | null;
  onRefresh: () => void;
};

type Scope = {
  client: GatewayBrowserClient;
  agentId: string;
  serverName: string;
  jobId?: string;
  sourceIdentity?: string;
  isCurrent: () => boolean;
};

export function createCronEventSource(notify: () => void) {
  const state: Pick<
    CronEventSourceView,
    "loading" | "error" | "events" | "subscriptions" | "statusError"
  > = {
    loading: false,
    error: null,
    events: [],
    subscriptions: [],
    statusError: null,
  };
  let generation = 0;
  function reset() {
    generation += 1;
    state.loading = false;
    state.error = null;
    state.events = [];
    state.subscriptions = [];
    state.statusError = null;
  }
  async function load(scope: Scope) {
    const request = ++generation;
    const current = () => generation === request && scope.isCurrent();
    state.loading = true;
    state.error = null;
    state.statusError = null;
    notify();
    const catalog = async () => {
      if (!scope.serverName) {
        return;
      }
      let cursor: string | undefined;
      const seen = new Set<string>();
      const events: McpEventDefinition[] = [];
      do {
        const result = await scope.client.request<{
          serverName: string;
          events: McpEventDefinition[];
          nextCursor?: string;
        }>("mcp.events.list", {
          agentId: scope.agentId,
          serverName: scope.serverName,
          ...(cursor ? { cursor } : {}),
        });
        if (!current()) {
          return;
        }
        if (result.serverName !== scope.serverName) {
          throw new Error(t("cron.events.catalogMismatch"));
        }
        if (seen.size >= 100 || events.length + result.events.length > 10_000) {
          throw new Error(t("cron.events.catalogLimit"));
        }
        events.push(...result.events);
        cursor = result.nextCursor;
        if (cursor && seen.has(cursor)) {
          throw new Error(t("cron.events.catalogCursor"));
        }
        if (cursor) {
          seen.add(cursor);
        }
      } while (cursor);
      state.events = events;
    };
    const loadCatalog = async () => {
      try {
        await catalog();
      } catch (error) {
        if (current()) {
          state.events = [];
          const message = formatUiError(error);
          if (error instanceof GatewayProtocolRequestError && error.gatewayCode === "UNAVAILABLE") {
            state.error = {
              message: t("cron.events.catalogUnavailable"),
              detail: catalogRecoveryMessages.has(message) ? message : undefined,
            };
          } else {
            state.error = message ? { message } : null;
          }
        }
      }
    };
    const diagnostics = async () => {
      if (!scope.jobId) {
        return;
      }
      try {
        const result = await scope.client.request<{ subscriptions: McpEventSubscription[] }>(
          "mcp-events.status",
          {},
        );
        if (current()) {
          state.subscriptions = result.subscriptions.filter(
            (entry) => entry.jobId === scope.jobId && entry.sourceIdentity === scope.sourceIdentity,
          );
        }
      } catch (error) {
        if (current()) {
          state.subscriptions = [];
          state.statusError = formatUiError(error);
        }
      }
    };
    try {
      await Promise.all([loadCatalog(), diagnostics()]);
    } finally {
      if (current()) {
        state.loading = false;
        notify();
      }
    }
  }
  return Object.assign(state, { reset, load });
}

export function resolveCronEventPatch(
  current: CronFormState,
  patch: Partial<CronFormState>,
): Partial<CronFormState> {
  if (patch.eventServer !== undefined && patch.eventServer !== current.eventServer) {
    return { ...patch, eventName: "", eventArguments: "{}" };
  }
  if (patch.eventName !== undefined && patch.eventName !== current.eventName) {
    return { ...patch, eventArguments: "{}" };
  }
  return patch;
}

export function validateCronEventSelection(
  form: CronFormState,
  view: Pick<CronEventSourceView, "available" | "loading" | "events" | "error">,
): CronFieldErrors {
  if (form.scheduleKind !== "event" || form.eventSource !== "mcp-events") {
    return {};
  }
  if (!view.available) {
    return { eventName: "cron.events.unavailable" };
  }
  const definition = view.events.find((event) => event.name === form.eventName);
  if (view.loading && !definition) {
    return { eventName: "cron.events.loading" };
  }
  if (view.error) {
    return { eventName: "cron.events.discoveryFailed" };
  }
  if (!definition) {
    return { eventName: "cron.events.eventNameRequired" };
  }
  try {
    if (!isJsonSchemaValueValid(definition.inputSchema, JSON.parse(form.eventArguments))) {
      return { eventArguments: "cron.events.eventArgumentsSchema" };
    }
  } catch {
    return { eventArguments: "cron.events.eventArgumentsInvalid" };
  }
  return {};
}
