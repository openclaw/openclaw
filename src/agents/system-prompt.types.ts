// Prompt rendering modes shared across system-prompt builders and config.
export type PromptMode = "full" | "minimal" | "none";
export type SilentReplyPromptMode =
  | "generic"
  | "none"
  /** A person is waiting in this conversation: ask for a short status line instead of a bare silent token. */
  | "status-line";

export type SystemPromptRuntimeInfo = {
  agentId?: string;
  agentName?: string;
  sessionKey?: string;
  sessionId?: string;
  sessionUrl?: string;
  gitCoauthorPrompt?: string;
  host?: string;
  os?: string;
  arch?: string;
  node?: string;
  model?: string;
  defaultModel?: string;
  shell?: string;
  channel?: string;
  chatType?: string;
  capabilities?: string[];
  customInlineButtonHint?: boolean;
  repoRoot?: string;
  activeNode?: string;
  activeNodeIdentity?: "requester" | "unknown";
  /** Blind spawned child: the prompt omits its model, agent/session identity and workspace path. */
  blind?: boolean;
};
