import type { FeishuSendResult } from "./types.js";

export const streamingStartBackoffUntilByAccount = new Map<string, number>();

export type FeishuActiveReplySender = (params: {
  to: string;
  text: string;
  replyToMessageId?: string;
  replyToIdSource?: "explicit" | "implicit";
  replyInThread: boolean;
}) => Promise<FeishuSendResult | undefined>;

export const activeFeishuReplySenders = new Map<string, FeishuActiveReplySender>();
