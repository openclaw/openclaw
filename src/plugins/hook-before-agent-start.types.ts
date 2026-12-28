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
  contextStartTimestamp?: number;
  currentUserMessage?: string;
  currentUserMessageId?: string;
  /** @deprecated For stored history, use `ctx.history.readPage()` when `ctx.history?.available`. */
  messages: unknown[];
  continuity?: PluginHookPromptContinuity;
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
