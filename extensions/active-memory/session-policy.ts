import crypto from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  normalizePluginsConfig,
  resolvePluginConfigObject,
} from "openclaw/plugin-sdk/plugin-config-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { parseAgentSessionKey, parseThreadSessionSuffix } from "openclaw/plugin-sdk/routing";
import { rethrowIncognitoSessionError } from "openclaw/plugin-sdk/session-store-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { prepareActiveMemorySession, type ActiveMemorySessionSnapshot } from "./session.js";
import {
  DEFAULT_AGENT_ID,
  type ActiveMemoryChatType,
  type ActiveMemoryToggleEntry,
  type ResolvedActiveRecallPluginConfig,
} from "./types.js";

function activeMemoryToggleKey(sessionKey: string): string {
  return crypto.createHash("sha256").update(sessionKey, "utf8").digest("hex");
}

function openActiveMemoryToggleStore(api: OpenClawPluginApi) {
  return api.runtime.state.openKeyedStore<ActiveMemoryToggleEntry>({
    namespace: "session-toggles",
    maxEntries: 10_000,
  });
}

export async function isSessionActiveMemoryDisabled(params: {
  api: OpenClawPluginApi;
  sessionKey?: string;
}): Promise<boolean> {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  try {
    const store = openActiveMemoryToggleStore(params.api);
    const key = activeMemoryToggleKey(sessionKey);
    const stored = await store.lookup(key);
    return stored?.disabled === true;
  } catch (error) {
    rethrowIncognitoSessionError(error);
    params.api.logger.debug?.(
      `active-memory: failed to read session toggle (${error instanceof Error ? error.message : String(error)})`,
    );
    return false;
  }
}

export async function setSessionActiveMemoryDisabled(params: {
  api: OpenClawPluginApi;
  sessionKey: string;
  disabled: boolean;
}): Promise<void> {
  const store = openActiveMemoryToggleStore(params.api);
  if (params.disabled) {
    await store.register(activeMemoryToggleKey(params.sessionKey), {
      sessionKey: params.sessionKey,
      disabled: true,
      updatedAt: Date.now(),
    });
  } else {
    await store.delete(activeMemoryToggleKey(params.sessionKey));
  }
}

export async function resolveCommandSessionKey(params: {
  api: OpenClawPluginApi;
  config: ResolvedActiveRecallPluginConfig;
  sessionKey?: string;
  sessionId?: string;
}): Promise<string | undefined> {
  const explicit = params.sessionKey?.trim();
  if (explicit) {
    return explicit;
  }
  const configuredAgents =
    params.config.agents.length > 0 ? params.config.agents : [DEFAULT_AGENT_ID];
  for (const agentId of configuredAgents) {
    const { sessionKey } = await prepareActiveMemorySession({
      api: params.api,
      agentId,
      sessionId: params.sessionId,
    });
    if (sessionKey) {
      return sessionKey;
    }
  }
  return undefined;
}

export function formatActiveMemoryCommandHelp(): string {
  return [
    "Active Memory session toggle:",
    "/active-memory status",
    "/active-memory on",
    "/active-memory off",
    "",
    "Global config toggle:",
    "/active-memory status --global",
    "/active-memory on --global",
    "/active-memory off --global",
  ].join("\n");
}

export function isActiveMemoryGloballyEnabled(cfg: OpenClawConfig): boolean {
  const entry = asOptionalRecord(cfg.plugins?.entries?.["active-memory"]);
  if (entry?.enabled === false) {
    return false;
  }
  const pluginConfig = resolvePluginConfigObject(cfg, "active-memory");
  return pluginConfig?.enabled !== false;
}

export function isActiveMemoryPluginEnabled(cfg: OpenClawConfig): boolean {
  const plugins = normalizePluginsConfig(cfg.plugins);
  if (!plugins.enabled || plugins.deny.includes("active-memory")) {
    return false;
  }
  if (plugins.allow.length > 0 && !plugins.allow.includes("active-memory")) {
    return false;
  }
  return plugins.entries["active-memory"]?.enabled !== false;
}

export function updateActiveMemoryGlobalEnabledInConfig(
  cfg: OpenClawConfig,
  enabled: boolean,
): OpenClawConfig {
  const entries = { ...cfg.plugins?.entries };
  const existingEntry = asOptionalRecord(entries["active-memory"]) ?? {};
  const existingConfig = asOptionalRecord(existingEntry.config) ?? {};
  entries["active-memory"] = {
    ...existingEntry,
    enabled: true,
    config: {
      ...existingConfig,
      enabled,
    },
  };

  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      entries,
    },
  };
}

export function lacksAdminToMutateActiveMemoryGlobal(params: {
  senderIsOwner?: boolean;
  gatewayClientScopes?: readonly string[];
}): boolean {
  if (Array.isArray(params.gatewayClientScopes)) {
    return !params.gatewayClientScopes.includes("operator.admin");
  }
  return params.senderIsOwner !== true;
}

export const ACTIVE_MEMORY_GLOBAL_MUTATION_ADMIN_REQUIRED_TEXT =
  "⚠️ /active-memory global enable/disable changes require owner or operator.admin.";

export function isEnabledForAgent(
  config: ResolvedActiveRecallPluginConfig,
  agentId: string | undefined,
): boolean {
  return Boolean(config.enabled && agentId && config.agents.includes(agentId));
}

function isAgentHarnessSessionKey(sessionKey: string): boolean {
  const normalized = sessionKey.trim().toLowerCase();
  const rest = parseAgentSessionKey(normalized)?.rest ?? normalized;
  return rest.startsWith("harness:");
}

export function shouldSkipActiveMemoryForHarnessSession(
  params: ActiveMemorySessionSnapshot,
): boolean {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  return (
    params.readFailed ||
    params.entry?.modelSelectionLocked === true ||
    (params.entry === undefined && isAgentHarnessSessionKey(sessionKey))
  );
}

export function isEligibleInteractiveSession(ctx: {
  trigger?: string;
  sessionKey?: string;
  sessionId?: string;
  messageProvider?: string;
  channelId?: string;
  inputProvenance?: { kind?: string };
}): boolean {
  if (ctx.trigger !== "user") {
    return false;
  }
  if (ctx.inputProvenance?.kind === "inter_session") {
    return false;
  }
  const sessionKey = ctx.sessionKey?.trim() ?? "";
  if (
    /^agent:[^:]+:internal-session-effects:/i.test(sessionKey) ||
    /^(?:agent:[^:]+:)?dreaming-narrative-(light|rem|deep)-/i.test(sessionKey)
  ) {
    return false;
  }
  if (!ctx.sessionKey && !ctx.sessionId) {
    return false;
  }
  const provider = (ctx.messageProvider ?? "").trim().toLowerCase();
  if (provider === "webchat") {
    return true;
  }
  return Boolean(ctx.channelId && ctx.channelId.trim());
}

export function resolveChatType(ctx: {
  sessionKey?: string;
  messageProvider?: string;
  channelId?: string;
  mainKey?: string;
}): ActiveMemoryChatType | undefined {
  const rawSessionKey = ctx.sessionKey?.trim();
  const { baseSessionKey } = parseThreadSessionSuffix(rawSessionKey);
  const sessionKey = (baseSessionKey ?? rawSessionKey)?.trim().toLowerCase();
  if (sessionKey) {
    if (sessionKey.startsWith("agent:") && sessionKey.split(":")[2] === "explicit") {
      return "explicit";
    }
    if (sessionKey.includes(":group:")) {
      return "group";
    }
    if (sessionKey.includes(":channel:")) {
      return "channel";
    }
    if (sessionKey.includes(":direct:") || sessionKey.includes(":dm:")) {
      return "direct";
    }
    const mainKey = ctx.mainKey?.trim().toLowerCase() || "main";
    const agentSessionParts = sessionKey.split(":");
    if (
      agentSessionParts.length === 3 &&
      agentSessionParts[0] === "agent" &&
      (agentSessionParts[2] === mainKey || agentSessionParts[2] === "main")
    ) {
      const provider = (ctx.messageProvider ?? "").trim().toLowerCase();
      const channelId = (ctx.channelId ?? "").trim();
      if (provider === "telegram" && /^-\d+(?::(?:direct-)?topic:\d+)?$/i.test(channelId)) {
        return "group";
      }
      if (provider && provider !== "webchat" && channelId) {
        return "direct";
      }
    }
  }
  const provider = (ctx.messageProvider ?? "").trim().toLowerCase();
  if (provider === "webchat") {
    return "direct";
  }
  return undefined;
}

type ChatFilterContext = {
  sessionKey?: string;
  channelId?: string;
  messageProvider?: string;
};

function resolveChatFilterIds(ctx: ChatFilterContext) {
  const rawSessionKey = ctx.sessionKey?.trim().toLowerCase();
  const { baseSessionKey, threadId: rawThreadId } = parseThreadSessionSuffix(rawSessionKey);
  const baseKey = (baseSessionKey ?? rawSessionKey)?.trim();
  const threadId = rawThreadId?.trim();
  const parts = parseAgentSessionKey(baseKey)?.rest.split(":").filter(Boolean) ?? [];
  const kindIndex = parts.findIndex(
    (part) => part === "direct" || part === "dm" || part === "group" || part === "channel",
  );
  const embeddedId =
    kindIndex < 0
      ? undefined
      : parts
          .slice(kindIndex + 1)
          .join(":")
          .trim();
  const id = embeddedId || ctx.channelId?.trim().toLowerCase() || undefined;
  const kind = embeddedId ? parts[kindIndex] : undefined;
  const provider =
    embeddedId && kindIndex > 0 ? parts[0] : ctx.messageProvider?.trim().toLowerCase();
  const telegramDm = provider === "telegram" && (!kind || kind === "direct" || kind === "dm");
  const dmUserId = telegramDm && id ? /^(\d+):topic:\d+$/.exec(id)?.[1] : undefined;
  if (telegramDm && !dmUserId && threadId) {
    const thread = /^(?:(\d+):)?(\d+)$/.exec(threadId);
    const userId = thread?.[1] ?? id;
    if (thread && userId && /^\d+$/.test(userId)) {
      return {
        id: `${userId}:topic:${thread[2]}`,
        dmUserId: userId,
        dmPeerId: embeddedId || undefined,
      };
    }
  }
  if (!embeddedId && provider === "telegram" && id && /^-\d+$/.test(id)) {
    return { id: `${id}:topic:1`, forumGroupId: id };
  }
  const forumGroupId =
    id && provider === "telegram" && (!kind || kind === "group" || kind === "channel")
      ? /^(-\d+):(?:direct-)?topic:\d+$/.exec(id)?.[1]
      : undefined;
  return { id, forumGroupId, dmUserId };
}

export function isAllowedChatId(
  config: ResolvedActiveRecallPluginConfig,
  ctx: ChatFilterContext,
): boolean {
  const { allowedChatIds, deniedChatIds } = config;
  if (!allowedChatIds.length && !deniedChatIds.length) {
    return true;
  }
  const { id, forumGroupId, dmUserId, dmPeerId } = resolveChatFilterIds(ctx);
  if (!id) {
    return allowedChatIds.length === 0;
  }
  const matches = (entry: string) =>
    entry === id || entry === forumGroupId || entry === dmUserId || entry === dmPeerId;
  return !deniedChatIds.some(matches) && (!allowedChatIds.length || allowedChatIds.some(matches));
}
