import { isDeepStrictEqual } from "node:util";
import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type } from "typebox";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { resolveClawHubBaseUrl } from "../../infra/clawhub-client.js";
import { captureExecRequestOwners } from "../../infra/exec-request-context.js";
import { boundedJsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import type { PluginRuntimeApplication } from "../../plugins/lifecycle.js";
import { loadOfficialCatalog } from "../../plugins/management-catalog.js";
import {
  loadFreshManagedPluginMetadata,
  type listManagedPlugins,
} from "../../plugins/management-service.js";
import { resolveCatalogOfficialExternalInstallPlan } from "../../plugins/official-external-install-trust.js";
import { formatSelectedEntry } from "../../plugins/reload-entry-guidance.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { CLAWHUB_CLI_REGISTRY_CHECK } from "../../shared/clawhub-recommendations.js";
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

function compactListPluginRuntime(runtime: unknown) {
  if (!isRecord(runtime)) {
    return undefined;
  }
  const state = typeof runtime.state === "string" ? runtime.state : undefined;
  const error =
    typeof runtime.error === "string" ? truncateUtf16Safe(runtime.error, 160) : undefined;
  const generation = typeof runtime.generation === "number" ? runtime.generation : undefined;
  if (state === undefined && error === undefined && generation === undefined) {
    return undefined;
  }
  return {
    ...(state !== undefined ? { state } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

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
    detailsOmitted: "response_budget_exceeded",
    next: [
      continuation,
      "Use the Control UI Plugins page for the complete result and any required capability review. Read cleanup warnings before retrying. Narrow inventory or search queries. Do not repeat a completed mutation.",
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
      "reviewOfficialSource",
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
    reviewToken: Type.Optional(
      Type.String({ description: "Capability review acknowledged by the operator." }),
    ),
  },
  { additionalProperties: false },
);

function refuseInstall(target: string, pinned = false): never {
  const spec = pinned ? target : `clawhub:${target}`;
  const command =
    /^clawhub:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._+-]*)?$/iu.test(
      spec,
    )
      ? `Ask the operator to review the exact source. Give them these instructions: ${CLAWHUB_CLI_REGISTRY_CHECK} openclaw plugins install ${spec}`
      : "Ask the operator to verify the exact package and release before installing manually.";
  const offer = pinned
    ? "Use the versioned handoff for this exact release."
    : `Offer the package with message(action="send", clawhub=${JSON.stringify({ plugin: target })}) if available. Otherwise ask the user to find ${target} on the Control UI Plugins page and review it before installing.`;
  throw new ToolInputError(`Ask the user to review and install ${target}. ${offer} ${command}`);
}

async function handOffOfficialInstall(id: string): Promise<never> {
  const { resolveManagedPluginInstallRequest } =
    await import("../../plugins/install-source-plan.js");
  const catalog = await loadOfficialCatalog();
  const plan = resolveManagedPluginInstallRequest(
    { source: "official", pluginId: id },
    catalog.entries,
    resolveClawHubBaseUrl(),
  );
  const headless = selectLiveRuntimeConfig()?.gateway?.controlUi?.enabled === false;
  if (plan.source === "bundled") {
    throw new ToolInputError(
      `Keep the bundled plugin ${plan.bundledSource.pluginId} tied to this OpenClaw source checkout. ` +
        (headless
          ? "Ask the operator to review the bundled source and its configuration on this Gateway."
          : "Ask the user to review the bundled entry on the Control UI Plugins page and install it there."),
    );
  }
  const selected = plan.source === "official" ? plan.installSources[0] : undefined;
  if (plan.source !== "official" || !selected) {
    throw new ToolInputError(
      `Ask the operator to review the official source for ${id} again before choosing an install action.`,
    );
  }
  const summary =
    `Ask the user to review and install ${selected.spec} via official catalog ID ${id} (${selected.source}). ` +
    (selected.expectedIntegrity ? "The catalog requires an integrity check. " : "");
  if (headless) {
    const cli = resolveCatalogOfficialExternalInstallPlan(id);
    const same = cli?.pluginId === id && isDeepStrictEqual(cli.installSources, plan.installSources);
    const registryCheck = plan.installSources.some((entry) => entry.source === "clawhub")
      ? `Pass these checks to the operator: ${CLAWHUB_CLI_REGISTRY_CHECK} `
      : "";
    throw new ToolInputError(
      summary +
        (same
          ? `${registryCheck}Ask the operator to use a directory with no file or directory named ${id} because local paths take precedence. They can run openclaw plugins install ${id} themselves. If the selected source or release differs, pause for fresh review.`
          : "The CLI cannot confirm the same catalog source and release. Pause here and ask the operator for fresh review of the original catalog entry."),
    );
  }
  throw new ToolInputError(
    summary +
      "Direct them to that exact entry on the Control UI Plugins page. If the source or release differs, pause for fresh review.",
  );
}

function preparePluginArguments(args: unknown) {
  const params = asNonArrayRecord(args);
  if (params.action !== "install") {
    return args;
  }
  if (params.source !== "official" && params.source !== "clawhub") {
    throw new ToolInputError(
      "This saved install has a missing or unsupported source. Pause here and ask the user to verify the original source, package and release.",
    );
  }
  const official = params.source === "official";
  const name = readToolStringParam(params, official ? "pluginId" : "packageName", {
    required: true,
  });
  const version = readToolStringParam(params, "version");
  const target = version && !official ? `clawhub:${name}@${version}` : name;
  if (
    params.expectedPluginId !== undefined ||
    params.expectedIntegrity !== undefined ||
    (official && version)
  ) {
    throw new ToolInputError(
      `Installing ${target} requires fresh review by the user. A card or version alone cannot enforce the saved runtime identity and artifact integrity checks. Pause here and ask the user to verify the original artifact against those checks.`,
    );
  }
  if (official) {
    return { action: "reviewOfficialSource", pluginId: name };
  }
  return refuseInstall(target, Boolean(version));
}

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
      'Inspect, search, enable, disable, uninstall, or reload plugins. For a requested update, preview openclaw plugins update <id> --dry-run on the target profile and follow the ClawHub skill. Get owner review for changed sources or permissions. For reinstalls, specific releases and external install-only references, give the user the exact command to review and run. For other installs, offer message(action="send", clawhub={plugin:"<package name>"}) for the user to install. After editing local plugin files, use reloadAndResume to end this turn, finish cleanup, reload, and resume this same conversation with success or failure. Never wait for a CLI reload from a turn holding that plugin. reload is synchronous for callers not holding it. Check restartRequired: compiled bundled code needs a Gateway restart. Cleanup is best effort; read warnings in the result. Supported conversations refresh their tools at the next model step after running programs settle; finish the current program before using changed tools. Other runtimes may require a new conversation for changed tool names or schemas. Do not repeat completed mutations.',
    parameters: PluginsToolSchema,
    prepareArguments: preparePluginArguments,
    execute: async (_toolCallId, args, signal) => {
      runtimeRefresh.assertCurrent();
      const params = asNonArrayRecord(preparePluginArguments(args));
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
        case "reviewOfficialSource":
          return await handOffOfficialInstall(required("pluginId"));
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
        const inventory = result as Awaited<ReturnType<typeof listManagedPlugins>> & {
          generation?: unknown;
        };
        const query = readToolStringParam(params, "query")?.toLowerCase().normalize("NFC");
        const matching = inventory.plugins.filter(
          (plugin) =>
            !query ||
            [plugin.id, plugin.packageName, plugin.name, plugin.description].some((value) =>
              value?.toLowerCase().normalize("NFC").includes(query),
            ),
        );
        const generation =
          typeof inventory.generation === "number" ? inventory.generation : undefined;
        const rows = matching.slice(0, 20).map((plugin) => {
          const runtime = compactListPluginRuntime((plugin as { runtime?: unknown }).runtime);
          return {
            id: plugin.id,
            packageName: plugin.packageName,
            state: plugin.state,
            version: plugin.version,
            ...(runtime !== undefined ? { runtime } : {}),
          };
        });
        const buildListPayload = (count: number) => ({
          ...(generation !== undefined ? { generation } : {}),
          plugins: rows.slice(0, count),
          matching: matching.length,
          omitted: Math.max(0, matching.length - count),
          mutationAllowed: inventory.mutationAllowed,
          next: "Use query to narrow this inventory or inspect a pluginId for details.",
        });
        let count = rows.length;
        while (
          count > 0 &&
          !boundedJsonUtf8Bytes(buildListPayload(count), PLUGINS_TOOL_RESULT_MAX_BYTES).complete
        ) {
          count--;
        }
        return pluginsToolResult(buildListPayload(count));
      }
      const refresh = result.runtime && runtimeRefresh.request();
      return {
        ...pluginsToolResult(result, Boolean(result.runtime && !refresh)),
        ...(refresh ? { terminate: true } : {}),
      };
    },
  };
}
