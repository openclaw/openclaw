export type NormalizeReplySkipReason = "empty" | "silent" | "heartbeat" | "channel_transform";

export type NormalizeReplyOutcome<T> =
  | { kind: "deliver"; payload: T }
  | { kind: "suppress"; reason: NormalizeReplySkipReason };
