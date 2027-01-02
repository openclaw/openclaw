export type SourceReplyDeliveryMode = "automatic" | "message_tool_only";

export type AcquireSourceReplySendSlot = (
  signal?: AbortSignal,
) => Promise<(finalDelivered: boolean) => void>;
