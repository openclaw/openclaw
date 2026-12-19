import { asFiniteNumber } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { normalizeModelRef } from "../../agents/model-selection-normalize.js";
import { makeZeroUsageSnapshot } from "../../agents/usage.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Api, Message } from "../../llm/types.js";
import { getChildLogger } from "../../logging.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { modelKey } from "../../shared/model-key.js";
import {
  createLlmCompleteError as completionError,
  isLlmOperatorAuthorizationError,
} from "./runtime-llm-error.js";
import {
  assertSupportedExecutionMode,
  isIsolatedAgentRuntimeRequest,
  runIsolatedAgentRuntimeCompletion,
} from "./runtime-llm-isolated.js";
import { withLlmRuntimeLifecycleErrors } from "./runtime-llm-lifecycle-error.js";
import { bindLlmOperatorAuthority } from "./runtime-llm-operator-authority.js";
import type { LlmCompleteParams, LlmCompleteResult } from "./runtime-llm.types.js";
import { writeRuntimeLog } from "./runtime-logging.js";
import {
  assertAllowedAuthProfileOverride,
  assertAllowedCompletionModel,
  assertAllowedModelOverride,
  resolveAllowAgentIdOverride,
  resolveAuthorityModelPolicy,
  resolvePluginLlmPolicy,
  resolvePluginPolicyId,
  resolveRequestedRuntimeAgentId,
  resolveTrustedCaller,
  resolveInvocationAuthority,
  type RuntimeLlmAuthority,
} from "./runtime-model-policy.js";
import { finalizePluginModelUsage } from "./runtime-model-usage.js";
import type { RuntimeLogger } from "./types-core.js";

export type { RuntimeLlmAuthority } from "./runtime-model-policy.js";

export type CreateRuntimeLlmOptions = {
  getConfig?: () => OpenClawConfig | undefined;
  authority?: RuntimeLlmAuthority;
};

const defaultLogger = getChildLogger({ capability: "runtime.llm" });

const logger: RuntimeLogger = {
  debug: (message, meta) => writeRuntimeLog(defaultLogger, "debug", message, meta),
  info: (message, meta) => writeRuntimeLog(defaultLogger, "info", message, meta),
  warn: (message, meta) => writeRuntimeLog(defaultLogger, "warn", message, meta),
  error: (message, meta) => writeRuntimeLog(defaultLogger, "error", message, meta),
};

function resolveRuntimeConfig(options: CreateRuntimeLlmOptions): OpenClawConfig {
  const cfg = options.getConfig?.();
  if (!cfg) {
    throw new Error("Plugin LLM completion requires an injected runtime config scope.");
  }
  return cfg;
}

async function resolveAgentId(params: {
  request: LlmCompleteParams;
  cfg: OpenClawConfig;
  authority?: RuntimeLlmAuthority;
  allowAgentIdOverride: boolean;
  defaultAgentId?: string;
}): Promise<string> {
  const agentId = resolveRequestedRuntimeAgentId({
    agentId: params.request.agentId,
    defaultAgentId: params.defaultAgentId,
    authority: params.authority,
    allowAgentIdOverride: params.allowAgentIdOverride,
  });
  if (agentId) {
    return agentId;
  }
  const { resolveAmbientOwnerAgentId } = await import("../../agents/agent-scope.js");
  return resolveAmbientOwnerAgentId(params.cfg);
}

function buildSystemPrompt(params: LlmCompleteParams): string | undefined {
  const segments = [
    normalizeOptionalString(params.systemPrompt),
    ...params.messages
      .filter((message) => message.role === "system")
      .map((message) => normalizeOptionalString(message.content)),
  ].filter((segment): segment is string => Boolean(segment));
  return segments.length > 0 ? segments.join("\n\n") : undefined;
}

function buildMessages(params: {
  request: LlmCompleteParams;
  provider: string;
  model: string;
  api: Api;
}): Message[] {
  const now = Date.now();
  return params.request.messages
    .filter((message) => message.role !== "system")
    .map((message) =>
      message.role === "user"
        ? { role: "user" as const, content: message.content, timestamp: now }
        : {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: message.content }],
            api: params.api,
            provider: params.provider,
            model: params.model,
            usage: makeZeroUsageSnapshot(),
            stopReason: "stop" as const,
            timestamp: now,
          },
    );
}

export async function finalizePluginLlmCompletion(params: {
  cfg: OpenClawConfig;
  assertCurrent: () => void;
  hostPluginId?: string;
  suppressUsage?: boolean;
  rawUsage: unknown;
  result: Omit<LlmCompleteResult, "usage">;
}): Promise<LlmCompleteResult> {
  const usage = await finalizePluginModelUsage({
    cfg: params.cfg,
    assertCurrent: params.assertCurrent,
    hostPluginId: params.hostPluginId,
    suppressUsage: params.suppressUsage,
    rawUsage: params.rawUsage,
    estimate: params.result.execution.mode === "direct-provider" ? "direct" : "aggregate",
    target: {
      provider: params.result.provider,
      model: params.result.model,
      agentId: params.result.agentId,
      sessionKey: params.result.audit.sessionKey,
    },
    onUsage: (recordedUsage) =>
      logger.info("plugin llm completion", {
        caller: params.result.audit.caller,
        purpose: params.result.audit.purpose,
        sessionKey: params.result.audit.sessionKey,
        agentId: params.result.agentId,
        provider: params.result.provider,
        model: params.result.model,
        executionMode: params.result.execution.mode,
        executionOwner: params.result.execution.owner,
        usage: recordedUsage,
      }),
  });
  params.assertCurrent();
  return { ...params.result, usage };
}

export function createRuntimeLlm(options: CreateRuntimeLlmOptions = {}): {
  complete: ReturnType<typeof bindLlmOperatorAuthority>;
} {
  const llm = {
    complete: bindLlmOperatorAuthority(options.authority?.caller, async (params, source) => {
      const authority = resolveInvocationAuthority(options.authority, source.agentBinding);
      const caller = resolveTrustedCaller(authority);
      if (authority?.allowComplete === false) {
        const reason = authority.denyReason ?? "capability denied";
        logger.warn("plugin llm completion denied", {
          caller,
          purpose: params.purpose,
          reason,
        });
        throw completionError(
          "LLM_COMPLETION_NOT_AUTHORIZED",
          `Plugin LLM completion denied: ${reason}`,
        );
      }
      assertSupportedExecutionMode(params);
      const { operatorAuthority, signal: requestSignal, assertCurrent } = source;
      assertCurrent();

      const [simpleCompletionRuntime, { completeWithAuthProfileFailover }, cfg] = await Promise.all(
        [
          import("../../agents/simple-completion-runtime.js"),
          import("../../agents/simple-completion-profile-failover.js"),
          Promise.resolve(source.nativeSearch?.config ?? resolveRuntimeConfig(options)),
        ],
      );
      const {
        acquireSimpleCompletionModelForAgent,
        completeWithPreparedSimpleCompletionModel,
        resolveSimpleCompletionSelectionForAgent,
      } = simpleCompletionRuntime;
      const pluginPolicyId = resolvePluginPolicyId(authority, caller);
      const pluginPolicy = resolvePluginLlmPolicy(cfg, pluginPolicyId);
      const authorityPolicy = resolveAuthorityModelPolicy(authority);
      const preferredProfile = normalizeOptionalString(authority?.preferredProfile);
      const audit = {
        caller,
        ...(params.purpose ? { purpose: params.purpose } : {}),
        ...(authority?.sessionKey ? { sessionKey: authority.sessionKey } : {}),
      };
      const agentId = await resolveAgentId({
        request: params,
        cfg,
        defaultAgentId:
          source.agentBinding?.kind === "foreground" ? source.agentBinding.agentId : undefined,
        authority,
        allowAgentIdOverride: resolveAllowAgentIdOverride({
          authority,
          authorityPolicy,
          pluginPolicy,
        }),
      });
      const requestedModel = normalizeOptionalString(params.model);
      const useUtilityModel = params.useUtilityModel === true;
      if (requestedModel && useUtilityModel) {
        throw new TypeError("Plugin LLM completion cannot combine model and useUtilityModel.");
      }
      const requestedModelProfile = requestedModel
        ? normalizeOptionalString(splitTrailingAuthProfile(requestedModel).profile)
        : undefined;
      const isolatedRequest = isIsolatedAgentRuntimeRequest(params);
      const assertCompletionModelAllowed = (selection: { provider: string; modelId: string }) => {
        const normalizedSelection = normalizeModelRef(selection.provider, selection.modelId);
        assertCurrent();
        source.assertModelAllowed(normalizedSelection);
        const resolvedModelRef = modelKey(normalizedSelection.provider, normalizedSelection.model);
        assertAllowedCompletionModel({
          resolvedModelRef,
          pluginPolicyId,
          authorityPolicy,
          pluginPolicy,
        });
        if (requestedModel) {
          assertAllowedModelOverride({
            resolvedModelRef,
            pluginPolicyId,
            authorityPolicy,
            pluginPolicy,
          });
        }
      };
      const resolveAuthorizedSelection = () => {
        const selection = resolveSimpleCompletionSelectionForAgent({
          cfg,
          agentId,
          modelRef: requestedModel,
          useUtilityModel,
        });
        if (!selection) {
          throw completionError(
            "LLM_COMPLETION_FAILED",
            `No model configured for agent ${agentId}.`,
          );
        }
        assertCompletionModelAllowed(selection);
        return selection;
      };
      if (isolatedRequest) {
        const executionProfile = normalizeOptionalString(params.execution.authProfileId);
        let conversationSelection:
          | { provider: string; modelId: string; profileId?: string; runtime: string }
          | undefined;
        if (source.nativeSearch) {
          const binding = source.agentBinding;
          if (
            !binding ||
            requestedModel ||
            useUtilityModel ||
            executionProfile ||
            agentId !== binding.agentId
          ) {
            throw completionError(
              "LLM_ISOLATED_INPUT_REJECTED",
              "Native search uses the conversation's selected agent, model, runtime, and account.",
            );
          }
          const [
            { resolveSessionSelectedModelRefAsync },
            { resolveEffectiveAgentRuntime },
            { resolveSessionAuthProfilePreference },
          ] = await Promise.all([
            import("../../gateway/session-utils-model-selection.js"),
            import("../../agents/thinking-runtime.js"),
            import("../../agents/auth-profiles/selection-preference.js"),
          ]);
          const selected = await resolveSessionSelectedModelRefAsync({
            cfg,
            agentId,
            sessionKey: binding.sessionKey,
            source: source.nativeSearch.modelSource,
            assertCurrent,
          });
          if (!selected) {
            throw completionError(
              "LLM_COMPLETION_FAILED",
              `No model configured for agent ${agentId}.`,
            );
          }
          assertCompletionModelAllowed({ provider: selected.provider, modelId: selected.model });
          const entry = source.nativeSearch.modelSource.entry;
          conversationSelection = {
            provider: selected.provider,
            modelId: selected.model,
            runtime: resolveEffectiveAgentRuntime({
              cfg,
              agentId,
              sessionKey: binding.sessionKey,
              sessionEntry: entry,
              provider: selected.provider,
              modelId: selected.model,
            }),
            profileId: resolveSessionAuthProfilePreference({
              cfg,
              agentId,
              provider: selected.provider,
              modelId: selected.model,
              sessionProfileId: entry?.authProfileOverride,
              sessionProfileSource: entry?.authProfileOverrideSource,
            })?.profileId,
          };
        }
        const selection = conversationSelection ?? resolveAuthorizedSelection();
        if (
          executionProfile &&
          requestedModelProfile &&
          executionProfile !== requestedModelProfile
        ) {
          throw completionError(
            "LLM_ISOLATED_INPUT_REJECTED",
            "Isolated completion received conflicting auth profiles in model and execution.authProfileId.",
          );
        }
        assertAllowedAuthProfileOverride({
          authProfileId: executionProfile ?? requestedModelProfile,
          authorityPolicy,
          pluginPolicy,
        });
        const result = await runIsolatedAgentRuntimeCompletion({
          request: requestSignal === params.signal ? params : { ...params, signal: requestSignal },
          cfg,
          agentId,
          provider: selection.provider,
          model: selection.modelId,
          assertFallbackAllowed:
            requestedModel || useUtilityModel ? undefined : assertCompletionModelAllowed,
          agentHarnessRuntimeOverride: conversationSelection?.runtime,
          authProfileId: conversationSelection
            ? conversationSelection.profileId
            : (executionProfile ??
              requestedModelProfile ??
              preferredProfile ??
              normalizeOptionalString(selection.profileId)),
          operatorAuthority,
          assertCurrent,
        });
        return finalizePluginLlmCompletion({
          cfg,
          assertCurrent,
          hostPluginId: pluginPolicyId,
          rawUsage: result.usage,
          result: {
            text: result.text,
            ...(result.webSearchResults !== undefined
              ? { webSearchResults: result.webSearchResults }
              : {}),
            provider: result.provider,
            model: result.model,
            agentId,
            execution: { mode: params.execution.mode, owner: result.owner },
            audit,
          },
        });
      }
      if (!useUtilityModel) {
        resolveAuthorizedSelection();
      }

      const callerResult = createDeferredCore<LlmCompleteResult>();
      const reject = (error: unknown, assertAuthorized: () => void) => {
        try {
          if (!isLlmOperatorAuthorizationError(error)) {
            assertAuthorized();
          }
          callerResult.reject(error);
        } catch (authorizationError) {
          callerResult.reject(authorizationError);
        }
      };
      const trackOwner = captureAsyncWorkTracker();
      void trackOwner(async () => {
        assertCurrent();
        let preparedLogicalModel: ModelRef | undefined;
        const preparationParams: Parameters<typeof acquireSimpleCompletionModelForAgent>[0] = {
          cfg,
          agentId,
          modelRef: params.model,
          preferredProfile,
          profileFailover: true,
          ...(requestedModelProfile ? { bindAuthOwner: true } : {}),
          allowBundledStaticCatalogFallback: true,
          allowMissingApiKeyModes: ["aws-sdk"],
          skipAgentDiscovery: true,
          signal: requestSignal,
          modelResolver: operatorAuthority
            ? async (...args) => {
                const { resolveModelAsync } =
                  await import("../../agents/embedded-agent-runner/model.js");
                assertCurrent();
                const resolved = await resolveModelAsync(...args);
                if (resolved.model) {
                  preparedLogicalModel = resolved.logicalRef;
                  source.assertModelAllowed(preparedLogicalModel);
                }
                return resolved;
              }
            : undefined,
        };
        const preparation = await acquireSimpleCompletionModelForAgent({
          ...preparationParams,
          ...(useUtilityModel
            ? { useUtilityModel, assertSelectionAllowed: assertCompletionModelAllowed }
            : {}),
        });

        if ("error" in preparation) {
          throw new Error(`Plugin LLM completion failed: ${preparation.error}`);
        }
        await using prepared = preparation;
        assertCurrent();
        let assertPreparedCurrent = assertCurrent;

        const work = new AsyncWorkScope();
        try {
          callerResult.resolve(
            await work.track(async () => {
              const result = await completeWithAuthProfileFailover({
                prepared,
                cfg,
                agentDir: prepared.selection.agentDir,
                signal: requestSignal,
                assertCurrent: () => assertPreparedCurrent(),
                warn: (message) => logger.warn(message),
                complete: async (current) => {
                  const modelExecution = source.bindModelExecution(
                    preparedLogicalModel ?? {
                      provider: prepared.selection.provider,
                      model: prepared.selection.modelId,
                    },
                  );
                  const modelSignal = modelExecution
                    ? requestSignal
                      ? AbortSignal.any([requestSignal, modelExecution.signal])
                      : modelExecution.signal
                    : requestSignal;
                  assertPreparedCurrent = () => {
                    assertCurrent();
                    modelExecution?.assertCurrent();
                  };
                  assertPreparedCurrent();

                  if (params.requiredAuthMode && current.auth.mode !== params.requiredAuthMode) {
                    throw completionError(
                      "LLM_COMPLETION_NOT_AUTHORIZED",
                      "Plugin LLM completion selected a credential with the wrong authentication mode.",
                    );
                  }
                  if (requestedModelProfile && current.auth.profileId !== requestedModelProfile) {
                    throw completionError(
                      "LLM_COMPLETION_NOT_AUTHORIZED",
                      "Plugin LLM completion selected a different authentication profile.",
                    );
                  }

                  const context = {
                    systemPrompt: buildSystemPrompt(params),
                    messages: buildMessages({
                      request: params,
                      provider: current.model.provider,
                      model: current.model.id,
                      api: current.model.api,
                    }),
                  };

                  const completion = await completeWithPreparedSimpleCompletionModel({
                    assertCurrent: assertPreparedCurrent,
                    model: current.model,
                    auth: current.auth,
                    cfg,
                    context,
                    options: {
                      maxTokens: asFiniteNumber(params.maxTokens),
                      temperature: asFiniteNumber(params.temperature),
                      ...(params.responseFormat !== undefined
                        ? { responseFormat: params.responseFormat }
                        : {}),
                      ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
                      signal: modelSignal,
                    },
                  });
                  assertPreparedCurrent();

                  return completion;
                },
              });

              const text = result.content
                .filter((c): c is { type: "text"; text: string } => c.type === "text")
                .map((c) => c.text)
                .join("");
              return finalizePluginLlmCompletion({
                cfg,
                assertCurrent: assertPreparedCurrent,
                hostPluginId: pluginPolicyId,
                suppressUsage:
                  !text.trim() || !["stop", "length", "toolUse"].includes(result.stopReason),
                rawUsage: result.usage,
                result: {
                  text,
                  provider: prepared.selection.provider,
                  model: prepared.selection.modelId,
                  responseModel: result.responseModel,
                  stopReason: result.stopReason,
                  agentId,
                  execution: {
                    mode: "direct-provider",
                    owner: { kind: "provider", id: prepared.selection.provider },
                  },
                  audit,
                },
              });
            }),
          );
        } catch (error) {
          reject(error, assertPreparedCurrent);
        } finally {
          await work.drain();
        }
      }).catch((error: unknown) => {
        reject(error, assertCurrent);
      });
      return await callerResult.promise;
    }),
  };
  return { complete: withLlmRuntimeLifecycleErrors(llm.complete) };
}
