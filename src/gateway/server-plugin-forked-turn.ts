import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIdsStrict } from "../agents/agent-scope.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../agents/model-selection-config.js";
import { resolveEffectiveSessionReadOnly } from "../agents/session-permission-exec-mode.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { NormalizedUsage } from "../agents/usage.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type {
  SubagentForkedTurnParams,
  SubagentForkedTurnResult,
  SubagentForkedTurnSource,
} from "../plugins/runtime/types.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./server-methods/types.js";
import {
  prepareInProcessAgentExecution,
  withInProcessGatewayRead,
} from "./server-plugin-in-process-dispatch.js";
import { resolvePluginSubagentToolsAlsoAllow } from "./server-plugin-runtime-client.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type ForkOutcome = Parameters<SubagentForkedTurnParams<unknown>["onSettled"]>[0];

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
        return await forkPluginSession<T>({
          cfg,
          agentId,
          pluginId,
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
          authorizeModelOverride: deps.authorizeModelOverride,
          operatorAuthority: execution.operatorAuthority,
          runId,
          timeoutMs: resolveTimerTimeoutMs(params.timeoutMs, 120_000),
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

export async function forkPluginSession<T>(input: {
  cfg: OpenClawConfig;
  agentId: string;
  pluginId: string;
  session: { key: string; storePath: string; sessionId: string; entry: SessionEntry };
  entryId?: string;
  prompt: string;
  readOnly?: boolean;
  tools: readonly string[];
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  override?: { provider: string; model: string };
  authorizeModelOverride?: (model: ModelRef, authProfileId?: string) => void;
  operatorAuthority: AdmittedRunOperatorAuthority | undefined;
  runId: string;
  timeoutMs: number;
  maxTokens?: number;
  abortSignal: AbortSignal;
  assertCurrent: () => void;
  run: <R>(work: () => Promise<R>) => Promise<R>;
  onSettled: (outcome: ForkOutcome, usage: NormalizedUsage | undefined) => Promise<T> | T;
}): Promise<SubagentForkedTurnResult<T>> {
  const { cfg, agentId, session, assertCurrent } = input;
  const [
    { readActiveTranscriptEntryAnchorAsync },
    { readSessionForkTurn, prepareSessionFork, resolveSessionForkModel, runSessionFork },
    { SessionManager },
  ] = await Promise.all([
    import("../config/sessions/session-transcript-anchor-read.js"),
    import("../agents/session-fork-run.js"),
    import("../agents/sessions/session-manager.js"),
  ]);
  const scope = {
    agentId,
    sessionId: session.sessionId,
    sessionKey: session.key,
    storePath: session.storePath,
  };
  const entryId =
    input.entryId ??
    (await SessionManager.openModelContextAsync(scope, { signal: input.abortSignal }))
      .getBranch()
      .findLast((entry) => entry.type === "message")?.id;
  assertCurrent();
  if (!entryId) {
    throw new Error(`No active session context for "${session.key}".`);
  }
  const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId });
  assertCurrent();
  if (!source) {
    throw new Error(`Session "${session.key}" has no active entry "${entryId}".`);
  }
  const turn = await readSessionForkTurn(source, input.abortSignal);
  assertCurrent();
  if (!turn && input.tools.length > 0) {
    throw new Error(`Session "${session.key}" no longer holds the input of entry "${entryId}".`);
  }
  const {
    sessionModel,
    turnModel,
    model: sessionForkModel,
  } = resolveSessionForkModel({
    cfg,
    agentId,
    entry: session.entry,
    turnModel: turn?.model,
  });
  const override = input.override ? splitTrailingAuthProfile(input.override.model) : undefined;
  const model = override
    ? {
        provider: expectDefined(input.override?.provider, "override provider"),
        model: override.model,
        ...(override.profile ? { authProfileId: override.profile } : {}),
      }
    : sessionForkModel;
  if (!model) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  const ownModel =
    !override?.profile &&
    [turnModel, sessionModel].some(
      (own) => own !== undefined && own.provider === model.provider && own.model === model.model,
    );
  if (override && !ownModel) {
    expectDefined(input.authorizeModelOverride, "model override authorization")(
      model,
      override.profile,
    );
  }
  assertOperatorModelAllowed(input.operatorAuthority, model);
  const requester = {
    ...turn?.requester,
    senderIsOwner: input.operatorAuthority?.grant.owner === true,
  };
  const prepared = await prepareSessionFork({
    config: cfg,
    source,
    tools: input.tools,
    model,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    requester,
    ...(input.runtimePluginToolGrant
      ? { runtimePluginToolGrant: input.runtimePluginToolGrant }
      : {}),
  });
  assertCurrent();
  if (!prepared) {
    return { status: "refused", reason: "tool_policy" };
  }
  let admitted: SubagentForkedTurnSource | undefined;
  let readOnly: boolean | undefined;
  const value = await input.run(() =>
    runSessionFork(
      {
        config: cfg,
        source,
        prompt: input.prompt,
        readOnly:
          input.readOnly === true ||
          resolveEffectiveSessionReadOnly({
            participationCeiling: input.operatorAuthority?.participationCeiling,
          }),
        tools: input.tools,
        runId: input.runId,
        owner: `plugin:${input.pluginId}`,
        model,
        workspaceDir: prepared.workspaceDir,
        requester,
        ...(input.runtimePluginToolGrant
          ? { runtimePluginToolGrant: input.runtimePluginToolGrant }
          : {}),
        timeoutMs: input.timeoutMs,
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        abortSignal: input.abortSignal,
        assertCallerCurrent: assertCurrent,
        onSourceAdmitted: (entry) => {
          readOnly = entry.readOnly;
          admitted = {
            sessionId: entry.sessionId,
            lifecycleRevision: entry.lifecycleRevision ?? null,
          };
        },
      },
      async (outcome) => {
        assertCurrent();
        const base = { runId: input.runId, readOnly, ...(admitted ? { source: admitted } : {}) };
        if (!outcome.ok) {
          return await input.onSettled(
            { ...base, ok: false, error: outcome.error, cancelled: outcome.cancelled },
            undefined,
          );
        }
        const text = outcome.result.payloads
          ?.filter((payload) => !payload.isError && payload.text)
          .map((payload) => payload.text)
          .join("\n");
        return await input.onSettled(
          { ...base, ok: true, ...(text ? { text } : {}) },
          outcome.result.meta?.agentMeta?.usage,
        );
      },
    ),
  );
  return { status: "settled", runId: input.runId, value };
}
