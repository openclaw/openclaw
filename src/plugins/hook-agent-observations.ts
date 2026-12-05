import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { cloneHookIsolationValue } from "./hook-isolation.js";
import type { HookEvent } from "./hook-runner-types.js";
import type {
  PluginHookAgentContext,
  PluginHookAgentEndEvent,
  PluginHookRegistration,
} from "./hook-types.js";

export function withAgentRunId<TEvent extends { runId?: string }>(
  event: TEvent,
  ctx: PluginHookAgentContext,
): TEvent {
  if (event.runId || !ctx.runId) {
    return event;
  }
  return { ...event, runId: ctx.runId };
}

/** Terminal hooks release per-run state and settle work, even for private runs. */
export function projectAgentEndEvent(
  event: PluginHookAgentEndEvent,
  ctx: PluginHookAgentContext,
): PluginHookAgentEndEvent {
  const observedEvent = isIncognitoSessionKey(ctx.sessionKey)
    ? { runId: event.runId, messages: [], success: event.success, durationMs: event.durationMs }
    : event;
  return withAgentRunId(observedEvent, ctx);
}

/** Exclude optional prompt/response observers without changing policy hooks. */
export function withoutIncognitoLlmContent<TEvent>(
  run: (event: TEvent, ctx: PluginHookAgentContext) => Promise<void>,
) {
  return async (event: TEvent, ctx: PluginHookAgentContext): Promise<void> => {
    if (!isIncognitoSessionKey(ctx.sessionKey)) {
      await run(event, ctx);
    }
  };
}

/**
 * Builds each handler's own copy from the untouched host event, so one handler's
 * mutation never reaches another. Summary and authorship are transcript-derived:
 * only conversation-access handlers outside incognito sessions receive them.
 */
export function projectAfterCompactionEvent(
  event: HookEvent<"after_compaction">,
  ctx: PluginHookAgentContext,
  hook: Pick<PluginHookRegistration, "conversationAccessAllowed">,
): HookEvent<"after_compaction"> {
  const { summary, compactedMessages, ...metadata } = event;
  if (hook.conversationAccessAllowed !== true || isIncognitoSessionKey(ctx.sessionKey)) {
    return metadata;
  }
  return {
    ...metadata,
    ...(summary !== undefined ? { summary } : {}),
    ...(compactedMessages
      ? { compactedMessages: cloneHookIsolationValue("after_compaction", compactedMessages) }
      : {}),
  };
}
