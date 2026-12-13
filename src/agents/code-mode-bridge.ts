import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { getInternalToolResultContentSource } from "../../packages/agent-core/src/internal-hooks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { NODE_FS_LIST_DIR_COMMAND } from "../infra/node-commands.js";
import { logCodeModeFailure } from "../logging/code-mode-diagnostic.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import { parseNodeList } from "../shared/node-list-parse.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { resolveEligibleNodeFromList } from "../shared/node-resolve.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import { getBeforeToolCallFailureDisposition } from "./agent-tools.before-tool-call.js";
import { redactCodeModeCatalogIds, type CodeModeCatalogProjection } from "./code-mode-catalog.js";
import {
  McpNamespaceSchemaInputError,
  type CodeModeNamespaceRuntime,
} from "./code-mode-namespaces.js";
import type { CodeModeReplyLease } from "./code-mode-program-data.js";
import type { CodeModeResultsAccess } from "./code-mode-results.js";
import { CODE_MODE_EXEC_YIELD_MARGIN_MS, type PendingBridgeRequest } from "./code-mode-runtime.js";
import {
  isCodeModeSessionStoreRequest,
  type CodeModeSessionStoreAccess,
} from "./code-mode-session-store.js";
import { createCodeModeToolApiFile } from "./code-mode-tool-api.js";
import { consumeMcpCodeModeGuestResult } from "./mcp-content.js";
import { isErrorFromAgentRunStop } from "./run-termination.js";
import type { AgentToolUpdateCallback } from "./runtime/index.js";
import { formatSkillInstructions } from "./skill-instruction-result.js";
import { isCollectorSpawnTool } from "./subagents/swarm/swarm-collector-capability.js";
import { resolveSwarmConfig } from "./subagents/swarm/swarm-config.js";
import { getToolContractFailure } from "./tool-contract-error.js";
import { isTrustedToolExecutionPreflightError } from "./tool-execution-error.js";
import { isTrustedToolInputError } from "./tool-input-error.js";
import { formatToolExecutionGatedMessage, isToolExecutionAllowed } from "./tool-policy-shared.js";
import { omitDescribedOutputSchema } from "./tool-search-catalog.js";
import type { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchCatalogEntry, ToolSearchToolContext } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

const loadSwarmHandlers = createLazyRuntimeNamedExport(
  () => import("./code-mode-swarm.runtime.js"),
  "codeModeSwarmHandlers",
);

const CODE_MODE_INSTRUCTIONS_HINT =
  "Call handle.describe() before invocation to load the complete server instructions.";

export const CODE_MODE_NODES_TOOL_ID = "openclaw:core:nodes";

function projectCodeModeNode(node: NodeListNode) {
  return {
    id: node.nodeId,
    name: node.displayName?.trim() || node.nodeId,
    ...(node.platform ? { platform: node.platform } : {}),
    connected: node.connected === true,
    commands: Array.isArray(node.commands)
      ? node.commands.filter((command): command is string => typeof command === "string")
      : [],
  };
}

async function runNodesBridge(
  values: unknown[],
  call: (input: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const action = values[0];
  if (action === "list") {
    return parseNodeList(await call({ action: "status" }))
      .filter((node) => node.paired === true)
      .map(projectCodeModeNode);
  }
  if (action === "get") {
    const query = values[1];
    if (typeof query !== "string" || !query.trim()) {
      throw new ToolInputError("nodes.get id or name must be a non-empty string.");
    }
    const node = resolveEligibleNodeFromList(
      parseNodeList(await call({ action: "status" })),
      query,
      (candidate) => candidate.paired === true,
      {
        ineligibleExact: (id, eligibleIds) =>
          `node "${id}" is not paired (paired node ids: ${eligibleIds})`,
        nameResolveFailed: (reason, eligibleIds) => `${reason} (paired node ids: ${eligibleIds})`,
        noneEligible: () => "no paired nodes",
        multipleEligible: (eligible) =>
          `multiple nodes paired: ${eligible
            .map((candidate) => candidate.nodeId)
            .toSorted()
            .join(", ")}`,
      },
    );
    const projected = projectCodeModeNode(node);
    return {
      id: projected.id,
      name: projected.name,
      ...(projected.commands.includes(NODE_FS_LIST_DIR_COMMAND)
        ? { listDirCommand: NODE_FS_LIST_DIR_COMMAND }
        : {}),
    };
  }
  if (action === "invoke") {
    const node = values[1];
    const command = values[2];
    if (typeof node !== "string" || !node.trim()) {
      throw new ToolInputError("nodes.invoke node id must be a non-empty string.");
    }
    if (typeof command !== "string" || !command.trim()) {
      throw new ToolInputError("nodes.invoke command must be a non-empty string.");
    }
    return await call({
      action: "invoke",
      node,
      invokeCommand: command,
      invokeParamsJson: JSON.stringify(values[3] ?? {}),
    });
  }
  throw new ToolInputError("unsupported nodes bridge action.");
}

export function codeModeReplayIdForToolCall(
  ctx: ToolSearchToolContext,
  toolCallId: string,
  code: string,
  assistantTurnId?: string,
): string {
  const outerRunId = ctx.runId?.trim();
  if (!outerRunId) {
    // Swarm bridges require an outer run id; ordinary Code Mode still gets an isolated identity.
    return `cm_replay_${randomUUID()}`;
  }
  // Provider response ids survive transcript restore and scope resettable tool-call ids to one turn.
  const identity = JSON.stringify([
    ctx.sessionKey ?? "",
    ctx.sessionId ?? "",
    outerRunId,
    assistantTurnId?.trim() ?? "",
    toolCallId,
    code,
  ]);
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 24);
  return `cm_replay_${digest}`;
}

export function isCodeModeSwarmAvailable(
  ctx: ToolSearchToolContext,
  catalog: readonly Pick<ToolSearchCatalogEntry, "source" | "name">[] | undefined,
): boolean {
  // Detached runs retain denied schemas; only an executable spawn capability
  // may advertise Swarm declarations or install its guest globals.
  return (
    resolveSwarmConfig(ctx.runtimeConfig ?? ctx.config, ctx.agentId).enabled &&
    (!ctx.toolExecutionAllow || isToolExecutionAllowed(ctx.toolExecutionAllow, "sessions_spawn")) &&
    catalog?.some((entry) => entry.source === "openclaw" && entry.name === "sessions_spawn") ===
      true &&
    ctx.catalogRef?.current?.entries.some(
      (entry) => entry.name === "sessions_spawn" && isCollectorSpawnTool(entry.tool),
    ) === true &&
    !ctx.catalogRef.current.entries.some(
      (entry) => entry.source === "client" && entry.name === "sessions_spawn",
    )
  );
}

function requireCodeModeSwarmEnabled(ctx: ToolSearchToolContext): void {
  if (!resolveSwarmConfig(ctx.runtimeConfig ?? ctx.config, ctx.agentId).enabled) {
    throw new ToolInputError("code mode swarm globals are disabled.");
  }
  // Swarm globals are the sessions_spawn capability: phase/log emit foreground lifecycle
  // events and agents.run launches collectors. A run that executes only an allowlist
  // (detached skill review) gets the same refusal as the tool, never the foreground session.
  if (ctx.toolExecutionAllow && !isToolExecutionAllowed(ctx.toolExecutionAllow, "sessions_spawn")) {
    throw new ToolInputError(
      formatToolExecutionGatedMessage("sessions_spawn", ctx.toolExecutionAllow),
    );
  }
}

/**
 * Recognize required intent only on the authorized core tool bindings. A native
 * ask_user question or secrets request waits for the human and is always required:
 * parking it would let turn teardown cancel it.
 */
export function requiresCodeModeCompletion(
  requests: readonly PendingBridgeRequest[],
  catalogProjection: CodeModeCatalogProjection,
): boolean {
  return requests.some((request) => {
    if (request.method !== "callValue" || typeof request.args[0] !== "string") {
      return false;
    }
    const id = catalogProjection.byCallableName.get(request.args[0])?.id;
    if (id === "openclaw:core:ask_user") {
      return true;
    }
    const input = isRecord(request.args[1]) ? request.args[1] : undefined;
    if (id === "openclaw:core:secrets") {
      return input?.action === "request";
    }
    return (
      input?.awaitResults === true &&
      (id === "openclaw:core:exec" || id === "openclaw:core:agents_wait")
    );
  });
}

export async function runBridgeRequest(params: {
  runtime: ToolSearchRuntime;
  catalogProjection: CodeModeCatalogProjection;
  namespaceRuntime: CodeModeNamespaceRuntime;
  parentToolCallId: string;
  codeModeRunId: string;
  activeRunId?: string;
  workerId?: string;
  reply: CodeModeReplyLease;
  results: CodeModeResultsAccess;
  sessionStore?: CodeModeSessionStoreAccess;
  remainingMs: number;
  completionRequired?: boolean;
  onDeadline?: (deadlineAtMs: number) => void;
  ctx: ToolSearchToolContext;
  request: PendingBridgeRequest;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
}): Promise<void> {
  const catalogProjection = params.catalogProjection;
  const sessionStoreRequest = isCodeModeSessionStoreRequest(params.request);
  let calledName: string | undefined;
  let rejection: { error: unknown } | undefined;
  const onToolError = (error: unknown) => {
    rejection = { error };
  };
  const failureContext = () => ({
    sessionId: params.ctx.sessionId,
    sessionKey: params.ctx.sessionKey,
    runId: params.ctx.runId,
    toolCallId: params.parentToolCallId,
    codeModeRunId: params.activeRunId,
    workerId: params.workerId,
    failurePhase: "bridge",
    bridgeDispatchStarted: true,
    bridgeRequestId: params.request.id,
    bridgeMethod: params.request.method,
  });
  const catalogBinding = (callableName: unknown, operation: "describe" | "catalog") => {
    if (typeof callableName !== "string") {
      throw new ToolInputError(`${operation} callable name must be a string.`);
    }
    const binding = catalogProjection.byCallableName.get(callableName);
    if (!binding) {
      throw new ToolInputError(`Unknown catalog function: ${callableName}.`);
    }
    return binding;
  };
  const callOptions = () => ({
    recoverySurface: "catalog" as const,
    onToolError,
    parentToolCallId: params.parentToolCallId,
    signal: params.signal,
    onUpdate: params.onUpdate,
  });
  try {
    params.signal?.throwIfAborted();
    const values = Array.isArray(params.request.args) ? params.request.args : [];
    let value: unknown;
    switch (params.request.method) {
      case "resultSave":
      case "resultLoad":
      case "resultDelete": {
        const sessionStore = sessionStoreRequest ? params.sessionStore : undefined;
        if (sessionStoreRequest && !sessionStore) {
          throw new ToolInputError(
            "Code Mode store/load is unavailable in headless execution; use an interactive session-bound cell.",
          );
        }
        if (params.request.method === "resultSave") {
          if (sessionStore) {
            await sessionStore.save(values[2], values[0], params.runtime.hasNetworkContent());
          } else {
            value = params.results.save(values[0], params.runtime.hasNetworkContent());
          }
        } else if (params.request.method === "resultLoad") {
          if (!sessionStore) {
            const loaded = params.results.load(values[0]);
            if (loaded.networkContent) {
              params.runtime.observeNetworkContent(params.parentToolCallId);
            }
            // The guest decodes its own copy; keep the stored JSON intact on the host.
            params.reply.settleJson(true, loaded.json);
            return;
          }
          const loaded = await sessionStore.load(values[0]);
          if (loaded.networkContent) {
            params.runtime.observeNetworkContent(params.parentToolCallId);
          }
          // Session values need an envelope to preserve missing/undefined across the JSON bridge.
          value = loaded.value === undefined ? {} : { value: loaded.value };
        } else if (sessionStore) {
          await sessionStore.delete(values[0]);
        } else {
          value = params.results.delete(values[0]);
        }
        break;
      }
      case "search": {
        const query = values[0];
        if (typeof query !== "string") {
          throw new ToolInputError("search query must be a string.");
        }
        const options = isRecord(values[1]) ? values[1] : undefined;
        const spelling = query.trim();
        const exact = spelling.toLowerCase();
        const mcpBindings = params.namespaceRuntime.mcpBindings;
        const mcpRoutes = [...mcpBindings];
        const exactMcpId = (mcpRoutes.find(([, binding]) => binding.callableName === spelling) ??
          mcpRoutes.find(([, binding]) => binding.callableName.toLowerCase() === exact))?.[0];
        const exactBinding = exactMcpId
          ? undefined
          : (catalogProjection.byCallableName.get(spelling) ??
            catalogProjection.bindings.find((binding) => binding.name === spelling) ??
            catalogProjection.bindings.find(
              (binding) =>
                binding.name.toLowerCase() === exact ||
                binding.callableName.toLowerCase() === exact,
            ));
        const matches = await params.runtime.search(exactBinding?.id ?? exactMcpId ?? query, {
          limit: typeof options?.limit === "number" ? options.limit : undefined,
          allowedIds: catalogProjection.searchableIds,
          // Discovery returns lazy guest handles, not model-visible metadata.
          // Their getters/serialization mark exposure; actual calls retain host provenance.
        });
        value = exactBinding
          ? [exactBinding.callableName]
          : matches.map((entry) => {
              const binding = catalogProjection.byId.get(entry.id);
              if (binding) {
                return binding.callableName;
              }
              const mcp = mcpBindings.get(entry.id);
              if (!mcp) {
                throw new ToolInputError("Search result has no callable namespace route.");
              }
              return {
                callableName: mcp.callableName,
                namespaceId: mcp.namespaceId,
                path: mcp.path,
                apiPath: mcp.apiPath,
                closedWorld: mcp.closedWorld,
                name: entry.mcp?.toolName ?? entry.name,
                source: "mcp",
                description: truncateUtf16Safe(entry.description, 512),
                instructions: entry.mcp?.instructions,
                instructionsHint: entry.instructionsHint ? CODE_MODE_INSTRUCTIONS_HINT : undefined,
              };
            });
        break;
      }
      case "describe": {
        const binding = catalogBinding(values[0], "describe");
        const described = await params.runtime.describe(binding.id, {
          includeMcp: false,
          recoverySurface: "catalog",
          parentToolCallId: params.parentToolCallId,
        });
        const { id: _id, sourceName: _sourceName, mcp: _mcp, ...guestDescription } = described;
        // The declaration renders output types from the schema; describe() returns the raw
        // output schema only on explicit request because API.read already types the result.
        value =
          values[1] === "declaration"
            ? await createCodeModeToolApiFile(binding.callableName, guestDescription)
            : {
                ...(values[1] === "outputSchema"
                  ? guestDescription
                  : omitDescribedOutputSchema(guestDescription)),
                callableName: binding.callableName,
              };
        break;
      }
      case "callValue": {
        const binding = catalogBinding(values[0], "catalog");
        calledName = binding.callableName;
        let input = values[1] ?? {};
        if (
          binding.id === "openclaw:core:exec" &&
          isRecord(input) &&
          input.background !== true &&
          params.completionRequired
        ) {
          input = { ...input, awaitResults: true };
        } else if (
          binding.source === "openclaw" &&
          binding.name === "exec" &&
          binding.input?.includes("yieldMs") === true &&
          isRecord(input) &&
          input.background !== true &&
          input.yieldMs === undefined
        ) {
          // Use the remaining call budget except the margin for inline guest resumption.
          // Late sequential calls yield sooner so their process handle returns in this call.
          input = {
            ...input,
            yieldMs: Math.max(1, Math.floor(params.remainingMs) - CODE_MODE_EXEC_YIELD_MARGIN_MS),
          };
        }
        if (
          binding.id === "openclaw:core:agents_wait" &&
          params.completionRequired &&
          isRecord(input) &&
          input.timeoutSeconds === undefined
        ) {
          input = { ...input, awaitResults: true };
        }
        value = await params.runtime.callExactValue(binding.id, input, callOptions());
        break;
      }
      case "nodes": {
        value = await runNodesBridge(values, (input) =>
          params.runtime.callValue(CODE_MODE_NODES_TOOL_ID, input, {
            ...callOptions(),
            includeMcp: false,
          }),
        );
        break;
      }
      case "yield": {
        value = { status: "yielded", reason: values[0] ?? null };
        break;
      }
      case "namespace": {
        const namespaceId = values[0];
        const pathLocal = values[1];
        const callArgs = values[2];
        if (typeof namespaceId !== "string") {
          throw new ToolInputError("namespace id must be a string.");
        }
        if (!Array.isArray(pathLocal) || !pathLocal.every((entry) => typeof entry === "string")) {
          throw new ToolInputError("namespace path must be an array of strings.");
        }
        value = await params.namespaceRuntime.invoke(
          namespaceId,
          pathLocal,
          Array.isArray(callArgs) ? callArgs : [],
          async (request) => {
            const called = await params.runtime.callExactId(request.catalogId, request.input, {
              ...callOptions(),
              mcpNamespaceGuest: true,
            });
            const guestResult = consumeMcpCodeModeGuestResult(called.result);
            if (guestResult === undefined) {
              throw new ToolInputError(
                "MCP namespace tool result is missing its owned guest projection.",
              );
            }
            return guestResult;
          },
          () => params.runtime.observeNetworkContent(params.parentToolCallId),
        );
        break;
      }
      case "agentSpawn":
      case "agentWait":
      case "swarmNote": {
        const { signal } = params;
        requireCodeModeSwarmEnabled(params.ctx);
        signal?.throwIfAborted();
        const handlers = await loadSwarmHandlers();
        // Loading can outlive the cell. Reject before replay recovery, collector
        // reads, or note publication, even when the cancellation race has settled.
        signal?.throwIfAborted();
        requireCodeModeSwarmEnabled(params.ctx);
        value = await handlers[params.request.method](params);
        // agents.run returns a child's answer directly, outside a nested tool call.
        if (getInternalToolResultContentSource(value) === "network") {
          params.runtime.observeNetworkContent(params.parentToolCallId);
        }
        break;
      }
      case "skillsList": {
        if (
          !catalogProjection.bindings.some(
            (entry) => entry.source === "openclaw" && entry.name === "skills_search",
          )
        ) {
          throw new ToolInputError("skills_search is not available in this run.");
        }
        if (
          params.ctx.toolExecutionAllow &&
          !isToolExecutionAllowed(params.ctx.toolExecutionAllow, "skills_search")
        ) {
          throw new ToolInputError(
            formatToolExecutionGatedMessage("skills_search", params.ctx.toolExecutionAllow),
          );
        }
        const offset = values[0] ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
          throw new ToolInputError("skills.list offset must be a non-negative integer.");
        }
        value = (params.ctx.codeModeSkills ?? [])
          .slice(offset, offset + 20)
          .map(({ name, description, location }) => ({
            name,
            description: truncateUtf16Safe(description, 512),
            location,
          }));
        break;
      }
      case "skillsSearch":
      case "skillsRead": {
        const toolName = params.request.method === "skillsRead" ? "skills_read" : "skills_search";
        const binding = catalogProjection.bindings.find(
          (entry) => entry.source === "openclaw" && entry.name === toolName,
        );
        if (!binding) {
          throw new ToolInputError(`${toolName} is not available in this run.`);
        }
        const called = await params.runtime.callExactId(
          binding.id,
          params.request.method === "skillsRead"
            ? { name: values[0], ...(values[1] === undefined ? {} : { relativePath: values[1] }) }
            : { query: values[0], ...(values[1] === undefined ? {} : { limit: values[1] }) },
          callOptions(),
        );
        const result = called.result;
        if (!isRecord(result) || result.isError || !isRecord(result.details)) {
          const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
          const detail = details?.error ?? details?.message;
          const message =
            typeof detail === "string"
              ? detail
              : result.content.find((part) => part.type === "text")?.text;
          const error = new Error(
            `Installed skill request failed: ${truncateUtf16Safe(
              redactToolPayloadText(message || "missing structured result details"),
              1_024,
            )}`,
          );
          if (rejection && isRecord(result) && result.isError === true) {
            onToolError(error);
          }
          throw error;
        }
        if (params.request.method === "skillsRead") {
          const { name, location, locationNote, relativePath, content } = result.details;
          if (
            typeof name !== "string" ||
            typeof location !== "string" ||
            typeof content !== "string" ||
            (relativePath !== undefined && typeof relativePath !== "string") ||
            (locationNote !== undefined && typeof locationNote !== "string")
          ) {
            throw new ToolInputError("Installed skill instructions are unavailable.");
          }
          value = formatSkillInstructions({ name, location, locationNote, relativePath, content });
        } else {
          value = result.details;
        }
        break;
      }
      case "sleep": {
        const delay = values[0];
        if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
          throw new ToolInputError("setTimeout delay must be a non-negative finite number.");
        }
        const timeoutMs = resolveSafeTimeoutDelayMs(delay, { minMs: 0 });
        params.onDeadline?.(Date.now() + timeoutMs);
        value = await sleep(timeoutMs, null, {
          signal: params.signal,
        });
        break;
      }
    }
    params.reply.settle(true, value);
    if (rejection && !params.signal?.aborted) {
      logCodeModeFailure(rejection.error, { ...failureContext(), failureCode: "tool_error" });
    }
  } catch (error) {
    if (error instanceof McpNamespaceSchemaInputError) {
      params.runtime.observeNetworkContent(params.parentToolCallId);
    }
    const classified =
      getBeforeToolCallFailureDisposition(error) !== undefined && error instanceof Error
        ? (error.cause ?? error)
        : error;
    const contract = getToolContractFailure(classified);
    const code =
      sessionStoreRequest && error instanceof RangeError
        ? "store_range"
        : sessionStoreRequest && error instanceof TypeError
          ? "store_type"
          : (contract?.code ??
            (isTrustedToolInputError(classified) ? "invalid_input" : "tool_error"));
    const toolFailure =
      rejection &&
      Object.is(rejection.error, error) &&
      !isTrustedToolExecutionPreflightError(error) &&
      getBeforeToolCallFailureDisposition(error) === undefined &&
      !params.signal?.aborted;
    logCodeModeFailure(error, {
      stoppedByOwner: isErrorFromAgentRunStop(error, params.signal),
      ...failureContext(),
      failureCode: code === "tool_error" && !toolFailure ? "bridge_error" : code,
      ...(calledName && (code === "input_contract" || code === "invalid_input")
        ? { callableName: calledName.slice(0, 80), ...contract?.input }
        : {}),
    });
    params.reply.settle(false, {
      message: redactCodeModeCatalogIds(formatErrorMessage(error), catalogProjection.bindings),
      code,
      effectStatus: "unknown",
    });
  }
}
