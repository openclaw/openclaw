import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import {
  isWorkerGatewayToolFrameWithinBudget,
  WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE,
  WORKER_GATEWAY_MCP_GUEST_RESULT_PROTOCOL_FEATURE,
  WORKER_PLUGIN_TOOL_RANK_PROTOCOL_FEATURE,
  WorkerToolSurfaceSchema,
  type WorkerGatewayToolInvokeResult,
  type WorkerGatewayToolUpdateFrame,
  type WorkerToolSurface,
} from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS } from "../../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { formatToolArgumentErrors } from "../../../packages/llm-core/src/validation.js";
import {
  copyAgentToolAvailability,
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "../../agents/agent-tool-availability.js";
import {
  bindAgentToolExecutionLocation,
  copyAgentToolMetadata,
  getAgentToolExecutionLocation,
} from "../../agents/agent-tool-metadata.js";
import { recordGenericToolActionDecision } from "../../agents/agent-tools.before-tool-call.decision.js";
import { hasCallableCodeModeShell } from "../../agents/code-mode.js";
import {
  applyEmbeddedAttemptToolsAllow,
  applyEmbeddedToolEntryCap,
} from "../../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../agents/harness/tool-surface-bridge.js";
import { consumeMcpCodeModeGuestResult } from "../../agents/mcp-content.js";
import { projectAgentToolDefinition } from "../../agents/prepared-tool-definition.js";
import { readToolExecutionRefusal } from "../../agents/tool-effect-receipt.js";
import { toolPolicyNames } from "../../agents/tool-operation-identity.js";
import { buildRunGrantedToolDirectory } from "../../agents/tool-search.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import type {
  WorkerGatewayToolRuntime,
  WorkerGatewayToolSink,
} from "./worker-gateway-tool-contract.js";
import {
  boundWorkerMcpRefusal,
  boundWorkerToolResult as bounded,
  workerSessionToolErrorResult,
} from "./worker-session-tool-result.js";

function invalidToolSurface(tools: readonly unknown[]) {
  const item = WorkerToolSurfaceSchema.properties.tools.items;
  const index = tools.findIndex((tool) => !Value.Check(item, tool));
  if (index === -1) {
    return new Error("Worker tool surface is invalid (catalog metadata)");
  }
  const path = Value.Errors(item, tools[index])[0]?.instancePath;
  const [, field, detail] = path?.split("/", 3) ?? [];
  let location = "entry";
  if (field && Object.hasOwn(item.properties, field)) {
    location = field;
    if (
      field === "definition" &&
      detail &&
      Object.hasOwn(item.properties.definition.properties, detail)
    ) {
      location += `.${detail}`;
    }
  }
  return new Error(
    `Worker tool surface is invalid (tool ${index + 1} of ${tools.length}, ${location})`,
  );
}

export function createWorkerGatewayToolRuntime(params: {
  assertCurrent(): void;
  signal: AbortSignal;
  prepare(identity: WorkerConnectionIdentity): Promise<{
    tools: AnyAgentTool[];
    additionalInheritedToolNames?: string[];
    policy: WorkerToolSurface["policy"];
    presentation: WorkerToolSurface["presentation"];
  }>;
}): WorkerGatewayToolRuntime {
  const generation = randomUUID();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([params.signal, lifetime.signal]);
  const assertCurrent = (callSignal?: AbortSignal) => {
    signal.throwIfAborted();
    params.assertCurrent();
    callSignal?.throwIfAborted();
  };
  let prepared: Promise<WorkerToolSurface> | undefined;
  let modelTools: Awaited<ReturnType<WorkerGatewayToolRuntime["getPromptProjection"]>> | undefined;
  let issuedTools: Map<string, AnyAgentTool> | undefined;
  let preparedSurface: WorkerToolSurface | undefined;
  let additionalInheritedToolNames: string[] = [];
  const calls = new Map<
    string,
    {
      digest: string;
      controller: AbortController;
      signal: AbortSignal;
      sinks: Set<WorkerGatewayToolSink>;
      result: Promise<WorkerGatewayToolInvokeResult>;
    }
  >();
  let sequential: Promise<unknown> = Promise.resolve();
  return {
    applyPromptToolsAllow(toolsAllow) {
      assertCurrent();
      const handles = issuedTools;
      if (!handles || !preparedSurface) {
        throw new Error("Worker tools have not been prepared");
      }
      if (toolsAllow === undefined) {
        return [...handles.values()].filter(isAgentToolExecutionAvailable).map((tool) => tool.name);
      }
      const admitted = applyEmbeddedToolEntryCap(
        [...handles],
        toolsAllow,
        ([, tool]) => tool,
        ([id], tool): [string, AnyAgentTool] => [id, tool],
        { toolMeta: getPluginToolMeta },
      );
      additionalInheritedToolNames = applyEmbeddedAttemptToolsAllow(
        additionalInheritedToolNames.map((name) => ({ name })),
        toolsAllow,
      ).map((tool) => tool.name);
      const allowedById = new Map(admitted);
      for (const [id, tool] of handles) {
        const allowed = allowedById.get(id);
        if (allowed) {
          handles.set(id, allowed);
        } else {
          const refused = markAgentToolExecutionUnavailable(
            copyAgentToolMetadata(
              tool,
              gateAgentToolExecution(
                tool,
                `${tool.name} is outside the tools this run allows. Do not retry ${tool.name}.`,
              ),
            ),
          );
          bindAgentToolExecutionLocation(refused, { kind: "gateway" });
          handles.set(id, refused);
        }
      }
      for (const tool of preparedSurface.tools) {
        if (!allowedById.has(tool.id)) {
          tool.execution = "gateway";
        }
      }
      modelTools = undefined;
      return [
        ...new Set(
          admitted
            .filter(([, tool]) => isAgentToolExecutionAvailable(tool))
            .map(([, tool]) => tool.name),
        ),
      ];
    },
    getInheritedToolNames(authorized) {
      assertCurrent();
      return [
        ...Array.from(issuedTools?.values() ?? [])
          .filter((tool) => authorized(tool.name) && isAgentToolExecutionAvailable(tool))
          .flatMap(toolPolicyNames),
        ...additionalInheritedToolNames,
      ];
    },
    filterCallableToolNames(names) {
      assertCurrent();
      const available = new Set<string>();
      for (const tool of issuedTools?.values() ?? []) {
        if (names.has(tool.name) && isAgentToolExecutionAvailable(tool)) {
          available.add(tool.name);
        }
      }
      const result = new Set<string>();
      for (const name of names) {
        if (available.has(name)) {
          result.add(name);
        }
      }
      return result;
    },
    isToolCallable(name) {
      assertCurrent();
      return [...(issuedTools?.values() ?? [])].some(
        (tool) => tool.name === name && isAgentToolExecutionAvailable(tool),
      );
    },
    recordPlacementToolPolicyDenial(toolId, toolCallId) {
      const tool = issuedTools?.get(toolId);
      if (tool && getAgentToolExecutionLocation(tool).kind === "placement") {
        recordGenericToolActionDecision(tool, toolCallId, "denied");
      }
    },
    async getSurface(identity) {
      assertCurrent();
      const surface = await (prepared ??= params
        .prepare(identity)
        .then(({ tools, policy, presentation, additionalInheritedToolNames: names = [] }) => {
          assertCurrent();
          const schema = WorkerToolSurfaceSchema.properties.tools;
          const limit = "maxItems" in schema ? schema.maxItems : undefined;
          if (typeof limit === "number" && tools.length > limit) {
            throw new Error(
              `Worker tool surface is invalid (${tools.length} tools exceed the limit of ${limit})`,
            );
          }
          const handles = new Map<string, AnyAgentTool>();
          const supportsRank = identity.protocolFeatures.includes(
            WORKER_PLUGIN_TOOL_RANK_PROTOCOL_FEATURE,
          );
          const catalog = {
            generation,
            policy,
            presentation,
            tools: tools.map((tool, index) => {
              const location = getAgentToolExecutionLocation(tool);
              const metadata = getPluginToolMeta(tool);
              const plugin = metadata && structuredClone(metadata);
              if (plugin && !supportsRank) {
                delete plugin.alwaysLoadedRank;
              }
              const id =
                location.kind === "placement" && plugin?.mcp?.node
                  ? `${generation}:${index}`
                  : String(index);
              handles.set(id, tool);
              return {
                id,
                execution: location.kind,
                plugin: plugin
                  ? Value.Clean(
                      WorkerToolSurfaceSchema.properties.tools.items.properties.plugin,
                      plugin,
                    )
                  : undefined,
                ...(location.kind === "gateway" && location.replay
                  ? { replay: true as const }
                  : {}),
                ...(location.kind === "gateway" && location.timeout
                  ? { timeout: location.timeout }
                  : {}),
                definition: {
                  ...projectAgentToolDefinition(tool),
                  outputSchema: tool.outputSchema,
                  catalogMode: tool.catalogMode === "direct-only" ? "direct-only" : undefined,
                },
              };
            }),
          };
          if (!Value.Check(WorkerToolSurfaceSchema, catalog)) {
            throw invalidToolSurface(catalog.tools);
          }
          issuedTools = handles;
          preparedSurface = catalog;
          additionalInheritedToolNames = names;
          return catalog;
        }));
      assertCurrent();
      if (
        surface.policy.execDefaults &&
        !identity.protocolFeatures.includes(WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE)
      ) {
        throw new Error("Configured exec defaults require an updated worker");
      }
      return surface;
    },
    async getPromptProjection(identity) {
      const surface = await this.getSurface(identity);
      assertCurrent();
      if (!modelTools) {
        const runtime = createAgentHarnessToolSurfaceRuntimeCore({
          presentation: surface.presentation,
          supportsDeferredToolCalls: false,
          modelToolsEnabled: surface.tools.length > 0,
          contextTokenBudget: surface.policy.modelContextWindowTokens,
        });
        try {
          const execute: AnyAgentTool["execute"] = () =>
            Promise.reject(new Error("Schema projection cannot execute tools"));
          const tools = surface.tools.map(({ id, definition, plugin }) => {
            const tool: AnyAgentTool = Object.assign({ execute }, definition);
            if (plugin) {
              setPluginToolMeta(tool, plugin);
            }
            const handle = issuedTools?.get(id);
            return handle && !isAgentToolExecutionAvailable(handle)
              ? markAgentToolExecutionUnavailable(tool)
              : tool;
          });
          const projected = runtime
            .compactTools(tools, { prepared: { preserveToolNames: [] } })
            .promptToolPolicy.apply();
          modelTools = {
            // Read the live catalog before cleanup leaves only projected JS controls.
            codeModeShellAvailable:
              surface.presentation.codeMode.enabled &&
              hasCallableCodeModeShell(runtime.toolSearchCatalogRef?.current?.entries),
            tools: projected.tools.map((tool) => {
              const { name, description, parameters } = tool;
              return copyAgentToolAvailability(tool, { name, description, parameters });
            }),
            toolSchemaDirectoryPrompt: projected.toolSchemaDirectoryPrompt,
            runGrantedToolDirectory: projected.toolSchemaDirectoryPrompt
              ? buildRunGrantedToolDirectory(runtime.toolSearchCatalogRef)
              : undefined,
          };
        } finally {
          runtime.cleanup();
        }
      }
      return modelTools;
    },
    async invoke(identity, request, sink, connectionSignal) {
      assertCurrent();
      const tool = issuedTools?.get(request.toolId);
      const location = tool && getAgentToolExecutionLocation(tool);
      if (request.generation !== generation || !tool || location?.kind !== "gateway") {
        throw new Error("Worker tool handle is unavailable");
      }
      if (!Value.Check(tool.parameters, request.arguments)) {
        const errors = formatToolArgumentErrors(
          Value.Errors(tool.parameters, request.arguments),
          request.arguments,
          tool.parameters,
        );
        throw new Error(`Worker tool arguments are invalid:\n${errors}`);
      }
      const digest = JSON.stringify([request.toolId, request.arguments]);
      const prior = calls.get(request.toolCallId);
      if (prior && prior.digest !== digest) {
        throw new Error("Worker tool call id was reused with different arguments");
      }
      if (prior) {
        prior.sinks.add(sink);
        const result = await prior.result;
        assertCurrent(prior.signal);
        return result;
      }
      if (calls.size >= WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS) {
        throw new Error("Too many worker tool operations are already in progress");
      }
      const controller = new AbortController();
      const callSignal = AbortSignal.any([
        signal,
        controller.signal,
        ...(location.connectionScoped && connectionSignal ? [connectionSignal] : []),
      ]);
      const sinks = new Set([sink]);
      let seq = 0;
      const execute = async () => {
        assertCurrent(callSignal);
        const includeMcp =
          getPluginToolMeta(tool)?.mcp &&
          identity.protocolFeatures.includes(WORKER_GATEWAY_MCP_GUEST_RESULT_PROTOCOL_FEATURE);
        let result: Awaited<ReturnType<AnyAgentTool["execute"]>>;
        let refusal: ReturnType<typeof readToolExecutionRefusal>;
        try {
          result = await tool.execute(
            request.toolCallId,
            request.arguments,
            callSignal,
            (update) => {
              assertCurrent(callSignal);
              const frame: WorkerGatewayToolUpdateFrame = {
                type: "event",
                event: "worker.gatewayTool.update",
                payload: {
                  generation,
                  toolCallId: request.toolCallId,
                  seq: ++seq,
                  result: bounded(update),
                },
              };
              if (isWorkerGatewayToolFrameWithinBudget(frame, frame.payload.result)) {
                for (const listener of sinks) {
                  try {
                    listener.send(frame);
                  } catch {
                    sinks.delete(listener);
                  }
                }
              }
            },
          );
          refusal = readToolExecutionRefusal(result);
        } catch (error) {
          result = workerSessionToolErrorResult(error);
          refusal = readToolExecutionRefusal(error);
        }
        if (!includeMcp) {
          return bounded(result);
        }
        if (refusal?.kind === "blocked" || refusal?.kind === "gated") {
          return boundWorkerMcpRefusal(result, refusal.reason);
        }
        return bounded(result, consumeMcpCodeModeGuestResult(result));
      };
      const predecessor =
        tool.executionMode === "parallel"
          ? sequential
          : Promise.allSettled(Array.from(calls.values(), (call) => call.result));
      const result = predecessor.then(execute);
      if (tool.executionMode !== "parallel") {
        sequential = result.catch(() => undefined);
      }
      calls.set(request.toolCallId, { digest, controller, signal: callSignal, sinks, result });
      try {
        const value = await result;
        assertCurrent(callSignal);
        return value;
      } finally {
        calls.delete(request.toolCallId);
      }
    },
    cancel(request) {
      assertCurrent();
      if (request.generation !== generation) {
        throw new Error("Worker tool generation is unavailable");
      }
      const call = calls.get(request.toolCallId);
      call?.controller.abort(new Error("Worker tool call cancelled"));
      return { cancelled: Boolean(call) };
    },
    abort() {
      lifetime.abort(new Error("Worker tool surface closed"));
    },
    async close() {
      lifetime.abort(new Error("Worker tool surface closed"));
      await Promise.allSettled(Array.from(calls.values(), (call) => call.result));
    },
  };
}
