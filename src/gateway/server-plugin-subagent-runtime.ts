import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { assertOperatorModelAllowed } from "../agents/admitted-run-context.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentIdsStrict,
} from "../agents/agent-scope.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../agents/model-selection-config.js";
import type { AgentWaitResult } from "../agents/run-wait.types.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import type { NormalizedUsage } from "../agents/usage.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { resolveConversationAccessAllowed } from "../plugins/hook-policy-decisions.js";
import { compileModelAllowlist, type CompiledModelAllowlist } from "../plugins/model-allowlist.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { nativeSubagentRuntime } from "../plugins/runtime/native-subagent-context.js";
import type { LlmCompleteUsage } from "../plugins/runtime/runtime-llm.types.js";
import { resolvePluginSubagentCompletionRequester } from "../plugins/runtime/subagent-requester-context.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import type { PluginOrigin } from "../plugins/types.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
import { CommandLane } from "../process/lanes.js";
import { hasOperatorBoundary } from "./operator-role-policy.js";
import { ADMIN_SCOPE, hasGatewayAdminScope } from "./operator-scopes.js";
import type { GatewayContextResolver, GatewayRequestOptions } from "./server-methods/types.js";
import {
  forkPluginSession,
  runPluginForkedTurn,
  type SessionForkSettlementDiagnostics,
} from "./server-plugin-forked-turn.js";
import {
  dispatchGatewayMethodInProcess,
  getInProcessGatewayRequestContext,
  prepareInProcessAgentExecution,
  withInProcessGatewayRead,
} from "./server-plugin-in-process-dispatch.js";
import { resolvePluginSubagentToolsAlsoAllow } from "./server-plugin-runtime-client.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { createSessionListEntryFilter } from "./session-sharing-read.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

function normalizePluginSubagentRunRuntime(
  value: unknown,
): Awaited<ReturnType<PluginRuntime["subagent"]["run"]>>["runtime"] {
  const record = asOptionalRecord(value);
  const harness = normalizeOptionalString(record?.harness);
  const provider = normalizeOptionalString(record?.provider);
  const model = normalizeOptionalString(record?.model);
  return harness && provider && model ? { harness, provider, model } : undefined;
}

export const SESSION_FORK_NO_ANSWER_CODE = "SESSION_FORK_NO_ANSWER";

export type SessionForkNoAnswerDiagnostics =
  | ({ outcome: "empty" } & SessionForkSettlementDiagnostics)
  | { outcome: "refused"; refusedReason: string };

function formatSessionForkNoAnswerDetails(
  diagnostics: SessionForkNoAnswerDiagnostics | undefined,
): string | undefined {
  if (!diagnostics) {
    return undefined;
  }
  if (diagnostics.outcome === "refused") {
    return `refused: ${diagnostics.refusedReason}`;
  }
  const fields = [
    `payloads=${diagnostics.payloadCount}`,
    `errorPayloads=${diagnostics.errorPayloadCount}`,
    `textPayloads=${diagnostics.textPayloadCount}`,
  ];
  if (diagnostics.resultClassification) {
    fields.push(`classification=${diagnostics.resultClassification}`);
  }
  if (diagnostics.stopReason) {
    fields.push(`stopReason=${diagnostics.stopReason}`);
  }
  if (diagnostics.finishReason) {
    fields.push(`finishReason=${diagnostics.finishReason}`);
  }
  if (diagnostics.refusal) {
    fields.push("refusal=true");
  }
  return `empty: ${fields.join(" ")}`;
}

export class SessionForkNoAnswerError extends Error {
  readonly code = SESSION_FORK_NO_ANSWER_CODE;
  override name = "SessionForkNoAnswerError";
  readonly details?: string;

  constructor(readonly diagnostics?: SessionForkNoAnswerDiagnostics) {
    const details = formatSessionForkNoAnswerDetails(diagnostics);
    super(
      details
        ? `Session fork produced no answer (${details}).`
        : "Session fork produced no answer.",
    );
    this.details = details;
  }
}

type PluginSubagentOverridePolicy = CompiledModelAllowlist & {
  allowModelOverride: boolean;
};

export type PluginSubagentOverridePolicies = Record<string, PluginSubagentOverridePolicy>;

export function resolvePluginSubagentOverridePolicies(
  cfg: OpenClawConfig,
): PluginSubagentOverridePolicies {
  const normalized = normalizePluginsConfig(cfg.plugins);
  const policies: PluginSubagentOverridePolicies = {};
  for (const [pluginId, entry] of Object.entries(normalized.entries)) {
    const allowModelOverride = entry.subagent?.allowModelOverride === true;
    const allowlist = compileModelAllowlist({
      configured: entry.subagent?.hasAllowedModelsConfig === true,
      values: entry.subagent?.allowedModels,
      formatKey: (provider, model) => `${provider}/${model}`,
    });
    if (
      !allowModelOverride &&
      !allowlist.configured &&
      !allowlist.models.size &&
      !allowlist.allowAny
    ) {
      continue;
    }
    policies[pluginId] = {
      allowModelOverride,
      ...allowlist,
    };
  }
  return policies;
}

function resolveFallbackModelOverridePolicy(params: {
  policies: PluginSubagentOverridePolicies;
  pluginId?: string;
  provider?: string;
  model?: string;
}): PluginSubagentOverridePolicy | undefined {
  const pluginId = params.pluginId?.trim();
  if (!pluginId) {
    throw new Error("provider/model override requires plugin identity in fallback subagent runs.");
  }
  const policy = params.policies[pluginId];
  if (!policy?.allowModelOverride) {
    throw new Error(
      `plugin "${pluginId}" is not trusted for fallback provider/model override requests. ` +
        "See https://docs.openclaw.ai/plugins/sdk-runtime#api-runtime-subagent and search for: " +
        "plugins.entries.<id>.subagent.allowModelOverride",
    );
  }
  if (policy.allowAny) {
    return undefined;
  }
  if (policy.configured && policy.models.size === 0) {
    throw new Error(
      `plugin "${pluginId}" configured subagent.allowedModels, but none of the entries normalized to a valid provider/model target.`,
    );
  }
  if (policy.models.size === 0) {
    return undefined;
  }
  if (!params.model?.trim() || (!params.provider && !params.model.includes("/"))) {
    throw new Error(
      "fallback provider/model overrides that use an allowlist must resolve to a full provider/model target.",
    );
  }
  return policy;
}

function assertPluginSubagentModelAllowed(
  policy: PluginSubagentOverridePolicy | undefined,
  selection: ModelRef,
  pluginId: string | undefined,
  authProfileId?: string,
): void {
  const modelRef = `${selection.provider}/${selection.model}${authProfileId ? `@${authProfileId}` : ""}`;
  if (policy && !policy.models.has(modelRef)) {
    throw new Error(`model override "${modelRef}" is not allowlisted for plugin "${pluginId}".`);
  }
}

function canClientUseModelOverride(client: GatewayRequestOptions["client"]): boolean {
  return hasGatewayAdminScope(client) || client?.internal?.allowModelOverride === true;
}

export function canTrustedOfficialPluginRequestScopes(params: {
  pluginId?: string;
  pluginOrigin?: PluginOrigin;
  pluginTrustedOfficialInstall?: boolean;
}): boolean {
  if (!params.pluginId) {
    return false;
  }
  if (params.pluginOrigin === "bundled" || params.pluginTrustedOfficialInstall === true) {
    return true;
  }
  const registry = getActivePluginRegistry();
  const record = registry?.plugins.find((entry) => entry.id === params.pluginId);
  return record?.origin === "bundled" || record?.trustedOfficialInstall === true;
}

const PLUGIN_SUBAGENT_SESSION_MESSAGES_MAX_LIMIT = 1_000;

export function createGatewaySubagentRuntime(
  resolveGatewayContext?: GatewayContextResolver,
  overridePolicies: PluginSubagentOverridePolicies = {},
  runtimeLifetime?: AbortSignal,
): PluginRuntime["subagent"] {
  const authorizeModelOverride = (params: { provider?: string; model?: string }) => {
    const scope = getPluginRuntimeGatewayRequestScope();
    const overrideRequested = Boolean(params.provider || params.model);
    const hasRequestScopeClient = Boolean(scope?.client);
    let allowOverride = hasRequestScopeClient && canClientUseModelOverride(scope?.client ?? null);
    let allowSyntheticModelOverride = false;
    let policy: PluginSubagentOverridePolicy | undefined;
    if (overrideRequested && !allowOverride && !hasRequestScopeClient) {
      policy = resolveFallbackModelOverridePolicy({
        policies: overridePolicies,
        pluginId: scope?.pluginId,
        provider: params.provider,
        model: params.model,
      });
      allowOverride = true;
      allowSyntheticModelOverride = true;
    }
    if (overrideRequested && !allowOverride) {
      throw new Error("provider/model override is not authorized for this plugin subagent run.");
    }
    return { allowOverride, allowSyntheticModelOverride, policy };
  };
  const getSessionMessages: PluginRuntime["subagent"]["getSessionMessages"] = async (params) => {
    const scope = getPluginRuntimeGatewayRequestScope();
    const limit =
      params.limit == null || !Number.isFinite(params.limit)
        ? undefined
        : Math.min(
            PLUGIN_SUBAGENT_SESSION_MESSAGES_MAX_LIMIT,
            Math.max(1, Math.floor(params.limit)),
          );
    const payload = await dispatchGatewayMethodInProcess<
      Awaited<ReturnType<PluginRuntime["subagent"]["getSessionMessages"]>>
    >(
      "sessions.get",
      {
        key: params.sessionKey,
        ...(limit != null && { limit }),
        ...(params.inputRunIds !== undefined && { inputRunIds: params.inputRunIds }),
      },
      {
        resolveGatewayContext,
        ...(!scope?.client && canTrustedOfficialPluginRequestScopes(scope ?? {})
          ? { operatorRoleActor: { kind: "system" as const } }
          : {}),
      },
    );
    return {
      messages: Array.isArray(payload?.messages) ? payload.messages : [],
      ...(payload?.inputReceipts !== undefined && { inputReceipts: payload.inputReceipts }),
    };
  };

  /** Plugin identity, live Gateway binding and conversation access shared by both fork kinds. */
  const bindPluginSessionFork = () => {
    const scope = getPluginRuntimeGatewayRequestScope();
    const pluginId = scope?.pluginId?.trim();
    if (!pluginId) {
      throw new Error("Plugin session fork requires a plugin identity and Gateway binding.");
    }
    const context = getInProcessGatewayRequestContext(resolveGatewayContext);
    if (!context) {
      throw new Error("Plugin session fork requires an active Gateway binding.");
    }
    const assertConversationAccess = (cfg: OpenClawConfig) => {
      const loaded = getActivePluginRegistry()?.plugins.find((plugin) => plugin.id === pluginId);
      const origin = scope?.pluginOrigin ?? loaded?.origin ?? "config";
      if (
        !resolveConversationAccessAllowed(
          origin,
          cfg.plugins?.entries?.[pluginId]?.hooks,
          loaded?.trust?.conversationAccessAccepted,
        )
      ) {
        throw new Error(
          `Plugin session fork requires conversation access: declare contracts.conversationAccess ` +
            `["read"] and approve the plugin's capabilities, or set ` +
            `plugins.entries.${pluginId}.hooks.allowConversationAccess.`,
        );
      }
    };
    assertConversationAccess(context.getRuntimeConfig());
    runtimeLifetime?.throwIfAborted();
    return { scope, pluginId, context, assertConversationAccess };
  };

  const subagentRuntime: PluginRuntime["subagent"] = {
    async forkSession(request) {
      const params = { ...request };
      const { scope, pluginId, context, assertConversationAccess } = bindPluginSessionFork();
      const { sessionAgentId: agentId } = resolveSessionAgentIdsStrict({
        sessionKey: params.sessionKey,
        config: context.getRuntimeConfig(),
      });
      const execution = await prepareInProcessAgentExecution({
        agentId,
        pluginRuntimeOwnerId: pluginId,
        resolveGatewayContext,
      });
      try {
        const assertExecutionCurrent = () => {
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
            callerAuthorityError: "Plugin session fork caller authority expired.",
          },
          async (_resolved, assertReadCurrent) => {
            const assertCurrent = () => {
              assertExecutionCurrent();
              assertReadCurrent();
            };
            assertCurrent();
            const signal = AbortSignal.any(
              [
                getGatewayRestartDrainSignal(),
                params.signal,
                runtimeLifetime,
                execution.signal,
              ].filter((candidate): candidate is AbortSignal => candidate !== undefined),
            );
            return await enqueueCommandInLane(
              CommandLane.Subagent,
              async () => {
                await execution.authorize();
                assertCurrent();
                signal.throwIfAborted();
                const cfg = execution.context.getRuntimeConfig();
                const target = await loadGatewaySessionEntryReadOnlyInWorker({
                  cfg,
                  key: params.sessionKey,
                  agentId,
                  assertActive: assertCurrent,
                });
                assertCurrent();
                signal.throwIfAborted();
                if (!target.entry?.sessionId) {
                  throw new Error(`No active session context for "${params.sessionKey}".`);
                }
                const model = resolveSessionModelRef(cfg, target.entry, agentId);
                if (!model) {
                  throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
                }
                assertOperatorModelAllowed(execution.operatorAuthority, model);
                const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 30_000);
                const runSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
                const sessionEntry = target.entry;
                // Lazy: a static import pulls the agent runtime into the Gateway startup chunk
                // and the build rejects it (INEFFECTIVE_DYNAMIC_IMPORT on subagent-registry).
                const { runBtwSideQuestion } = await import("../agents/btw.js");
                assertCurrent();
                signal.throwIfAborted();
                let usage: LlmCompleteUsage | undefined;
                const recordUsage = (value: NormalizedUsage | undefined) => {
                  usage = value
                    ? {
                        inputTokens: value.input,
                        outputTokens: value.output,
                        cacheReadTokens: value.cacheRead,
                        cacheWriteTokens: value.cacheWrite,
                        totalTokens: value.total,
                        costUsd: value.cost?.total,
                      }
                    : undefined;
                };
                const result = await execution.run(() =>
                  runBtwSideQuestion({
                    cfg,
                    agentId,
                    agentDir: resolveAgentDir(cfg, agentId),
                    ...model,
                    question: params.message,
                    sessionEntry,
                    sessionKey: target.canonicalKey,
                    storePath: target.storePath,
                    isNewSession: false,
                    resolvedReasoningLevel: "off",
                    resolvedThinkLevel: normalizeThinkLevel(sessionEntry.thinkingLevel),
                    allowGatewaySubagentBinding: true,
                    assertCurrent,
                    operatorAuthority: execution.operatorAuthority,
                    opts: { abortSignal: runSignal, timeoutOverrideMs: timeoutMs },
                    onUsage: recordUsage,
                    // The session's harness decides who forks: Codex runs its own tool-free
                    // side question; the built-in runtime forks through `runSessionFork`.
                    sessionFork: async () => {
                      let noAnswerDiagnostics: SessionForkNoAnswerDiagnostics | undefined;
                      const forked = await forkPluginSession({
                        cfg,
                        agentId,
                        pluginId,
                        session: {
                          key: target.canonicalKey,
                          storePath: target.storePath,
                          sessionId: sessionEntry.sessionId,
                          entry: sessionEntry,
                        },
                        prompt: params.message,
                        tools: [],
                        operatorAuthority: execution.operatorAuthority,
                        runId: randomUUID(),
                        timeoutMs,
                        abortSignal: runSignal,
                        assertCurrent,
                        run: (work) => work(),
                        onSettled: (outcome, value) => {
                          if (!outcome.ok) {
                            throw outcome.error;
                          }
                          recordUsage(value);
                          if (!outcome.text) {
                            noAnswerDiagnostics = {
                              outcome: "empty",
                              ...(outcome.diagnostics ?? {
                                payloadCount: 0,
                                errorPayloadCount: 0,
                                textPayloadCount: 0,
                              }),
                            };
                          }
                          return outcome.text ?? "";
                        },
                      });
                      if (forked.status !== "settled") {
                        noAnswerDiagnostics = {
                          outcome: "refused",
                          refusedReason: forked.reason,
                        };
                      } else if (forked.value) {
                        return { text: forked.value };
                      }
                      throw new SessionForkNoAnswerError(noAnswerDiagnostics);
                    },
                  }),
                );
                assertCurrent();
                runSignal.throwIfAborted();
                if (!result?.text) {
                  throw new SessionForkNoAnswerError();
                }
                return { text: result.text, ...(usage ? { usage } : {}) };
              },
              {
                priority: "background",
                abortSignal: signal,
                taskIdentity: { taskKind: "plugin-session-fork" },
              },
            );
          },
        );
      } finally {
        execution.release();
      }
    },
    runForkedTurn: (request) => {
      const bound = bindPluginSessionFork();
      return runPluginForkedTurn(request, {
        ...bound,
        authorizeModelOverride: (model, authProfileId) =>
          assertPluginSubagentModelAllowed(
            authorizeModelOverride(model).policy,
            model,
            bound.pluginId,
            authProfileId,
          ),
        resolveGatewayContext,
        runtimeLifetime,
      });
    },
    native: nativeSubagentRuntime,
    async complete(request) {
      // Authorization and credential selection must use the same request across queue waits.
      const params = { ...request };
      const scope = getPluginRuntimeGatewayRequestScope();
      const pluginId = scope?.pluginId?.trim();
      if (!pluginId) {
        throw new Error(
          "Plugin background completion requires a plugin identity and Gateway binding.",
        );
      }
      const execution = await prepareInProcessAgentExecution({
        agentId: params.agentId,
        pluginRuntimeOwnerId: pluginId,
        resolveGatewayContext,
      });
      try {
        const assertCurrent = () => {
          runtimeLifetime?.throwIfAborted();
          execution.assertCurrent();
        };
        runtimeLifetime?.throwIfAborted();
        await execution.authorize();
        assertCurrent();
        authorizeModelOverride(params);
        const signal = AbortSignal.any(
          [getGatewayRestartDrainSignal(), params.signal, runtimeLifetime, execution.signal].filter(
            (candidate): candidate is AbortSignal => candidate !== undefined,
          ),
        );
        return await enqueueCommandInLane(
          CommandLane.Subagent,
          async () => {
            signal.throwIfAborted();
            assertCurrent();
            const [
              { resolveConfiguredAgentId },
              { resolveSimpleCompletionSelectionForAgent },
              { runIsolatedCompletion },
              { runWithModelFallback },
              { finalizePluginLlmCompletion },
            ] = await Promise.all([
              import("../agents/agent-scope.js"),
              import("../agents/simple-completion-runtime.js"),
              import("../agents/isolated-completion.js"),
              import("../agents/model-fallback-runner.js"),
              import("../plugins/runtime/runtime-llm.runtime.js"),
            ]);
            await execution.authorize();
            assertCurrent();
            signal.throwIfAborted();
            const { policy } = authorizeModelOverride(params);
            const cfg = execution.context.getRuntimeConfig();
            const agentId = resolveConfiguredAgentId(cfg, params.agentId);
            const explicitOverride = Boolean(params.model?.trim());
            const selection = resolveSimpleCompletionSelectionForAgent({
              cfg,
              agentId,
              modelRef: params.model,
            });
            if (!selection) {
              throw new Error(`No model configured for agent ${agentId}.`);
            }
            assertPluginSubagentModelAllowed(
              policy,
              { provider: selection.provider, model: selection.modelId },
              pluginId,
              selection.profileId,
            );
            const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 30_000);
            const runSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            // Hold capacity through runtime cleanup; a response-only abort race would
            // admit another completion while the previous model still unwinds.
            const fallbackResult = await execution.run(() =>
              runWithModelFallback({
                cfg,
                agentId,
                provider: selection.provider,
                model: selection.modelId,
                operatorAuthority: execution.operatorAuthority,
                abortSignal: runSignal,
                skipAuthProfileRuntime: true,
                requestedRouteResolution: "resolved",
                ...(explicitOverride ? { fallbacksOverride: [] } : {}),
                run: async (provider, model) => {
                  assertCurrent();
                  runSignal.throwIfAborted();
                  const isSelectedPrimary =
                    provider === selection.provider && model === selection.modelId;
                  const result = await runIsolatedCompletion({
                    purpose: "plugin-completion",
                    config: cfg,
                    agentId,
                    provider,
                    model,
                    authProfileId: isSelectedPrimary ? selection.profileId : undefined,
                    operatorAuthority: execution.operatorAuthority,
                    systemPrompt: params.extraSystemPrompt ?? "",
                    prompt: params.message,
                    timeoutMs,
                    abortSignal: runSignal,
                    assertCurrent,
                  });
                  runSignal.throwIfAborted();
                  assertCurrent();
                  assertOperatorModelAllowed(execution.operatorAuthority, result);
                  return result;
                },
              }),
            );
            const result = fallbackResult.result;
            await finalizePluginLlmCompletion({
              cfg,
              assertCurrent: () => {
                runSignal.throwIfAborted();
                assertCurrent();
                assertOperatorModelAllowed(execution.operatorAuthority, result);
              },
              hostPluginId: pluginId,
              rawUsage: result.usage,
              result: {
                text: result.text,
                provider: result.provider,
                model: result.model,
                agentId,
                execution: { mode: "isolated-agent-runtime", owner: result.owner },
                audit: { caller: { kind: "plugin", id: pluginId } },
              },
            });
            return { text: result.text };
          },
          { priority: "background", abortSignal: signal },
        );
      } finally {
        execution.release();
      }
    },
    async run(request) {
      const params = { ...request };
      const assertCurrent = params.assertCurrent;
      assertCurrent?.();
      if (params.disableTools === true && (params.toolsAlsoAllow?.length ?? 0) > 0) {
        throw new Error("Tool-free plugin subagent runs cannot request additive tools.");
      }
      const pluginSubagentRequester = resolvePluginSubagentCompletionRequester(
        params.completionDelivery,
      );
      const scope = getPluginRuntimeGatewayRequestScope();
      const pluginId = normalizeOptionalString(scope?.pluginId);
      const runtimePluginToolGrant = resolvePluginSubagentToolsAlsoAllow({
        pluginId,
        toolsAlsoAllow: params.toolsAlsoAllow,
      });
      const { allowOverride, allowSyntheticModelOverride, policy } = authorizeModelOverride(params);
      let sessionMutationCommitGuard = assertCurrent;
      if (policy) {
        const context = getInProcessGatewayRequestContext(resolveGatewayContext);
        if (!context) {
          throw new Error("Plugin model override requires a live Gateway binding.");
        }
        const cfg = context.getRuntimeConfig();
        sessionMutationCommitGuard = () => {
          assertCurrent?.();
          runtimeLifetime?.throwIfAborted();
          if (
            getInProcessGatewayRequestContext(resolveGatewayContext) !== context ||
            context.getRuntimeConfig() !== cfg
          ) {
            throw new Error(
              "Plugin model override configuration changed before admission. Retry the run.",
            );
          }
        };
        const [modelRefs, agentScope, metadata] = await Promise.all([
          import("../agents/command/model-ref.js"),
          import("../agents/agent-scope.js"),
          import("../plugins/plugin-metadata-snapshot.js"),
        ]);
        sessionMutationCommitGuard();
        const model = expectDefined(params.model, "authorized model override");
        const agentId = agentScope.resolveSessionAgentId({
          config: cfg,
          sessionKey: params.sessionKey,
        });
        const manifestPlugins =
          cfg.plugins?.enabled === false
            ? []
            : await metadata.resolvePluginMetadataSnapshotAsync({
                config: cfg,
                env: process.env,
                workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
              });
        sessionMutationCommitGuard();
        const selection = params.provider
          ? modelRefs.normalizeAgentCommandModelRef(cfg, params.provider, model, {
              manifestPlugins,
            })
          : modelRefs.parseAgentCommandModelRef(cfg, agentId, model, "", { manifestPlugins });
        if (!selection) {
          throw new Error("Invalid model override.");
        }
        const authProfileId = params.provider ? undefined : splitTrailingAuthProfile(model).profile;
        assertPluginSubagentModelAllowed(policy, selection, pluginId, authProfileId);
        // The command owns parsing. Replacing its input with this result would
        // apply non-idempotent provider aliases again; retain the authorized syntax.
      }
      const payload = await dispatchGatewayMethodInProcess<{
        runId?: string;
        sessionKey?: string;
        runtime?: unknown;
      }>(
        "agent",
        {
          sessionKey: params.sessionKey,
          message: params.message,
          deliver: params.deliver ?? false,
          ...(allowOverride && params.provider && { provider: params.provider }),
          ...(allowOverride && params.model && { model: params.model }),
          ...(params.extraSystemPrompt && { extraSystemPrompt: params.extraSystemPrompt }),
          ...(params.promptMode === "minimal" && { promptMode: params.promptMode }),
          ...(params.lane && { lane: params.lane }),
          ...(params.cwd && { cwd: params.cwd }),
          ...(params.lightContext === true && { bootstrapContextMode: "lightweight" }),
          // The Gateway agent schema requires a nonempty idempotency key.
          idempotencyKey: params.idempotencyKey || randomUUID(),
        },
        {
          allowSyntheticModelOverride,
          sessionMutationCommitGuard,
          agentRunTracking: "plugin_subagent",
          ...(!scope?.client ? { operatorRoleActor: { kind: "system" as const } } : {}),
          ...(pluginId ? { pluginRuntimeOwnerId: pluginId } : {}),
          ...(pluginSubagentRequester ? { pluginSubagentRequester } : {}),
          ...(runtimePluginToolGrant ? { runtimePluginToolGrant } : {}),
          ...(params.disableTools === true ? { pluginSubagentToolsAllow: [] } : {}),
          resolveGatewayContext,
        },
      );
      const runId = payload?.runId;
      if (typeof runId !== "string" || !runId) {
        throw new Error("Gateway agent method returned an invalid runId.");
      }
      const sessionKey = payload?.sessionKey?.trim() || params.sessionKey;
      const runtime = normalizePluginSubagentRunRuntime(payload?.runtime);
      return { runId, sessionKey, ...(runtime ? { runtime } : {}) };
    },
    async getCurrentExecution(request) {
      const params = { ...request };
      runtimeLifetime?.throwIfAborted();
      const scope = getPluginRuntimeGatewayRequestScope();
      const pluginId = normalizeOptionalString(scope?.pluginId);
      if (!pluginId) {
        return null;
      }
      return await withInProcessGatewayRead(
        {
          method: "sessions.get",
          requestParams: { key: params.sessionKey },
          scope,
          resolveGatewayContext,
          callerAuthorityError: "Plugin execution lookup caller authority expired.",
          onMissingSession: () => {
            runtimeLifetime?.throwIfAborted();
            return null;
          },
        },
        async (resolved, assertReadCurrent) => {
          const assertCurrent = () => {
            runtimeLifetime?.throwIfAborted();
            assertReadCurrent();
          };
          const { withReadySessionRows } = await import("./session-row-prepared-read.js");
          const { requireSessionRowProjection } =
            await import("./session-row-projection-access.js");
          const projection = requireSessionRowProjection(resolved.context);
          const requested = resolveRequestedSessionAgentId(
            resolved.context.getRuntimeConfig(),
            params.sessionKey,
            undefined,
            "read",
          );
          if (!requested.ok) {
            throw new Error(requested.error.message);
          }
          const query = { key: params.sessionKey, agentId: requested.agentId };
          const selected = await withReadySessionRows(
            projection,
            () => [query],
            (read) => {
              assertCurrent();
              const row = read.describe(query);
              const policyConfig = read.state.policyConfig;
              const boundaryFilter = hasOperatorBoundary(resolved.client, policyConfig)
                ? createSessionListEntryFilter({
                    client: resolved.client,
                    cfg: policyConfig,
                    membership: row?.membership,
                  })
                : undefined;
              return row && boundaryFilter?.(row.key, row.entry) !== false ? row : undefined;
            },
          );
          if (
            selected?.entry.pluginOwnerId !== pluginId ||
            !matchesSessionGeneration({ ...params, exact: "transcript" }, selected.entry)
          ) {
            return null;
          }
          const { getLatestSubagentRunByChildSessionKey } =
            await import("../agents/subagents/registry/subagent-registry-read.js");
          assertCurrent();
          const current = await getLatestSubagentRunByChildSessionKey(
            selected.key,
            selected.agentId,
            params,
          );
          return await withReadySessionRows(
            projection,
            () => [query],
            (read) => {
              assertCurrent();
              const row = read.describe(query, selected);
              const policyConfig = read.state.policyConfig;
              const boundaryFilter = hasOperatorBoundary(resolved.client, policyConfig)
                ? createSessionListEntryFilter({
                    client: resolved.client,
                    cfg: policyConfig,
                    membership: row?.membership,
                  })
                : undefined;
              if (
                row?.entry.pluginOwnerId !== pluginId ||
                !matchesSessionGeneration({ ...params, exact: "transcript" }, row.entry) ||
                boundaryFilter?.(row.key, row.entry) === false
              ) {
                return null;
              }
              return current ? { runId: current.runId, generation: current.generation ?? 0 } : null;
            },
          );
        },
      );
    },
    async waitForRun(params) {
      const payload = await dispatchGatewayMethodInProcess<AgentWaitResult>(
        "agent.wait",
        {
          runId: params.runId,
          ...(params.timeoutMs != null && { timeoutMs: params.timeoutMs }),
        },
        {
          resolveGatewayContext,
          pluginRuntimeOwnerId: getPluginRuntimeGatewayRequestScope()?.pluginId,
        },
      );
      const { status: waitStatus, error, ...metadata } = payload;
      const status =
        waitStatus === "error" && error?.trim().toLowerCase() === "completed" ? "ok" : waitStatus;
      return {
        ...metadata,
        status,
        ...(status !== "ok" && error ? { error } : {}),
      };
    },
    getSessionMessages,
    async deleteSession(params) {
      const scope = getPluginRuntimeGatewayRequestScope();
      const pluginId = normalizeOptionalString(scope?.pluginId);
      const pluginOwnedCleanupOptions = pluginId
        ? {
            pluginRuntimeOwnerId: pluginId,
            ...(!hasGatewayAdminScope(scope?.client)
              ? {
                  forceSyntheticClient: true,
                  syntheticScopes: [ADMIN_SCOPE],
                }
              : {}),
          }
        : undefined;
      await dispatchGatewayMethodInProcess(
        "sessions.delete",
        {
          key: params.sessionKey,
          deleteTranscript: params.deleteTranscript ?? true,
        },
        {
          ...pluginOwnedCleanupOptions,
          resolveGatewayContext,
          ...(!scope?.client && canTrustedOfficialPluginRequestScopes(scope ?? {})
            ? { operatorRoleActor: { kind: "system" as const } }
            : {}),
        },
      );
    },
  };
  if (resolveGatewayContext) {
    bindGatewayContextResolver(subagentRuntime, resolveGatewayContext);
  }
  return subagentRuntime;
}
