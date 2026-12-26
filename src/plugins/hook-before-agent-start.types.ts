import type { ImageContent } from "../llm/types.js";

export type PluginHookBeforeModelResolveAttachment = {
  kind: "image" | "video" | "audio" | "document" | "other";
  mimeType?: string;
};

export type PluginHookBeforeModelResolveEvent = {
  prompt: string;
  attachments?: PluginHookBeforeModelResolveAttachment[];
};

export type PluginHookBeforeModelResolveResult = {
  modelOverride?: string;
  providerOverride?: string;
  fallbacksOverride?: string[];
};

export type PluginHookPromptContinuity = {
  state: "fresh" | "resumed" | "invalidated";
  invalidatedReason?: string;
  history: "included" | "withheld" | "none";
};

export type PluginHookBeforePromptBuildEvent = {
  prompt: string;
  currentUserMessage?: string;
  currentUserMessageId?: string;
  messages: unknown[];
  continuity?: PluginHookPromptContinuity;
  /**
   * Opaque equality key for pinning system context within this session. Claude CLI supplies
   * it only in the ordinary phase when a session entry is available, not in authorized
   * prompt enrichment. It changes with the session lifecycle
   * (such as /new or a hard /reset), a change in compaction count, or a successful
   * maxLines transcript trim. Appends, history imports, and /reset soft do not change it.
   * An equal key does not guarantee the full prompt or the provider cache is unchanged.
   */
  promptCacheEpoch?: string;
};

export type PluginHookBeforePromptBuildResult = {
  systemPrompt?: string;
  prependContext?: string;
  appendContext?: string;
  toolsAllow?: string[];
  prependSystemContext?: string;
  appendSystemContext?: string;
};

export type PluginHookBeforeAgentRunEvent = {
  prompt: string;
  images?: ImageContent[];
  messages: unknown[];
  systemPrompt?: string;
  accountId?: string;
  channelId?: string;
  senderId?: string;
  senderIsOwner?: boolean;
};
