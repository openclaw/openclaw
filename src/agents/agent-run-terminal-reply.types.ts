type TerminalReply =
  | { disposition: "visible"; text: string; modelRouteChange?: string }
  | { disposition: "silent" }
  | { disposition: "empty"; code?: "message-tool-not-called" };
export type AgentRunTerminalReplySnapshot = TerminalReply & { modelFallback?: true };
