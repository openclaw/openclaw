import { randomUUID } from "node:crypto";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { resolveSessionAgentIdsStrict } from "../agents/agent-scope.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import type {
  SubagentForkedTurnParams,
  SubagentForkedTurnResult,
} from "../plugins/runtime/types.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./server-methods/types.js";
import {
  prepareInProcessAgentExecution,
  withInProcessGatewayRead,
} from "./server-plugin-in-process-dispatch.js";
import { resolvePluginSubagentToolsAlsoAllow } from "./server-plugin-runtime-client.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const FORK_SESSION_TOOLS = new Set(["read", "ls", "exec"]);

export async function runPluginForkedTurn<T>(
  request: SubagentForkedTurnParams<T>,
  deps: {
    scope: PluginRuntimeGatewayRequestScope | undefined;
    pluginId: string;
    context: GatewayRequestContext;
    assertConversationAccess: (cfg: OpenClawConfig) => void;
    authorizeModelOverride: (model: ModelRef, authProfileId?: string) => void;
    resolveGatewayContext?: GatewayContextResolver;
    runtimeLifetime?: AbortSignal;
  },
): Promise<SubagentForkedTurnResult<T>> {
  const params = { ...request, tools: [...request.tools] };
  const { scope, pluginId, context, assertConversationAccess, runtimeLifetime } = deps;
  const { resolveGatewayContext } = deps;
  const assertOwnerCurrent = scope?.assertSystemOwnerCurrent;
  if (!assertOwnerCurrent) {
    throw new Error("Plugin forked turns require a live plugin registration.");
  }
  assertOwnerCurrent();
  const isSessionTool = (tool: string) => FORK_SESSION_TOOLS.has(normalizeToolPolicyName(tool));
  const sessionTools = params.tools.filter(isSessionTool).map(normalizeToolPolicyName);
  const runtimePluginToolGrant = resolvePluginSubagentToolsAlsoAllow({
    pluginId,
    toolsAlsoAllow: params.tools.filter((tool) => !isSessionTool(tool)),
  });
  if (Boolean(params.provider) !== Boolean(params.model)) {
    throw new Error("Plugin forked turn model overrides need both provider and model.");
  }
  const runId = params.runId?.trim() || randomUUID();
  if (getAgentRunContext(runId)) {
    throw new Error(`Plugin forked turn run id "${runId}" is already in use.`);
  }
  const { sessionAgentId: agentId } = resolveSessionAgentIdsStrict({
    sessionKey: params.sessionKey,
    config: context.getRuntimeConfig(),
  });
  const resource = scope?.sessionResourceForFork;
  const source = resource?.target;
  if (source && (source.sessionKey !== params.sessionKey || source.agentId !== agentId)) {
    throw new Error("Plugin fork must use the admitted session.");
  }
  const sessionLifetime = resource?.retainSession();
  using _ = sessionLifetime && { [Symbol.dispose]: sessionLifetime.release };
  const sessionRun = source && {
    sessionKey: source.sessionKey,
    sessionId: source.sessionId,
    lifecycleRevision: source.lifecycleRevision ?? null,
    runId,
  };
  const execution = await prepareInProcessAgentExecution({
    sessionRun,
    agentId,
    pluginRuntimeOwnerId: pluginId,
    resolveGatewayContext,
  });
  try {
    const assertExecutionCurrent = () => {
      assertOwnerCurrent();
      sessionLifetime?.assertCurrent();
      runtimeLifetime?.throwIfAborted();
      execution.assertCurrent();
      assertConversationAccess(execution.context.getRuntimeConfig());
    };
    await execution.authorize();
    assertExecutionCurrent();
    return await withInProcessGatewayRead(
      {
        method: "sessions.get",
        requestParams: { key: params.sessionKey },
        scope,
        resolveGatewayContext,
        callerAuthorityError: "Plugin forked turn caller authority expired.",
      },
      async (_resolved, assertReadCurrent): Promise<SubagentForkedTurnResult<T>> => {
        const assertCurrent = () => {
          assertExecutionCurrent();
          assertReadCurrent();
        };
        const cfg = execution.context.getRuntimeConfig();
        const target = await loadGatewaySessionEntryReadOnlyInWorker({
          cfg,
          key: params.sessionKey,
          agentId,
          assertActive: assertCurrent,
        });
        if (!target.entry?.sessionId) {
          throw new Error(`No active session context for "${params.sessionKey}".`);
        }
        if (params.through && target.entry.sessionId !== params.through.sessionId) {
          throw new Error(
            `Session "${params.sessionKey}" was reset or replaced after the requested entry.`,
          );
        }
        const { forkSessionLatestTurn } = await import("../agents/session-fork-run.js");
        return await forkSessionLatestTurn<T>({
          cfg,
          agentId,
          owner: `plugin:${pluginId}`,
          session: {
            key: target.canonicalKey,
            storePath: target.storePath,
            sessionId: target.entry.sessionId,
            entry: target.entry,
          },
          ...(params.through ? { entryId: params.through.entryId } : {}),
          prompt: params.prompt,
          readOnly: params.readOnly,
          tools: [...(runtimePluginToolGrant?.toolNames ?? []), ...sessionTools],
          runtimePluginToolGrant,
          ...(params.provider && params.model
            ? { override: { provider: params.provider, model: params.model } }
            : {}),
          runtimeOnlyChatFallback: true,
          authorizeModelOverride: deps.authorizeModelOverride,
          operatorAuthority: execution.operatorAuthority,
          runId,
          timeoutMs: resolveTimerTimeoutMs(
            params.timeoutMs,
            resolveTimeoutMs("gateway.server-plugin-forked-turn", 120_000),
          ),
          ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
          abortSignal: AbortSignal.any(
            [params.signal, runtimeLifetime, execution.signal, sessionLifetime?.signal].filter(
              (candidate): candidate is AbortSignal => candidate !== undefined,
            ),
          ),
          assertCurrent,
          run: (work) => execution.run(work),
          onSettled: (outcome) => params.onSettled(outcome),
        });
      },
    );
  } finally {
    execution.release();
  }
}
