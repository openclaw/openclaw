import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveEmbeddedSessionContextLimits } from "../agents/embedded-agent-runner/run/session-context-limits.js";
import { MAX_AGENT_HOOK_HISTORY_MESSAGES } from "../agents/harness/hook-history.js";
import { isSteeredTurnInput } from "../sessions/user-turn-transcript.metadata.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import type {
  PluginHookAgentContext,
  PluginHookAgentHistory,
  PluginHookAgentHistoryPageOptions,
} from "./hook-agent-context.types.js";
import type { PluginHookRegistration } from "./hook-types.js";
import { getPluginValueInstance } from "./plugin-instance-scope.js";
import { warnPluginSdkDeprecation } from "./sdk-deprecation.js";

export { MAX_AGENT_HOOK_HISTORY_MESSAGES };
const { maxBytes, maxEvents } = resolveEmbeddedSessionContextLimits({});
export const AGENT_HOOK_HISTORY_LIMITS = { maxMessages: maxEvents, maxBytes };
const MAX_AGENT_HOOK_HISTORY_BYTES = 5 * 1024 * 1024;

export type AgentHookHistorySource = Extract<PluginHookAgentHistory, { available: true }>;

const historyFields = {
  agent_turn_prepare: "messages",
  before_prompt_build: "messages",
  before_agent_finalize: "messages",
  agent_end: "messages",
  before_compaction: "messages",
  before_reset: "messages",
  llm_input: "historyMessages",
} as const;

const historySource = Symbol("openclaw.agentHookHistorySource");

export function agentHookHistorySourceField(
  source: AgentHookHistorySource | undefined,
): Partial<Record<symbol, AgentHookHistorySource>> {
  return source ? { [historySource]: source } : {};
}

export function carriedAgentHookHistorySourceField(
  context: object,
): Partial<Record<symbol, AgentHookHistorySource>> {
  const source: unknown = Reflect.get(context, historySource);
  return agentHookHistorySourceField(isHistorySource(source) ? source : undefined);
}

function isHistoryHook(hookName: string): hookName is keyof typeof historyFields {
  return Object.hasOwn(historyFields, hookName);
}

export function observeHookHistoryRead(hookName: string, pluginId: string, event: object) {
  if (!isHistoryHook(hookName)) {
    return undefined;
  }
  const field = historyFields[hookName];
  const descriptor = Object.getOwnPropertyDescriptor(event, field);
  const messages: unknown = descriptor?.value;
  if (!descriptor?.configurable || !Array.isArray(messages)) {
    return undefined;
  }
  const restore = () => {
    if (Object.getOwnPropertyDescriptor(event, field)?.get === read) {
      Reflect.defineProperty(event, field, descriptor);
    }
  };
  function read() {
    restore();
    warnPluginSdkDeprecation({
      pluginId,
      family: "hook-history",
      method: "relying on hook arrays for the entire chat",
      replacement:
        "ctx.history.readPage() when available or ctx.endedTranscript.readTail() for recent messages after reset",
    });
    return messages;
  }
  Object.defineProperty(event, field, {
    configurable: true,
    enumerable: true,
    get: read,
    set(value: unknown) {
      Object.defineProperty(event, field, { ...descriptor, value });
    },
  });
  return restore;
}

function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Infinity;
  }
}

function startsTurn(message: unknown): boolean {
  const row = asOptionalRecord(message);
  return (
    row?.role === "user" &&
    !isSteeredTurnInput(row) &&
    asOptionalRecord(row["__openclaw"])?.lateMedia !== true
  );
}

function cutAgentHookHistory(hookName: string, messages: readonly unknown[], recentOnly: boolean) {
  const lastUser = hookName === "agent_end" ? messages.findLastIndex(startsTurn) : -1;
  const currentTurnStart = lastUser < 0 ? messages.length : lastUser;
  if (!recentOnly && currentTurnStart <= maxEvents) {
    let bytes = 0;
    for (let index = 0; index < currentTurnStart && bytes <= maxBytes; index++) {
      bytes += jsonBytes(messages[index]);
    }
    if (bytes <= maxBytes) {
      return { keepFirst: false, from: 0 };
    }
  }
  const first = messages[0];
  const keepFirst = currentTurnStart > 0 && asOptionalRecord(first)?.role === "compactionSummary";
  const tailStart = Math.max(
    keepFirst ? 1 : 0,
    currentTurnStart - (MAX_AGENT_HOOK_HISTORY_MESSAGES - (keepFirst ? 1 : 0)),
  );
  let bytes = keepFirst ? jsonBytes(first) : 0;
  let from = currentTurnStart;
  while (from > tailStart) {
    const size = jsonBytes(messages[from - 1]);
    if (bytes + size > MAX_AGENT_HOOK_HISTORY_BYTES && from < currentTurnStart) {
      break;
    }
    bytes += size;
    from -= 1;
  }
  return { keepFirst, from };
}

export function boundAgentHookHistoryEvent<T>(hookName: string, event: T, recentOnly = false): T {
  if (!isHistoryHook(hookName) || typeof event !== "object" || event === null) {
    return event;
  }
  const field = historyFields[hookName];
  const messages: unknown = Reflect.get(event, field);
  if (!Array.isArray(messages)) {
    return event;
  }
  const { keepFirst, from } = cutAgentHookHistory(hookName, messages, recentOnly);
  if (from <= (keepFirst ? 1 : 0)) {
    return event;
  }
  const firstTimed =
    hookName === "before_prompt_build"
      ? messages.find(
          (message): message is { timestamp: unknown } =>
            typeof message === "object" && message !== null && "timestamp" in message,
        )
      : undefined;
  return {
    ...(firstTimed
      ? { contextStartTimestamp: parseDateFirstTimestampMs(firstTimed.timestamp) ?? Date.now() }
      : {}),
    ...event,
    [field]: [...(keepFirst ? [messages[0]] : []), ...messages.slice(from)],
  };
}

function isHistorySource(value: unknown): value is AgentHookHistorySource {
  return typeof value === "object" && value !== null && Reflect.get(value, "available") === true;
}

export function projectAgentHookHistoryContext<T extends PluginHookAgentContext>(
  hookName: string,
  hook: Pick<PluginHookRegistration, "conversationAccessAllowed" | "handler">,
  context: T,
): { context: T; dispose(): void } {
  const source: unknown = Reflect.get(context, historySource);
  if (!isHistorySource(source)) {
    return { context, dispose() {} };
  }
  const stripped = { ...context };
  Reflect.deleteProperty(stripped, historySource);
  if (!isHistoryHook(hookName)) {
    return { context: stripped, dispose() {} };
  }
  const unavailable = (reason: "conversation-access-required" | "incognito") => ({
    context: { ...stripped, history: Object.freeze({ available: false as const, reason }) },
    dispose() {},
  });
  if (hook.conversationAccessAllowed !== true) {
    return unavailable("conversation-access-required");
  }
  if (isIncognitoSessionKey(context.sessionKey)) {
    return unavailable("incognito");
  }
  const lifecycleSignal = getPluginValueInstance(hook.handler)?.lifecycle.signal;
  let active = true;
  const assertActive = () => {
    if (!active || lifecycleSignal?.aborted) {
      throw new Error("Hook history can be read only while its handler runs");
    }
  };
  const history: PluginHookAgentHistory = Object.freeze({
    available: true,
    async readPage(options: PluginHookAgentHistoryPageOptions) {
      assertActive();
      const page = await source.readPage(options);
      assertActive();
      return page;
    },
  });
  return {
    context: { ...stripped, history },
    dispose() {
      active = false;
    },
  };
}
