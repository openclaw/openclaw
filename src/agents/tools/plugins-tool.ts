import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type } from "typebox";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { captureExecRequestOwners } from "../../infra/exec-request-context.js";
import { boundedJsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-records.js";
import type { PluginRuntimeApplication } from "../../plugins/lifecycle.js";
import {
  loadFreshManagedPluginMetadata,
  type listManagedPlugins,
} from "../../plugins/management-service.js";
import { resolveInstalledClawHubPlugin } from "../../plugins/plugin-install-preflight.js";
import { formatSelectedEntry } from "../../plugins/reload-entry-guidance.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { DelegatedChangeApprovalRequiredError } from "../../system-agent/delegated-change-policy.js";
import { captureAgentPluginRuntimeRefresh } from "../plugin-runtime-refresh.js";
import { stringEnum } from "../schema/typebox.js";
import {
  jsonResult,
  readToolStringParam,
  ToolAuthorizationError,
  ToolInputError,
  type AnyAgentTool,
} from "./common.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";
import type { SessionsYieldCallback } from "./sessions-yield-tool.js";
import { textResult } from "./tool-results.js";

const PLUGINS_TOOL_RESULT_MAX_BYTES = 3_840;

function pluginsToolResult(payload: Record<string, unknown>, refreshUnavailable = false) {
  const details = isRecord(payload.details) ? payload.details : undefined;
  const runtime = isRecord(payload.runtime) ? payload.runtime : details?.runtime;
  const entries = isRecord(runtime) ? runtime.selectedEntries : undefined;
  const entry = isRecord(entries) ? Object.values(entries)[0] : undefined;
  const restartRequired = payload.restartRequired ?? details?.restartRequired;
  const continuation = [
    restartRequired === true
      ? "Restart the Gateway to load changed plugin code; do not repeat the completed mutation."
      : refreshUnavailable
        ? "The backend change was applied. Start a new conversation to load changed tool definitions in this runtime; do not repeat the mutation."
        : undefined,
    typeof entry === "string" ? formatSelectedEntry(truncateUtf16Safe(entry, 160)) : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const response = continuation ? { ...payload, next: continuation } : payload;
  const size = boundedJsonUtf8Bytes(response, PLUGINS_TOOL_RESULT_MAX_BYTES);
  const text = size.complete ? JSON.stringify(response) : undefined;
  if (text !== undefined && Buffer.byteLength(text, "utf8") <= PLUGINS_TOOL_RESULT_MAX_BYTES) {
    return textResult(text, response);
  }
  const persistence = isRecord(details?.persistence) ? details.persistence : undefined;
  const rawWarnings =
    payload.warnings ?? details?.warnings ?? (isRecord(runtime) ? runtime.warnings : undefined);
  const warnings = Array.isArray(rawWarnings)
    ? rawWarnings.filter((warning): warning is string => typeof warning === "string")
    : [];
  const compactRuntime = (value: unknown) => {
    if (!isRecord(value) || typeof value.generation !== "number") {
      return undefined;
    }
    const phase = value.phase;
    return {
      generation: value.generation,
      committed: typeof value.committed === "boolean" ? value.committed : payload.ok !== false,
      phase:
        phase === "prepare" || phase === "drain" || phase === "activate" || phase === "dispose"
          ? phase
          : undefined,
    };
  };
  return jsonResult({
    ok: payload.ok !== false,
    restartRequired: typeof restartRequired === "boolean" ? restartRequired : undefined,
    warnings: warnings.length
      ? warnings.slice(0, 2).map((warning) => truncateUtf16Safe(warning, 160))
      : undefined,
    omittedWarningCount: warnings.length > 2 ? warnings.length - 2 : undefined,
    runtime: compactRuntime(runtime),
    runtimeAttempt: compactRuntime(details?.runtimeAttempt),
    ...(persistence?.operation === "install" ? { persistence: { operation: "install" } } : {}),
    detailsOmitted: "response_budget_exceeded",
    next: [
      continuation,
      "Use the Control UI Plugins page for the complete result and any required capability review. Read cleanup warnings before retrying. Narrow inventory or search queries. Inspect a saved install before retrying activation; do not reinstall it or repeat a completed mutation.",
    ]
      .filter(Boolean)
      .join(" "),
  });
}

const PluginsToolSchema = Type.Object(
  {
    action: stringEnum([
      "list",
      "inspect",
      "search",
      "install",
      "update",
      "enable",
      "disable",
      "uninstall",
      "reload",
      "reloadAndResume",
    ]),
    pluginId: Type.Optional(Type.String()),
    query: Type.Optional(
      Type.String({ description: "Filter the plugin inventory or search published plugins." }),
    ),
    source: Type.Optional(stringEnum(["official", "clawhub"])),
    packageName: Type.Optional(Type.String()),
    version: Type.Optional(
      Type.String({ description: "ClawHub package version; omit for official catalog installs." }),
    ),
    expectedPluginId: Type.Optional(
      Type.String({
        description: "Exact plugin identity required by a saved Template setup requirement.",
      }),
    ),
    expectedIntegrity: Type.Optional(
      Type.String({
        description:
          "Pinned ClawHub SHA-256 artifact integrity; never replaces current capability consent.",
      }),
    ),
    reviewToken: Type.Optional(
      Type.String({ description: "Capability review acknowledged by the operator." }),
    ),
    acknowledgeInstallPolicyWarning: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export function createPluginsTool(options?: {
  sessionId?: string;
  runId?: string;
  onYield?: SessionsYieldCallback;
  /** The run's delegated-change check; absent for sandboxed and system-agent runs. */
  assertAutoApproveChangesCurrent?: () => void | Promise<void>;
}): AnyAgentTool {
  const runtimeRefresh = captureAgentPluginRuntimeRefresh();
  let operation = options?.runId ? findSessionControllerOperationByRunId(options.runId) : undefined;
  if (options?.runId === undefined && options?.sessionId) {
    const current = resolveReplyRunForCurrentSessionId(options.sessionId);
    operation = current.kind === "one" ? current.operation : undefined;
  }
  const requestOwners = captureExecRequestOwners({
    runId: options?.runId,
    sessionId: options?.sessionId,
  });
  return {
    name: "plugins",
    label: "Plugins",
    async: false,
    description:
      "Inspect, search, install from the official catalog or ClawHub, update an existing install from the same sources, enable, disable, uninstall, or reload plugins. After editing local plugin files, use reloadAndResume to end this turn, finish cleanup, reload, and resume this same conversation with success or failure. Never wait for a CLI reload from a turn holding that plugin. reload is synchronous for callers not holding it. Check restartRequired: compiled bundled code needs a Gateway restart. Cleanup is best effort; read warnings in the result. Supported conversations refresh their tools at the next model step after running programs settle; finish the current program before using changed tools. Other runtimes may require a new conversation for changed tool names or schemas. Do not repeat completed mutations.",
    parameters: PluginsToolSchema,
    execute: async (_toolCallId, args, signal) => {
      runtimeRefresh.assertCurrent();
      const params = asNonArrayRecord(args);
      const action = readToolStringParam(params, "action", { required: true });
      const required = (key: string) => readToolStringParam(params, key, { required: true });
      const reviewToken = readToolStringParam(params, "reviewToken");
      const consent = reviewToken ? { acknowledgeCapabilities: { reviewToken } } : {};
      let method: string;
      let request: Record<string, unknown>;
      switch (action) {
        case "list":
          method = "plugins.list";
          request = {};
          break;
        case "reloadAndResume": {
          const { handoffSessionTool } = await import("./session-tool-handoff.js");
          const reloadRequest = { plugins: [{ pluginId: required("pluginId") }], ...consent };
          return await handoffSessionTool({
            ...options,
            name: "Plugin reload",
            terminal: true,
            fenceSuccessors: true,
            operation,
            requestOwners,
            signal,
            request: { method: "plugins.reload", params: reloadRequest },
            formatResult: (payload) => JSON.stringify(pluginsToolResult(payload).details),
          });
        }
        case "inspect":
        case "uninstall":
        case "reload":
          method = `plugins.${action}`;
          request =
            action === "reload"
              ? { plugins: [{ pluginId: required("pluginId") }], ...consent }
              : { pluginId: required("pluginId") };
          break;
        case "search":
          method = "plugins.search";
          request = { query: required("query"), limit: 10 };
          break;
        case "enable":
        case "disable": {
          const pluginId = required("pluginId");
          let restriction: string | undefined;
          if (action === "enable") {
            try {
              await options?.assertAutoApproveChangesCurrent?.();
            } catch (error) {
              if (!(error instanceof DelegatedChangeApprovalRequiredError)) {
                throw error;
              }
              // Only a known execution restriction refuses; unconfirmed authority keeps working.
              restriction = error.executionRestriction;
            }
          }
          if (restriction) {
            // Workspace plugins load into the Gateway, outside this run's execution limits.
            const metadata = await loadFreshManagedPluginMetadata(
              selectLiveRuntimeConfig() ?? {},
              process.env,
            );
            const id = metadata.normalizePluginId(pluginId.trim());
            if (
              metadata.index.plugins.find((plugin) => plugin.pluginId === id)?.origin ===
              "workspace"
            ) {
              throw new ToolAuthorizationError(
                `Workspace plugin ${JSON.stringify(id)} was not enabled because this run's command execution is restricted (${restriction}). The operator can enable it with \`openclaw plugins enable ${id}\`.`,
              );
            }
          }
          method = "plugins.setEnabled";
          request = { pluginId, enabled: action === "enable", ...consent };
          break;
        }
        case "install":
        case "update": {
          const source = required("source");
          if (!["official", "clawhub"].includes(source)) {
            throw new ToolInputError(`Unknown plugin installation source: ${source}`);
          }
          if (source === "official" && params.version !== undefined) {
            throw new ToolInputError(
              "Official catalog installs do not accept a version. Use the CLI for a version-constrained install, or omit version to use the catalog selection.",
            );
          }
          const version = readToolStringParam(params, "version");
          let expectedPluginId = readToolStringParam(params, "expectedPluginId");
          const expectedIntegrity = readToolStringParam(params, "expectedIntegrity");
          if (action === "update") {
            const target = source === "official" ? required("pluginId") : required("packageName");
            const notInstalled = `Plugin ${JSON.stringify(target)} is not installed, so there is nothing to update. Use the install action instead.`;
            if (source === "official") {
              if (!Object.hasOwn(await loadInstalledPluginIndexInstallRecords(), target)) {
                throw new ToolInputError(notInstalled);
              }
            } else {
              const installed = await resolveInstalledClawHubPlugin({ clawhubPackage: target });
              if (installed.status === "missing") {
                throw new ToolInputError(notInstalled);
              }
              if (installed.status === "ambiguous") {
                throw new ToolInputError(
                  `ClawHub package ${JSON.stringify(target)} matches several installed plugins (${installed.pluginIds.join(", ")}). Update it with the CLI.`,
                );
              }
              if (expectedPluginId !== undefined && expectedPluginId !== installed.pluginId) {
                throw new ToolInputError(
                  `ClawHub package ${JSON.stringify(target)} is installed as plugin ${JSON.stringify(installed.pluginId)}, not ${JSON.stringify(expectedPluginId)}.`,
                );
              }
              expectedPluginId = installed.pluginId;
            }
          }
          method = "plugins.install";
          request = {
            source,
            ...(source === "official"
              ? { pluginId: required("pluginId") }
              : {
                  packageName: required("packageName"),
                  ...(version ? { version } : {}),
                  ...(expectedPluginId ? { expectedPluginId } : {}),
                  ...(expectedIntegrity ? { expectedIntegrity } : {}),
                }),
            ...(action === "update" ? { mode: "update" } : {}),
            ...(params.acknowledgeInstallPolicyWarning === true
              ? { acknowledgeInstallPolicyWarning: true }
              : {}),
            ...consent,
          };
          break;
        }
        default:
          throw new ToolInputError(`Unknown plugin action: ${action}`);
      }
      let result: Record<string, unknown> & { runtime?: PluginRuntimeApplication };
      try {
        result = await callAgentToolGatewayRequest({
          method,
          params: request,
          signal,
          timeoutMs: null,
        });
      } catch (error) {
        if (!(error instanceof GatewayClientRequestError)) {
          throw error;
        }
        const runtime =
          isRecord(error.details) && isRecord(error.details.runtime)
            ? error.details.runtime
            : undefined;
        const committed =
          runtime?.committed === true &&
          typeof runtime.operationId === "string" &&
          typeof runtime.generation === "number" &&
          Array.isArray(runtime.pluginIds) &&
          runtime.pluginIds.every((id) => typeof id === "string");
        const refresh = committed && runtimeRefresh.request();
        return {
          ...pluginsToolResult(
            { ok: false, code: error.gatewayCode, error: error.message, details: error.details },
            committed && !refresh,
          ),
          isError: true,
          ...(refresh ? { terminate: true } : {}),
        };
      }
      if (action === "list") {
        // SAFETY: The list action dispatches only plugins.list, whose handler returns listManagedPlugins.
        const inventory = result as Awaited<ReturnType<typeof listManagedPlugins>>;
        const query = readToolStringParam(params, "query")?.toLowerCase().normalize("NFC");
        const matching = inventory.plugins.filter(
          (plugin) =>
            !query ||
            [plugin.id, plugin.packageName, plugin.name, plugin.description].some((value) =>
              value?.toLowerCase().normalize("NFC").includes(query),
            ),
        );
        return pluginsToolResult({
          plugins: matching
            .slice(0, 20)
            .map(({ id, packageName, state, version }) => ({ id, packageName, state, version })),
          matching: matching.length,
          omitted: Math.max(0, matching.length - 20),
          mutationAllowed: inventory.mutationAllowed,
          next: "Use query to narrow this inventory or inspect a pluginId for details.",
        });
      }
      const refresh = result.runtime && runtimeRefresh.request();
      return {
        ...pluginsToolResult(result, Boolean(result.runtime && !refresh)),
        ...(refresh ? { terminate: true } : {}),
      };
    },
  };
}
