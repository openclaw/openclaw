export type AgentRunTerminalReplySnapshot =
  | { disposition: "visible"; text: string; modelRouteChange?: string }
  | { disposition: "silent" }
  | { disposition: "empty"; code?: "message-tool-not-called" };

export type AgentRunTerminalReplyEvidence = AgentRunTerminalReplySnapshot & {
  activityRecap?: string;
  publicRawText?: { answer?: string; message?: string };
  settlement?: Promise<boolean>;
};
