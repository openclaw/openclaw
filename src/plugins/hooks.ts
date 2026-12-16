import { createHash, randomUUID } from "node:crypto";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { createToolPolicyMatcher } from "../agents/tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  expandToolGroups,
  normalizeToolList,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "../agents/tool-policy.js";
import type { ExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import { recordRuntimeActionDecision } from "../audit/runtime-action-decision.js";
import { finalizeGroupThreadToolReply } from "../auto-reply/group-thread-context.js";
import { formatHookErrorForLog } from "../hooks/fire-and-forget.js";
import { formatErrorMessage } from "../infra/errors.js";
import { concatOptionalTextSegments } from "../shared/text/join-segments.js";
import type { PluginHookToolRoute } from "./hook-agent-context.types.js";
import { projectAgentEndEvent, withAgentRunId } from "./hook-agent-observations.js";
import { mergeBeforeAgentFinalize } from "./hook-before-agent-finalize.js";
import { createChannelIngressHookRunner } from "./hook-channel-ingress.js";
import { readClaimingHookAdmission } from "./hook-claim-admission.js";
import { isHookContextEligible } from "./hook-context-eligibility.js";
import {
  type GateHookResult,
  type InputGateDecision,
  isHookDecision,
} from "./hook-decision-types.js";
import { HookFailureClosedError, resolveHookFailurePolicy } from "./hook-failure-policy.js";
import { HOOK_REPLACED, HookDispatchSelection } from "./hook-dispatch-replacement.js";
import {
  cloneHookIsolationValue,
  clonePromptHookEvent,
  HookIsolationError,
} from "./hook-isolation.js";
import { createModelHookBindings } from "./hook-model.js";
import { createPluginSystemContextLimiter, mergeAgentTurnPrepare } from "./hook-prompt-context.js";
import { getHooksForName, getHooksForNameAndPlugin } from "./hook-registration-select.js";
import type { GlobalHookRunnerRegistry } from "./hook-registry.types.js";
import { acceptPluginReplyPayload, toPluginReplyPayload } from "./hook-reply-payload.js";
import { projectHookRequesterDevice } from "./hook-requester-device.js";
import type {
  BeforeAgentFinalizeResultWithRetryCandidates,
  HookFailurePolicy,
  HookRunnerOptions,
  HookContext,
  HookEvent,
  HookResult,
  ModifyingHookPolicy,
  VoidHookContextProjection,
  VoidHookRunOptions,
} from "./hook-runner-types.js";
import { withHookTimeout } from "./hook-timeout.js";
import { projectHookTurnTaint } from "./hook-turn-taint.js";
import { PLUGIN_HOOK_METADATA } from "./hook-types.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeDispatchContext,
  PluginHookBeforeDispatchEvent,
  PluginHookBeforeDispatchResult,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
  PluginHookInboundClaimContext,
  PluginHookInboundClaimEvent,
  PluginHookInboundClaimResult,
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookBeforeAgentRunEvent,
  PluginHookName,
  PluginHookRegistration,
  PluginHookSubagentDeliveryTargetResult,
  PluginHookToolContext,
  PluginHookToolResultPersistContext,
  PluginHookToolResultPersistEvent,
  PluginHookToolResultPersistResult,
  PluginHookToolAuthority,
  PluginHookBeforeMessageWriteEvent,
  PluginHookBeforeMessageWriteResult,
  PluginHookResolveExecEnvContext,
  PluginHookResolveExecEnvEvent,
} from "./hook-types.js";
import { getPluginValueInstance, runPluginCleanup } from "./plugin-instance-scope.js";
import {
  KNOWLEDGE_INDEX_REGISTRATION_ID,
  PROJECT_MEMORY_BUDGET_MS,
  ProjectMemoryBudget,
} from "./project-memory-budget.js";
import {
  type PluginSubagentRequesterContext,
  withPluginSubagentRequesterContext,
} from "./runtime/subagent-requester-context.js";
import { projectSessionEndTranscriptContext } from "./session-end-transcript.js";
import { buildPluginToolMetadataKey } from "./tool-metadata.js";
export type { VoidHookRunOptions } from "./hook-runner-types.js";
export { getToolHookMatcherScope } from "./hook-registration-select.js";

const DEFAULT_VOID_HOOK_TIMEOUT_MS_BY_HOOK: Partial<Record<PluginHookName, number>> =
  Object.fromEntries(
    Object.entries(PLUGIN_HOOK_METADATA).map(([name, metadata]) => [name, metadata.voidTimeoutMs]),
  );
const DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK: Partial<Record<PluginHookName, number>> =
  Object.fromEntries(
    Object.entries(PLUGIN_HOOK_METADATA).map(([name, metadata]) => [
      name,
      metadata.modifyingTimeoutMs,
    ]),
  );

type ClaimingHookName = {
  [K in PluginHookName]: [HookResult<K>] extends [never]
    ? never
    : HookResult<K> extends { handled: boolean }
      ? K
      : never;
}[PluginHookName];

type PluginTargetedInboundClaimOutcome =
  | {
      status: "handled";
      result: PluginHookInboundClaimResult;
    }
  | {
      status: "missing_plugin";
    }
  | {
      status: "no_handler";
    }
  | {
      status: "declined";
    }
  | {
      status: "error";
      error: string;
    };

type SyncHookName = "tool_result_persist" | "before_message_write";
type SyncHookMessage = PluginHookToolResultPersistEvent["message"];
type SyncMessageHookStepResult = { message?: SyncHookMessage; block?: true };

export function createHookRunner(
  registry: GlobalHookRunnerRegistry,
  options: HookRunnerOptions = {},
) {
  const logger = options.logger;
  const catchErrors = options.catchErrors ?? true;
  const failurePolicyByHook = {
    before_agent_run: "fail-closed",
    before_channel_ingress: "fail-closed",
    before_model_request: "fail-closed",
    ...options.failurePolicyByHook,
  } satisfies Partial<Record<PluginHookName, HookFailurePolicy>>;
  const voidHookTimeoutMsByHook = {
    ...DEFAULT_VOID_HOOK_TIMEOUT_MS_BY_HOOK,
    ...options.voidHookTimeoutMsByHook,
  };
  const modifyingHookTimeoutMsByHook = {
    ...DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK,
    ...options.modifyingHookTimeoutMsByHook,
  };
  const runtimeDecisionScopeId = randomUUID();
  let runtimeDecisionOrdinal = 0;
  const limitSystemContext = createPluginSystemContextLimiter(logger);

  // The registrar folds operator config into hook.failurePolicy and leaves it
  // unset when nothing is configured, so the Gateway default still applies.
  const isFailClosed = (
    hookName: PluginHookName,
    hook?: { failurePolicy?: HookFailurePolicy },
  ): boolean =>
    resolveHookFailurePolicy({
      hookName,
      registrationPolicy: hook?.failurePolicy,
      defaultPolicy: failurePolicyByHook[hookName],
    }) === "fail-closed";

  const shouldCatchHookErrors = (
    hookName: PluginHookName,
    hook?: { failurePolicy?: HookFailurePolicy },
  ): boolean => catchErrors && !isFailClosed(hookName, hook);

  // Fail-closed registrations surface a typed error so guarded callers can deny
  // the operation instead of letting the unguarded payload through. Strict mode
  // (catchErrors: false) rethrows fail-open errors as plain errors.
  const toUncaughtHookError = (
    hookName: PluginHookName,
    hook: { pluginId: string; failurePolicy?: HookFailurePolicy },
    msg: string,
    cause: unknown,
  ): Error => {
    if (!isFailClosed(hookName, hook)) {
      return new Error(msg, { cause });
    }
    if (catchErrors) {
      // The caller turns this into a denial; keep the failure visible to operators.
      logger?.error(`${msg} (failing closed)`);
    }
    return new HookFailureClosedError({ hookName, pluginId: hook.pluginId, message: msg, cause });
  };

  const recordBeforeToolCallDecision = (params: {
    event: PluginHookBeforeToolCallEvent;
    hook: PluginHookRegistration<"before_tool_call">;
    token?: ExecutionIdentityAdmissionToken;
    result?: PluginHookBeforeToolCallResult;
    failOpen?: boolean;
    receiptAuthority?: () => void;
  }): void => {
    if (!params.receiptAuthority) {
      return;
    }
    try {
      params.receiptAuthority();
    } catch {
      return;
    }
    const failed = params.failOpen !== undefined;
    const blocked = params.result?.block === true || params.failOpen === false;
    recordRuntimeActionDecision({
      token: params.token,
      family: "plugin",
      operation: "before_tool_call",
      outcome: blocked ? "denied" : params.failOpen ? "unknown" : "allowed",
      coverageState: blocked || !failed ? "enforced" : "unknown",
      reasonCode: failed
        ? params.failOpen
          ? "plugin_hook_failed_open"
          : "plugin_hook_failed_closed"
        : blocked
          ? "plugin_hook_blocked"
          : params.result?.requireApproval
            ? "plugin_hook_approval_required"
            : "plugin_hook_allowed",
      owner: "plugin-hook",
      decisionBoundary: "plugin.before-tool-call",
      policyRefs: ["plugin-hook:before-tool-call"],
      summary: failed
        ? params.failOpen
          ? "A plugin hook failed open, so its policy outcome is unknown."
          : "A plugin hook failed closed before tool execution."
        : blocked
          ? "A registered plugin hook denied tool execution."
          : params.result?.requireApproval
            ? "A registered plugin hook required a separate owner-native approval decision."
            : "A registered plugin hook allowed tool execution to continue.",
      missingEvidence: params.failOpen ? ["plugin.hook_decision"] : [],
      remediation: params.failOpen
        ? [
            {
              code: "repair_plugin_hook",
              text: "Inspect the registered plugin hook failure before relying on this action.",
            },
          ]
        : [],
      discriminator: JSON.stringify([
        params.hook.pluginId,
        params.hook.registrationId ?? null,
        params.event.toolCallId ?? null,
        ++runtimeDecisionOrdinal,
        params.event.toolName,
        runtimeDecisionScopeId,
      ]),
    });
  };

  const stickyTrue = (prev?: boolean, next?: boolean): true | undefined =>
    prev === true || next === true ? true : undefined;

  // Hook list overrides restrict what the run may use, so a malformed list closes it.
  const normalizeHookList = (value: unknown): string[] | undefined => {
    if (value === undefined) {
      return undefined;
    }
    return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : [];
  };

  const readHookToolsAllowRestrictions = (value: unknown): string[][] => {
    const normalized = normalizeHookList(value);
    if (normalized === undefined) {
      return [];
    }
    const attached = Array.isArray(value) ? readToolAllowlistIntersection(value) : undefined;
    return attached
      ? attached.map((restriction) => normalizeHookList(restriction) ?? [])
      : [normalized];
  };

  const intersectToolsAllow = (left: string[] | undefined, right: string[]): string[] => {
    if (left === undefined) {
      return right;
    }
    if (left.length === 0 || right.length === 0) {
      return [];
    }
    const normalizedLeft = normalizeToolList(expandToolGroups(left));
    const normalizedRight = normalizeToolList(expandToolGroups(right));
    if (normalizedLeft.includes("*")) {
      return normalizedRight;
    }
    if (normalizedRight.includes("*")) {
      return normalizedLeft;
    }
    const matchesLeft = createToolPolicyMatcher({ allow: normalizedLeft });
    const matchesRight = createToolPolicyMatcher({ allow: normalizedRight });
    return [...new Set(normalizeToolList([...normalizedLeft, ...normalizedRight]))].filter(
      (name) => matchesLeft(name) && matchesRight(name),
    );
  };

  const mergeBeforePromptBuild = (
    acc: PluginHookBeforePromptBuildResult | undefined,
    next: PluginHookBeforePromptBuildResult,
    pluginId: string,
    ctx: PluginHookAgentContext,
  ): PluginHookBeforePromptBuildResult => {
    const { prependSystemContext, appendSystemContext } = limitSystemContext(next, pluginId, ctx);
    const toolRestrictions = [
      ...readHookToolsAllowRestrictions(acc?.toolsAllow),
      ...readHookToolsAllowRestrictions(next.toolsAllow),
    ];
    const toolsAllow =
      toolRestrictions.length === 0
        ? undefined
        : attachToolAllowlistIntersection(
            [
              ...(toolRestrictions.reduce<string[] | undefined>(intersectToolsAllow, undefined) ??
                []),
            ],
            toolRestrictions,
          );
    return {
      // Keep the first defined system prompt so higher-priority hooks win.
      systemPrompt: acc?.systemPrompt ?? next.systemPrompt,
      ...mergeAgentTurnPrepare(acc, next),
      ...(toolsAllow !== undefined ? { toolsAllow } : {}),
      prependSystemContext: concatOptionalTextSegments({
        left: acc?.prependSystemContext,
        right: prependSystemContext,
      }),
      appendSystemContext: concatOptionalTextSegments({
        left: acc?.appendSystemContext,
        right: appendSystemContext,
      }),
    };
  };

  const handleHookError = (params: {
    hookName: PluginHookName;
    pluginId: string;
    error: unknown;
    /** Registration-level override; resolved before the Gateway default. */
    failurePolicy?: HookFailurePolicy;
  }): never | void => {
    const msg = `[hooks] ${params.hookName} handler from ${params.pluginId} failed: ${formatHookErrorForLog(params.error)}`;
    if (shouldCatchHookErrors(params.hookName, params)) {
      logger?.error(msg);
      return;
    }
    throw toUncaughtHookError(params.hookName, params, msg, params.error);
  };

  const sanitizeHookError = (error: unknown): string => {
    const raw = formatErrorMessage(error);
    const firstLine = raw.split("\n")[0]?.trim();
    return firstLine || "unknown error";
  };

  const awaitHook = <T>(
    hook: PluginHookRegistration,
    promise: Promise<T>,
    defaultTimeoutMs?: number,
    timeoutOptions?: { unref?: boolean },
  ): Promise<T> => {
    const timeoutMs =
      clampPositiveTimerTimeoutMs(hook.timeoutMs) ?? clampPositiveTimerTimeoutMs(defaultTimeoutMs);
    return timeoutMs ? withHookTimeout(promise, timeoutMs, timeoutOptions) : promise;
  };

  const runSyncMessageHookStep = <K extends SyncHookName>(
    hook: PluginHookRegistration<K>,
    hookName: K,
    event: HookEvent<K> & { message: SyncHookMessage },
    message: SyncHookMessage,
    ctx: HookContext<K>,
  ): SyncMessageHookStepResult | undefined => {
    try {
      const handler = hook.handler as (
        event: HookEvent<K>,
        ctx: HookContext<K>,
      ) => { message?: SyncHookMessage; block?: boolean } | PromiseLike<unknown> | void;
      const result = handler({ ...event, message }, ctx);
      if (isPromiseLike(result)) {
        // Sync-only hooks ignore async results; observe rejections so the global fatal handler cannot crash.
        void Promise.resolve(result).catch(() => undefined);
        const msg =
          `[hooks] ${hookName} handler from ${hook.pluginId} returned a Promise; ` +
          `this hook is synchronous and the result was ignored.`;
        if (!shouldCatchHookErrors(hookName, hook)) {
          throw toUncaughtHookError(
            hookName,
            hook,
            msg,
            new Error("synchronous hook handler returned a Promise"),
          );
        }
        logger?.warn?.(msg);
        return undefined;
      }
      if (!result) {
        return undefined;
      }
      if (hookName === "before_message_write" && result.block) {
        return { block: true };
      }
      const nextMessage = result.message;
      if (!nextMessage) {
        return undefined;
      }
      // Reject non-messages without traversing payloads; the transcript owner validates content.
      if (typeof nextMessage !== "object" || typeof nextMessage.role !== "string") {
        throw new Error("the replacement is not a session message; the original message was kept");
      }
      return { message: nextMessage };
    } catch (err) {
      const msg = `[hooks] ${hookName} handler from ${hook.pluginId} failed: ${String(err)}`;
      if (shouldCatchHookErrors(hookName, hook)) {
        logger?.error(msg);
        return undefined;
      }
      if (err instanceof HookFailureClosedError) {
        throw err;
      }
      throw toUncaughtHookError(hookName, hook, msg, err);
    }
  };

  const runSyncMessageHooks = <K extends SyncHookName>(
    hookName: K,
    event: HookEvent<K> & { message: SyncHookMessage },
    ctx: HookContext<K>,
  ): { message: SyncHookMessage; block?: true } | undefined => {
    const hooks = getHooksForName(registry, hookName);
    if (hooks.length === 0) {
      return undefined;
    }

    let current = event.message;
    for (const hook of hooks) {
      const result = runSyncMessageHookStep(hook, hookName, event, current, ctx);
      if (result?.block) {
        return { message: current, block: true };
      }
      if (result?.message) {
        current = result.message;
      }
    }
    return { message: current };
  };

  /**
   * All handlers are executed in parallel for performance.
   */
  async function runVoidHook<K extends PluginHookName>(
    hookName: K,
    event: HookEvent<K>,
    hostCtx: HookContext<K>,
    optionsValue: VoidHookRunOptions = {},
    matcherToolName?: string,
    projectContext?: VoidHookContextProjection<HookContext<K>, K>,
  ): Promise<void> {
    const ctx = projectHookRequesterDevice(hostCtx);
    const hooks = getHooksForName(registry, hookName, undefined, matcherToolName);
    if (hooks.length === 0) {
      return;
    }

    logger?.debug?.(`[hooks] running ${hookName} (${hooks.length} handlers)`);

    const selection = new HookDispatchSelection(hooks, () =>
      getHooksForName(registry, hookName, undefined, matcherToolName),
    );
    const promises = hooks.map(async (hook) => {
      // A handler a reload refused runs once more as its replacement, with context
      // projected for that registration rather than the retired one.
      for (let registration = selection.current(hook); registration;) {
        const current = registration;
        registration = undefined;
        const projected = projectContext?.(current, ctx);
        try {
          const invoke = () =>
            (current.handler as (event: unknown, ctx: unknown) => Promise<void> | void)(
              event,
              projectHookTurnTaint(hookName, projected?.context ?? ctx),
            );
          const handlerPromise =
            hookName === "gateway_stop"
              ? Promise.resolve(runPluginCleanup(current.handler, invoke))
              : selection.invoke(current, invoke);
          const promise = projected ? handlerPromise.finally(projected.dispose) : handlerPromise;
          const outcome = await awaitHook(current, promise, voidHookTimeoutMsByHook[hookName], {
            unref: optionsValue.unrefTimeout ?? true,
          });
          if (outcome === HOOK_REPLACED) {
            registration = selection.current(hook);
          }
        } catch (err) {
          handleHookError({
          hookName,
          pluginId: current.pluginId,
          error: err,
          failurePolicy: hook.failurePolicy,
        });
        } finally {
          projected?.dispose();
        }
      }
    });

    // Strict lifecycle callers settle every handler's bounded outcome before advancing.
    const failures = (await Promise.allSettled(promises)).flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, failures.map(formatErrorMessage).join("; "));
    }
  }

  const bindVoidHook =
    <K extends PluginHookName>(hookName: K) =>
    (event: HookEvent<K>, ctx: HookContext<K>) =>
      runVoidHook(hookName, event, ctx);

  const bindModifyingHook =
    <K extends PluginHookName>(hookName: K, policy: ModifyingHookPolicy<K> = {}) =>
    (event: HookEvent<K>, ctx: HookContext<K>) =>
      runModifyingHook(hookName, event, ctx, policy);

  // Keep the optional handler scope in host arguments, never in the plugin context.
  const bindClaimingHook = <K extends ClaimingHookName>(
    hookName: K,
    stopOnError?: (ctx: HookContext<K>) => boolean,
  ) => (runClaimingHook<K, HookResult<K>>).bind(undefined, hookName, stopOnError);

  /**
   * Handlers are executed sequentially in priority order, and results are merged.
   */
  async function runModifyingHook<K extends PluginHookName>(
    hookName: K,
    event: HookEvent<K>,
    hostCtx: HookContext<K>,
    policy: ModifyingHookPolicy<K> = {},
    matcherToolName?: string,
  ): Promise<HookResult<K> | undefined> {
    const ctx = projectHookRequesterDevice(hostCtx);
    const hooks = getHooksForName(registry, hookName, undefined, matcherToolName);
    const selectedHooks = policy.includeRegistration
      ? hooks.filter(policy.includeRegistration)
      : hooks;
    if (selectedHooks.length === 0) {
      return undefined;
    }

    // Snapshot only after registration/authority filtering. Handlers in this dispatch
    // intentionally share its event, while later dispatches and the caller stay isolated.
    const dispatchEvent =
      (hookName === "before_prompt_build" || hookName === "agent_turn_prepare") &&
      "messages" in event &&
      Array.isArray(event.messages)
        ? clonePromptHookEvent(hookName, { ...event, messages: event.messages })
        : event;

    logger?.debug?.(`[hooks] running ${hookName} (${selectedHooks.length} handlers, sequential)`);

    let result: HookResult<K> | undefined;

    const selection = new HookDispatchSelection(selectedHooks, () => {
      const current = getHooksForName(registry, hookName, undefined, matcherToolName);
      return policy.includeRegistration ? current.filter(policy.includeRegistration) : current;
    });
    for (const hook of selectedHooks) {
      let shouldStop = false;
      // A handler a reload refused runs once more as its replacement, after the
      // same boundary and admission checks as any other handler.
      for (let registration = selection.current(hook); registration;) {
        const current = registration;
        registration = undefined;
        policy.assertHandlerBoundaryActive?.();
        readClaimingHookAdmission(ctx)?.assertCurrent?.();
        try {
          const handlerEvent = policy.eventForHandler
            ? policy.eventForHandler(dispatchEvent, result)
            : policy.isolateEventPerHandler
              ? cloneHookIsolationValue(hookName, dispatchEvent)
              : dispatchEvent;
          const invocation = hookName === "before_prompt_build" ? new AbortController() : undefined;
          const handlerContext = (cacheOnly = false) =>
            invocation
              ? {
                  ...ctx,
                  hookInvocation: Object.freeze({
                    ...(cacheOnly ? { cacheOnly } : {}),
                    signal: invocation.signal,
                    assertActive() {
                      invocation.signal.throwIfAborted();
                    },
                  }),
                }
              : ctx;
          let outcome: HookResult<K> | typeof HOOK_REPLACED | undefined;
          try {
            const invoke = (cacheOnly = false) =>
              selection.invoke(current, () =>
                (current.handler as (event: unknown, ctx: unknown) => Promise<HookResult<K>>)(
                  handlerEvent,
                  projectHookTurnTaint(hookName, handlerContext(cacheOnly)),
                ),
              );
            outcome =
              policy.projectMemoryBudget && current.pluginId === "knowledge"
                ? await policy.projectMemoryBudget.run(async (remainingMs) => {
                    if (!remainingMs) {
                      if (current.registrationId === KNOWLEDGE_INDEX_REGISTRATION_ID) {
                        return await withHookTimeout(invoke(true), 1);
                      }
                      throw new Error(`timed out after ${PROJECT_MEMORY_BUDGET_MS}ms`);
                    }
                    const timeoutMs = Math.min(
                      remainingMs,
                      clampPositiveTimerTimeoutMs(current.timeoutMs) ?? remainingMs,
                    );
                    return await withHookTimeout(invoke(), timeoutMs);
                  })
                : await awaitHook(current, invoke(), modifyingHookTimeoutMsByHook[hookName]);
          } finally {
            // Expiry closes this handler even while its work or a later handler continues.
            invocation?.abort(new Error("prompt hook invocation is no longer active"));
          }
          if (outcome === HOOK_REPLACED) {
            registration = selection.current(hook);
            continue;
          }
          const handlerResult = outcome;

          policy.onHandlerResult?.({ hook: current, result: handlerResult });

          if (handlerResult !== undefined && (handlerResult !== null || policy.mergeNullResults)) {
            if (policy.mergeResults) {
              result = policy.mergeResults(result, handlerResult, current, dispatchEvent);
            } else {
              result = handlerResult;
            }
            if (result && policy.shouldStop?.(result)) {
              const terminalLabel = policy.terminalLabel ? ` ${policy.terminalLabel}` : "";
              const priority = current.priority ?? 0;
              logger?.debug?.(
                `[hooks] ${hookName}${terminalLabel} decided by ${current.pluginId} (priority=${priority}); skipping remaining handlers`,
              );
              shouldStop = true;
            }
          }
        } catch (err) {
          const failOpen = !(err instanceof HookIsolationError) && shouldCatchHookErrors(hookName);
          policy.onHandlerError?.(current, failOpen);
          if (err instanceof HookIsolationError) {
            throw err;
          }
          handleHookError({ hookName, pluginId: current.pluginId, error: err });
        }
        policy.assertHandlerBoundaryActive?.();
        readClaimingHookAdmission(ctx)?.assertCurrent?.();
      }
      if (shouldStop) {
        break;
      }
    }

    return result;
  }

  /**
   * Run a sequential claim hook where the first `{ handled: true }` result wins.
   */
  async function runClaimingHook<K extends PluginHookName, TResult extends { handled: boolean }>(
    hookName: K,
    stopOnError: ((ctx: HookContext<K>) => boolean) | undefined,
    event: HookEvent<K>,
    ctx: HookContext<K>,
    runHandler?: (run: () => Promise<TResult | void>) => Promise<TResult | void>,
  ): Promise<TResult | undefined> {
    const hooks = getHooksForName(registry, hookName, ctx);
    logger?.debug?.(`[hooks] running ${hookName} (${hooks.length} handlers, first-claim wins)`);

    const outcome = await runClaimingHooksList(
      hooks,
      hookName,
      event,
      ctx,
      runHandler,
      stopOnError?.(ctx),
    );
    return outcome.status === "handled" ? outcome.result : undefined;
  }

  async function runClaimingHooksList<
    K extends PluginHookName,
    TResult extends { handled: boolean },
  >(
    hooks: PluginHookRegistration<K>[],
    hookName: K,
    event: HookEvent<K>,
    ctx: HookContext<K>,
    runHandler?: (run: () => Promise<TResult | void>) => Promise<TResult | void>,
    stopOnError = false,
  ): Promise<
    | { status: "handled"; result: TResult }
    | { status: "declined" }
    | { status: "error"; error: string }
  > {
    const admission = readClaimingHookAdmission(ctx);
    const selection = new HookDispatchSelection(hooks, () =>
      getHooksForName(registry, hookName, ctx),
    );
    let firstError: string | undefined;
    for (const hook of hooks) {
      // A handler a reload refused runs once more as its replacement, only after
      // host admission (including binding ownership) is prepared and checked again.
      for (let registration = selection.current(hook); registration;) {
        const current = registration;
        registration = undefined;
        // Host admission failures end dispatch; plugin fail-open policy cannot swallow them.
        if (admission?.prepare) {
          await admission.prepare();
        }
        admission?.assertCurrent?.();
        let handlerResult: TResult | void = undefined;
        let replaced = false;
        try {
          const invokeHandler = async (): Promise<TResult | void> => {
            const reportProgress = "reportProgress" in ctx ? ctx.reportProgress : undefined;
            let handlerActive = true;
            const handlerContext =
              typeof reportProgress === "function"
                ? {
                    ...ctx,
                    reportProgress: (detail?: string) => {
                      if (handlerActive) {
                        reportProgress(detail);
                      }
                    },
                  }
                : ctx;
            try {
              const promise = selection.invoke(current, () =>
                (current.handler as (event: unknown, ctx: unknown) => Promise<TResult | void>)(
                  event,
                  handlerContext,
                ),
              );
              const outcome = await awaitHook(current, promise);
              replaced = outcome === HOOK_REPLACED;
              return outcome === HOOK_REPLACED ? undefined : outcome;
            } finally {
              // Timed-out work can continue while the chain awaits its next handler.
              // Retire progress with the host's await, not the underlying promise.
              handlerActive = false;
            }
          };
          handlerResult = runHandler ? await runHandler(invokeHandler) : await invokeHandler();
        } catch (err) {
          firstError ??= sanitizeHookError(err);
          handleHookError({
          hookName,
          pluginId: current.pluginId,
          error: err,
          failurePolicy: hook.failurePolicy,
        });
          // An invoked ACP handler may already have started work, including after a timeout.
          // Only a decline or a reload refusal before invocation permits another runtime.
          if (stopOnError) {
            throw err;
          }
        }
        if (replaced) {
          registration = selection.current(hook);
          continue;
        }
        admission?.assertCurrent?.();
        if (handlerResult?.handled) {
          return { status: "handled", result: handlerResult };
        }
      }
    }
    return firstError ? { status: "error", error: firstError } : { status: "declined" };
  }

  async function runBeforePromptBuild(
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
    projectMemoryBudget = new ProjectMemoryBudget(),
  ): Promise<PluginHookBeforePromptBuildResult | undefined> {
    return runModifyingHook("before_prompt_build", event, ctx, {
      mergeResults: (acc, next, hook) => mergeBeforePromptBuild(acc, next, hook.pluginId, ctx),
      includeRegistration: (registration) => !registration.requiresToolAuthority,
      projectMemoryBudget,
    });
  }

  /** Runs context enrichment only after the host has finalized the turn's tool surface. */
  async function runAuthorizedPromptBuild(
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
    params: {
      toolAuthorityFingerprint: string;
      activeToolNames: readonly string[];
      pluginToolRoutes?: ReadonlyMap<string, PluginHookToolRoute>;
      assertHostActive: () => void;
      projectMemoryBudget?: ProjectMemoryBudget;
    },
  ): Promise<PluginHookBeforePromptBuildResult | undefined> {
    const sourceFingerprint = params.toolAuthorityFingerprint.trim();
    if (!sourceFingerprint) {
      return undefined;
    }
    const activeToolNameSet = new Set(
      params.activeToolNames.map(normalizeToolPolicyName).filter(Boolean),
    );
    const activeToolNames = Object.freeze([...activeToolNameSet].toSorted());
    const token = { active: true };
    const assertActive = () => {
      if (!token.active) {
        throw new Error("Prompt build ended. Start a new turn to retry.");
      }
      params.assertHostActive();
    };
    const authority: PluginHookToolAuthority = Object.freeze({
      fingerprint: createHash("sha256")
        .update(sourceFingerprint)
        .update("\0")
        .update(activeToolNames.join("\0"))
        .update(
          params.pluginToolRoutes?.size
            ? "\0" +
                JSON.stringify(
                  [...params.pluginToolRoutes].toSorted(([left], [right]) =>
                    left.localeCompare(right, "en"),
                  ),
                )
            : "",
        )
        .digest("hex"),
      allows(toolName: string): boolean {
        assertActive();
        return activeToolNameSet.has(normalizeToolPolicyName(toolName));
      },
      routeForPluginTool(pluginId: string, toolName: string) {
        assertActive();
        const name = normalizeToolPolicyName(toolName);
        const route = activeToolNameSet.has(name)
          ? params.pluginToolRoutes?.get(buildPluginToolMetadataKey(pluginId, name))
          : undefined;
        return typeof route === "object" ? Object.freeze(route) : route;
      },
      list(): readonly string[] {
        assertActive();
        return activeToolNames;
      },
      assertActive,
    });
    try {
      const result = await runModifyingHook(
        "before_prompt_build",
        event,
        { ...ctx, toolAuthority: authority },
        {
          mergeResults: mergeAgentTurnPrepare,
          includeRegistration: (registration) => Boolean(registration.requiresToolAuthority),
          assertHandlerBoundaryActive: assertActive,
          projectMemoryBudget: params.projectMemoryBudget ?? new ProjectMemoryBudget(),
        },
      );
      if (!result) {
        return undefined;
      }
      return {
        ...(result.prependContext ? { prependContext: result.prependContext } : {}),
        ...(result.appendContext ? { appendContext: result.appendContext } : {}),
      };
    } finally {
      token.active = false;
    }
  }

  async function runInboundClaimForPlugin(
    pluginId: string,
    event: PluginHookInboundClaimEvent,
    ctx: PluginHookInboundClaimContext,
  ): Promise<PluginHookInboundClaimResult | undefined> {
    const hooks = getHooksForNameAndPlugin(registry, "inbound_claim", pluginId);
    const outcome = await runClaimingHooksList<"inbound_claim", PluginHookInboundClaimResult>(
      hooks,
      "inbound_claim",
      event,
      ctx,
    );
    return outcome.status === "handled" ? outcome.result : undefined;
  }

  async function runInboundClaimForPluginOutcome(
    pluginId: string,
    event: PluginHookInboundClaimEvent,
    ctx: PluginHookInboundClaimContext,
  ): Promise<PluginTargetedInboundClaimOutcome> {
    const pluginLoaded = registry.plugins.some(
      (plugin) => plugin.id === pluginId && plugin.status === "loaded",
    );
    if (!pluginLoaded) {
      return { status: "missing_plugin" };
    }
    const hooks = getHooksForNameAndPlugin(registry, "inbound_claim", pluginId);
    if (hooks.length === 0) {
      return { status: "no_handler" };
    }
    logger?.debug?.(
      `[hooks] running inbound_claim for ${pluginId} (${hooks.length} handlers, targeted outcome)`,
    );
    return runClaimingHooksList<"inbound_claim", PluginHookInboundClaimResult>(
      hooks,
      "inbound_claim",
      event,
      ctx,
    );
  }

  async function runBeforeDispatch(
    event: PluginHookBeforeDispatchEvent,
    ctx: PluginHookBeforeDispatchContext,
    requester?: PluginSubagentRequesterContext,
  ): Promise<PluginHookBeforeDispatchResult | undefined> {
    const runHandler = requester
      ? (run: () => Promise<PluginHookBeforeDispatchResult | void>) =>
          withPluginSubagentRequesterContext(requester, run)
      : undefined;
    return runClaimingHook<"before_dispatch", PluginHookBeforeDispatchResult>(
      "before_dispatch",
      undefined,
      event,
      ctx,
      runHandler,
    );
  }

  /** After session preparation, the first block wins; void handlers allow inference. */
  async function runBeforeAgentRun(
    event: PluginHookBeforeAgentRunEvent,
    ctx: PluginHookAgentContext,
  ): Promise<GateHookResult<InputGateDecision> | undefined> {
    let winningPluginId: string | undefined;
    const decision = await runModifyingHook("before_agent_run", event, ctx, {
      mergeResults: (_acc, next, reg) => {
        const normalized: InputGateDecision = isHookDecision(next)
          ? next
          : {
              outcome: "block",
              reason: "before_agent_run returned an invalid decision",
            };
        const merged =
          !_acc || (normalized.outcome === "block" && _acc.outcome !== "block") ? normalized : _acc;
        if (merged === normalized) {
          winningPluginId = reg.pluginId;
        }
        return merged;
      },
      mergeNullResults: true,
      shouldStop: (result) => result?.outcome === "block",
      terminalLabel: "gate-decision",
    });
    if (!decision) {
      return undefined;
    }
    return { decision, pluginId: winningPluginId ?? "unknown" };
  }

  async function runBeforeToolCall(
    event: PluginHookBeforeToolCallEvent,
    ctx: PluginHookToolContext,
    receipt?: Readonly<{
      token: ExecutionIdentityAdmissionToken;
      assertAuthority: () => void;
      markOwnerDecision?: () => void;
    }>,
  ): Promise<PluginHookBeforeToolCallResult | undefined> {
    return runModifyingHook(
      "before_tool_call",
      event,
      ctx,
      {
        // A plugin may mutate its local event, but direct writes must not alter
        // the caller's params or the event observed by another plugin.
        isolateEventPerHandler: true,
        mergeResults: (acc, next, reg) => {
          if (acc?.block === true) {
            return acc;
          }
          const approvalAlreadyRequested = acc?.requireApproval !== undefined;
          let params = next.params ?? acc?.params;
          if (approvalAlreadyRequested) {
            params = acc?.params;
          } else if (next.requireApproval && params !== undefined) {
            // Approval covers one detached snapshot. Later hooks may still
            // block, but they cannot change what the operator reviewed.
            params = cloneHookIsolationValue("before_tool_call", params);
          }
          return {
            params,
            block: stickyTrue(acc?.block, next.block),
            blockReason: next.blockReason ?? acc?.blockReason,
            requireApproval:
              acc?.requireApproval ??
              (next.requireApproval
                ? { ...next.requireApproval, pluginId: reg.pluginId }
                : undefined),
          };
        },
        shouldStop: (result) => result.block === true,
        terminalLabel: "block=true",
        onHandlerResult: ({ hook, result }) => {
          receipt?.markOwnerDecision?.();
          recordBeforeToolCallDecision({
            event,
            hook,
            token: receipt?.token,
            result,
            receiptAuthority: receipt?.assertAuthority,
          });
        },
        onHandlerError: (hook, failOpen) => {
          receipt?.markOwnerDecision?.();
          recordBeforeToolCallDecision({
            event,
            hook,
            token: receipt?.token,
            failOpen,
            receiptAuthority: receipt?.assertAuthority,
          });
        },
      },
      event.toolName,
    );
  }

  /** Transcript hooks stay synchronous and pass each replacement to the next handler. */
  function runToolResultPersist(
    event: PluginHookToolResultPersistEvent,
    ctx: PluginHookToolResultPersistContext,
  ): PluginHookToolResultPersistResult | undefined {
    const result = runSyncMessageHooks("tool_result_persist", event, ctx);
    return result ? { message: result.message } : undefined;
  }

  /** A blocked transcript write stops the chain; otherwise publish only a changed message. */
  function runBeforeMessageWrite(
    event: PluginHookBeforeMessageWriteEvent,
    ctx: { agentId?: string; sessionKey?: string },
  ): PluginHookBeforeMessageWriteResult | undefined {
    const result = runSyncMessageHooks("before_message_write", event, ctx);
    if (result?.block) {
      return { block: true };
    }
    return result && result.message !== event.message ? { message: result.message } : undefined;
  }

  async function runResolveExecEnv(
    event: PluginHookResolveExecEnvEvent,
    ctx: PluginHookResolveExecEnvContext,
  ): Promise<Record<string, string>> {
    const result = await runModifyingHook("resolve_exec_env", event, ctx, {
      mergeResults: (acc, next) => (acc ? { ...acc, ...next } : next),
    });
    return result ?? {};
  }

  return {
    runBeforeModelResolve: bindModifyingHook("before_model_resolve", {
      mergeResults: (acc, next) => ({
        // Keep the first defined override so higher-priority hooks win, including [].
        modelOverride: acc?.modelOverride ?? next.modelOverride,
        providerOverride: acc?.providerOverride ?? next.providerOverride,
        fallbacksOverride: acc?.fallbacksOverride ?? normalizeHookList(next.fallbacksOverride),
      }),
    }),
    runAgentTurnPrepare: bindModifyingHook("agent_turn_prepare", {
      mergeResults: mergeAgentTurnPrepare,
    }),
    runBeforePromptBuild,
    runAuthorizedPromptBuild,
    hasAuthorizedPromptBuildHooks: (
      ctx?: Partial<HookContext<"before_prompt_build">>,
      purpose?: "required-actions",
    ): boolean =>
      registry.typedHooks.some(
        (hook) =>
          hook.hookName === "before_prompt_build" &&
          (hook.requiresToolAuthority === true ||
            (hook.requiresToolAuthority === "after-prefilter" && purpose !== "required-actions")) &&
          (ctx === undefined || isHookContextEligible(hook, ctx)),
      ),
    runBeforeAgentReply: bindClaimingHook("before_agent_reply"),
    ...createModelHookBindings(bindModifyingHook, bindVoidHook),
    runBeforeAgentFinalize: async (
      event: HookEvent<"before_agent_finalize">,
      ctx: HookContext<"before_agent_finalize">,
    ): Promise<BeforeAgentFinalizeResultWithRetryCandidates | undefined> =>
      runModifyingHook("before_agent_finalize", withAgentRunId(event, ctx), ctx, {
        mergeResults: mergeBeforeAgentFinalize,
      }),
    runAgentEnd: async (
      event: HookEvent<"agent_end">,
      ctx: HookContext<"agent_end">,
      optionsLocal?: VoidHookRunOptions,
    ) => runVoidHook("agent_end", projectAgentEndEvent(event, ctx), ctx, optionsLocal),
    runBeforeCompaction: bindVoidHook("before_compaction"),
    runAfterCompaction: bindVoidHook("after_compaction"),
    runBeforeReset: bindVoidHook("before_reset"),
    runBeforeChannelIngress: createChannelIngressHookRunner({
      getHooks: () => getHooksForName(registry, "before_channel_ingress"),
      run: (event, context, policy) =>
        runModifyingHook("before_channel_ingress", event, context, policy),
    }),
    runBeforeAgentRun,
    runInboundClaim: bindClaimingHook("inbound_claim"),
    runInboundClaimForPlugin,
    runInboundClaimForPluginOutcome,
    runChannelPairingRequested: bindVoidHook("channel_pairing_requested"),
    runMessageReceived: bindVoidHook("message_received"),
    runBeforeDispatch,
    runReplyDispatch: bindClaimingHook("reply_dispatch", (ctx) => ctx.dispatchKind === "acp"),
    runReplyPayloadSending: bindModifyingHook("reply_payload_sending", {
      // Handlers see the latest payload without inheriting host-only media trust.
      eventForHandler: (event, result) => ({
        ...event,
        payload: toPluginReplyPayload(result?.payload ?? event.payload),
      }),
      mergeResults: (acc, next, _registration, event) => ({
        payload:
          next.payload === undefined
            ? (acc?.payload ?? event.payload)
            : acceptPluginReplyPayload(acc?.payload ?? event.payload, next.payload),
        cancel: stickyTrue(acc?.cancel, next.cancel),
        reason: next.reason ?? acc?.reason,
      }),
      shouldStop: (result) => result.cancel === true,
      terminalLabel: "cancel=true",
    }),
    runMessageSending: async (
      event: HookEvent<"message_sending">,
      ctx: HookContext<"message_sending">,
    ) => {
      const result = await runModifyingHook("message_sending", event, ctx, {
        mergeResults: (acc, next) => ({
          content: next.content ?? acc?.content,
          cancel: stickyTrue(acc?.cancel, next.cancel),
          cancelReason: next.cancelReason ?? acc?.cancelReason,
          metadata: next.metadata ?? acc?.metadata,
        }),
        shouldStop: (decision) => decision.cancel === true,
        terminalLabel: "cancel=true",
      });
      const original = result?.cancel ? undefined : (result?.content ?? event.content);
      const content = finalizeGroupThreadToolReply(original, event, ctx);
      return content !== original ? { ...result, content } : result;
    },
    runMessageSent: bindVoidHook("message_sent"),
    runBeforeToolCall,
    runAfterToolCall: async (
      event: HookEvent<"after_tool_call">,
      ctx: HookContext<"after_tool_call">,
    ) => runVoidHook("after_tool_call", event, ctx, {}, event.toolName),
    runToolResultPersist,
    runBeforeMessageWrite,
    runSessionStart: bindVoidHook("session_start"),
    runSessionEnd: (event: HookEvent<"session_end">, ctx: HookContext<"session_end">) =>
      runVoidHook("session_end", event, ctx, {}, undefined, (hook, context) =>
        projectSessionEndTranscriptContext(
          hook,
          context,
          getPluginValueInstance(hook.handler)?.lifecycle.signal,
        ),
      ),
    runRunStopped: bindVoidHook("run_stopped"),
    runSubagentDeliveryTarget: bindModifyingHook("subagent_delivery_target", {
      mergeResults: (acc, next): PluginHookSubagentDeliveryTargetResult =>
        acc?.origin ? acc : next,
    }),
    runSubagentSpawned: bindVoidHook("subagent_spawned"),
    runSubagentProgress: bindVoidHook("subagent_progress"),
    runSubagentEnded: bindVoidHook("subagent_ended"),
    runGatewayStart: bindVoidHook("gateway_start"),
    runGatewayStop: bindVoidHook("gateway_stop"),
    runHeartbeatPromptContribution: bindModifyingHook("heartbeat_prompt_contribution", {
      mergeResults: mergeAgentTurnPrepare,
    }),
    runCronReconciled: bindVoidHook("cron_reconciled"),
    runCronChanged: bindVoidHook("cron_changed"),
    runSkillChanged: bindVoidHook("skill_changed"),
    runBeforeInstall: bindModifyingHook("before_install", {
      mergeResults: (acc, next) => {
        const findings = [...(acc?.findings ?? []), ...(next.findings ?? [])];
        return {
          findings: findings.length ? findings : undefined,
          block: stickyTrue(acc?.block, next.block),
          blockReason: next.blockReason ?? acc?.blockReason,
        };
      },
      shouldStop: (result) => result.block === true,
      terminalLabel: "block=true",
    }),
    runResolveExecEnv,
    hasHooks: <K extends PluginHookName>(hookName: K, ctx?: Partial<HookContext<K>>): boolean =>
      registry.typedHooks.some(
        (hook) =>
          hook.hookName === hookName && (ctx === undefined || isHookContextEligible(hook, ctx)),
      ),
    getHookCount: (hookName: PluginHookName): number =>
      registry.typedHooks.filter((h) => h.hookName === hookName).length,
  };
}

export type HookRunner = ReturnType<typeof createHookRunner>;

export type SubagentLifecycleHookRunner = Pick<
  HookRunner,
  "hasHooks" | "runSubagentSpawned" | "runSubagentProgress" | "runSubagentEnded"
>;
