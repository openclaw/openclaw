import { createHash, randomUUID } from "node:crypto";
import type { AgentHarnessV2, AnyAgentTool } from "openclaw/plugin-sdk/agent-harness";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
  resolveStoredSessionPermissionPolicy,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessPreflightError,
  applyEmbeddedAttemptToolsAllow,
  buildEmbeddedAttemptToolRunContext,
  emitAgentEvent,
  extractToolErrorMessage,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  isSubagentSessionKey,
  projectAgentHarnessTranscriptMessageForDisplay,
  projectRuntimeToolInputSchema,
  resolveEmbeddedAttemptToolConstructionPlan,
  runAgentHarnessBeforeMessageWriteHook,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createAgentHarnessToolExecutionBoundaryRegistry,
  createGatewayToolPolicyAssertion,
  normalizeAcceptedSessionSpawnResult,
  runAgentHarnessToolInvocation,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { validateToolArguments } from "openclaw/plugin-sdk/llm";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { stripUnsupportedSchemaKeywords } from "openclaw/plugin-sdk/provider-tools";
import {
  appendSessionTranscriptMessagesByIdentity,
  publishSessionTranscriptUpdateByIdentity,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { openManagedMcp } from "./managed-mcp.js";

type Attempt = Parameters<AgentHarnessV2["runAttempt"]>[0];
type AttemptResult = Awaited<ReturnType<AgentHarnessV2["runAttempt"]>>;
const OUTPUT_BYTES = 128 * 1024;
const SCHEMA_ANNOTATIONS = new Set(["description"]);

type ToolSettlement = {
  fact: {
    executedArguments: Readonly<Record<string, unknown>>;
    boundary: { executionStarted: boolean };
  };
  result: unknown;
  content: Extract<AgentMessage, { role: "toolResult" }>["content"];
  isError: boolean;
  error?: string;
};

export async function createBoundTools(
  params: Attempt,
  workspace: string,
  signal: AbortSignal,
  onYield: NonNullable<
    Parameters<NonNullable<Attempt["hostCapabilities"]["createToolSurfaceAsync"]>>[0]
  >["onYield"],
) {
  const { createToolSurfaceAsync } = params.hostCapabilities;
  if (!createToolSurfaceAsync || !params.observeToolTerminal) {
    throw new AgentHarnessPreflightError(
      "Antigravity requires a current OpenClaw tool policy and result owner.",
    );
  }
  // The execution-only allowlist uses different matching rules from ordinary
  // tool policy. This adapter must not project it by widening it to group/glob matches.
  if (params.toolExecutionAllow !== undefined) {
    throw new AgentHarnessPreflightError(
      "Antigravity cannot enforce this run's separate tool execution allowlist. Choose another runtime.",
    );
  }
  const context = buildEmbeddedAttemptToolRunContext(params);
  const plan = resolveEmbeddedAttemptToolConstructionPlan({
    disableTools: params.disableTools,
    forceMessageTool: params.forceMessageTool,
    toolsAllow: context.runtimeToolAllowlist,
  });
  if (!plan.constructTools) {
    return [];
  }
  const sessionKey = params.sandboxSessionKey?.trim() || params.sessionKey || params.sessionId;
  const tools = await createToolSurfaceAsync(
    {
      ...context,
      agentId: params.agentId,
      policyAgentId: params.sandboxAgentId ?? params.agentId,
      sessionKey,
      runSessionKey: params.sessionKey !== sessionKey ? params.sessionKey : undefined,
      sessionId: params.sessionId,
      runId: params.runId,
      agentDir: params.agentDir,
      config: params.config,
      skillsSnapshot: params.skillsSnapshot,
      workspaceDir: workspace,
      cwd: workspace,
      sessionPermissionPolicy: resolveStoredSessionPermissionPolicy(params, workspace),
      exec: { ...params.execOverrides, elevated: params.bashElevated },
      abortSignal: signal,
      messageProvider: params.messageProvider ?? params.messageChannel,
      messageChannel: params.messageChannel,
      questionPrompt: params.onToolResult
        ? { send: params.onToolResult, messageChannel: params.messageChannel }
        : undefined,
      allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
      onYield,
      preparedModelRuntime: params.preparedModelRuntime,
      modelProvider: params.provider,
      modelId: params.modelId,
      modelCompat: params.model.compat,
      modelApi: params.model.api,
      modelContextWindowTokens: params.contextTokenBudget ?? params.model.contextWindow,
      modelHasVision: false,
      delegationCapability: params.delegationCapability,
      requireExplicitMessageTarget:
        params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey),
      disableMessageTool: params.disableMessageTool,
      forceMessageTool: params.forceMessageTool,
      authProfileStore: params.toolAuthProfileStore ?? params.authProfileStore,
      onToolOutcome: params.onToolOutcome,
      isTurnTainted: params.isTurnTainted,
      includeCoreTools: plan.includeCoreTools,
      runtimeToolAllowlist: plan.runtimeToolAllowlist,
      toolConstructionPlan: plan.codingToolConstructionPlan,
    },
    { cwd: workspace },
  );
  return applyEmbeddedAttemptToolsAllow(tools, plan.runtimeToolAllowlist, {
    toolMeta: getPluginToolMeta,
  });
}

export async function prepareManagedTools(
  params: Attempt,
  boundTools: readonly AnyAgentTool[],
  workspace: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  onToolReceiptLost: () => void,
  yieldClaimed: () => boolean,
) {
  assertCurrent();
  const source = params.sessionTarget;
  const target =
    source?.sessionKey && source.storePath && source.sessionId
      ? { ...source, sessionId: source.sessionId, sessionKey: source.sessionKey }
      : undefined;
  if (boundTools.length && !target) {
    throw new AgentHarnessPreflightError(
      "Antigravity requires an owned OpenClaw transcript to run tools.",
    );
  }
  const tools = new Map<string, AnyAgentTool>();
  const declarations = boundTools.map((tool) => {
    // Preserve common names. Encode non-portable names in a disjoint namespace;
    // stop instead of selecting an arbitrary winner if the host returned duplicates.
    const name =
      /^[a-z][a-z0-9_]{0,49}$/.test(tool.name) && !tool.name.startsWith("ocx_")
        ? tool.name
        : "ocx_" + createHash("sha256").update(tool.name).digest("hex").slice(0, 40);
    if (tools.has(name)) {
      throw new Error("Antigravity could not uniquely project its prepared tool names.");
    }
    const { schema, violations } = projectRuntimeToolInputSchema(
      tool.parameters,
      "parameters",
      tool.name,
    );
    if (!isRecord(schema) || violations.length > 0) {
      throw new Error("Antigravity could not project a prepared tool schema.");
    }
    // Stock agy dropped declarations when the combined eager catalog kept verbose
    // annotations. Preserve the tool description and the original execution schema.
    const inputSchema = stripUnsupportedSchemaKeywords(schema, SCHEMA_ANNOTATIONS);
    if (!isRecord(inputSchema)) {
      throw new AgentHarnessPreflightError("Antigravity could not compact a prepared tool schema.");
    }
    tools.set(name, tool);
    return { name, description: tool.description.slice(0, 2000), inputSchema };
  });
  const boundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const messages: AgentMessage[] = [];
  const toolMetas: AttemptResult["toolMetas"] = [];
  const acceptedSessionSpawns: NonNullable<AttemptResult["acceptedSessionSpawns"]> = [];
  let lastToolError: AttemptResult["lastToolError"];
  let dispatchReady = false;
  let journal = Promise.resolve();
  const attribution = { api: params.model.api, provider: params.provider, modelId: params.modelId };
  const bridge = await openManagedMcp({
    tools: declarations,
    signal,
    assertCurrent,
    yieldClaimed,
    onDelegationResponseLost: onToolReceiptLost,
    async callTool(name, args, callSignal, redactGrant) {
      const tool = tools.get(name);
      if (!dispatchReady || !tool || !target) {
        throw new Error("Antigravity tool dispatch is not active for this turn.");
      }
      const toolName = tool.name;
      const id = "agy_" + randomUUID();
      const ownerKey = getPluginToolSideEffectOwnerKey(tool);
      const recordTerminal = params.observeToolTerminal;
      const assertGatewayPolicy = createGatewayToolPolicyAssertion(tool, params.config);
      const assertCallCurrent = () => {
        callSignal.throwIfAborted();
        assertCurrent();
      };
      const redact = (text: string) => redactToolPayloadText(redactGrant(text));
      const startedAt = Date.now();
      const emit = (data: Record<string, unknown>) =>
        emitAgentEvent({
          runId: params.runId,
          sessionKey: params.sessionKey,
          stream: "tool",
          data: { name: toolName, toolCallId: id, ...data },
        });
      const settled = await runAgentHarnessToolInvocation<ToolSettlement>({
        tool,
        call: { toolCallId: id, toolName, arguments: args, cwd: workspace },
        runId: params.runId,
        startedAt,
        signal: callSignal,
        boundaries,
        assertCurrent: assertCallCurrent,
        beforeExecute: () => {
          assertCallCurrent();
          emit({ phase: "start" });
        },
        validateArguments(value) {
          assertGatewayPolicy(value);
          if (getPluginToolMeta(tool)?.mcp?.operation !== "tool") {
            if (!isRecord(value)) {
              throw new Error("Invalid OpenClaw tool arguments.");
            }
            validateToolArguments(tool, { type: "toolCall", id, name: toolName, arguments: value });
          }
        },
        // No Antigravity result middleware registration; use the host's shared presentation.
        applyMiddleware: async (event) => event.result,
        onResult: (fact) => ({
          fact,
          result: fact.rawResult,
          isError: fact.isError,
          content: fact.observerResult.content,
          error: fact.isError ? extractToolErrorMessage(fact.observerResult) : undefined,
        }),
        onError: (fact) => {
          const error = fact.error instanceof Error ? fact.error.message : "OpenClaw tool failed.";
          return {
            fact,
            result: fact.rawResult ?? fact.error,
            isError: true,
            content: [{ type: "text" as const, text: error }],
            error,
          };
        },
      });
      const { fact, result, isError, content, error } = settled;
      assertCallCurrent();
      const terminal = recordTerminal?.({
        toolCallId: id,
        toolName,
        arguments: fact.executedArguments,
        result,
        executionStarted: fact.boundary.executionStarted,
        outcome: isError ? "failure" : "success",
        failure: error ? { error: redact(error).slice(0, 1024) } : undefined,
        ownerMutation: ownerKey ? { ownerKey } : undefined,
      });
      lastToolError = terminal?.lastToolError;
      const spawn =
        isError || toolName !== "sessions_spawn"
          ? null
          : normalizeAcceptedSessionSpawnResult(result);
      if (spawn) {
        acceptedSessionSpawns.push(spawn);
      }
      const sanitized = [];
      let budget = OUTPUT_BYTES;
      for (const block of content) {
        if (block.type === "text" && Buffer.byteLength(block.text) <= budget) {
          const text = redact(block.text);
          const bytes = Buffer.byteLength(text);
          if (bytes <= budget) {
            sanitized.push({ type: "text" as const, text });
            budget -= bytes;
            continue;
          }
        } else if (block.type === "image" && block.data.length <= budget) {
          sanitized.push({
            type: "image" as const,
            mimeType: redactGrant(block.mimeType),
            data: redactGrant(block.data),
          });
          budget -= block.data.length;
          continue;
        }
        sanitized.push({
          type: "text" as const,
          text: "OpenClaw tool output exceeded the native result limit.",
        });
        break;
      }
      // JSON round trips the bounded input data only to remove a possible echo of
      // the attempt grant. Raw executed arguments still go to the host observer.
      const executed = terminal?.executedArguments ?? fact.executedArguments;
      const visibleArguments: unknown = JSON.parse(redactGrant(JSON.stringify(executed)));
      const pair = [
        createAgentHarnessToolCallMessage(
          attribution,
          { id, name: toolName, arguments: visibleArguments },
          startedAt,
        ),
        createAgentHarnessToolResultMessage(
          { id, name: toolName, content: sanitized, isError },
          Date.now(),
        ),
      ];
      const write = journal.then(async () => {
        assertCallCurrent();
        const prepared = pair.map((message) =>
          runAgentHarnessBeforeMessageWriteHook({
            message: structuredClone(message),
            agentId: params.agentId,
            sessionKey: params.sessionKey,
          }),
        );
        const [call, outcome] = prepared;
        if (
          call?.role !== "assistant" ||
          outcome?.role !== "toolResult" ||
          outcome.toolCallId !== id ||
          outcome.toolName !== toolName ||
          !call.content.some(
            (part) => part.type === "toolCall" && part.id === id && part.name === toolName,
          )
        ) {
          return;
        }
        assertCallCurrent();
        const committed = await appendSessionTranscriptMessagesByIdentity({
          ...target,
          config: params.config,
          cwd: workspace,
          messages: [call, outcome].map((message) => ({
            message: projectAgentHarnessTranscriptMessageForDisplay({
              message,
              hidden: params.trigger === "memory",
              inputProvenance: params.inputProvenance,
              runId: params.runId,
            }),
          })),
        });
        for (const entry of committed) {
          messages.push(entry.message);
        }
        if (committed.some((entry) => entry.appended)) {
          await publishSessionTranscriptUpdateByIdentity(target).catch(() => undefined);
        }
      });
      journal = write.catch(() => {
        if (!callSignal.aborted) {
          onToolReceiptLost();
        }
      });
      await write;
      assertCallCurrent();
      toolMetas.push({ toolName, isError });
      emit({ phase: "result", isError });
      params.onAgentToolResult?.({ toolName, result: { content: sanitized }, isError });
      return { content: sanitized, isError };
    },
  });
  return {
    ...bridge,
    toolNames: declarations.map(({ name }) => name),
    allowDispatch(this: void) {
      dispatchReady = true;
    },
    result: () => ({ messagesSnapshot: messages, toolMetas, lastToolError, acceptedSessionSpawns }),
  };
}
