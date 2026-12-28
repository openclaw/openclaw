import type { ReplyPayload } from "../auto-reply/reply-payload.js";

export type PluginHookAgentEndEvent = {
  runId?: string;
  /** @deprecated For stored history, use `ctx.history.readPage()` when `ctx.history?.available`. */
  messages: unknown[];
  success: boolean;
  error?: string;
  durationMs?: number;
  modelIterations?: number;
  skillsUsed?: readonly {
    name: string;
    source: "bundled" | "unknown" | "workspace";
    activation: "command" | "read";
  }[];
};

export type PluginHookBeforeAgentFinalizeEvent = {
  runId?: string;
  supportsFinalPresentation?: true;
  sessionId: string;
  sessionKey?: string;
  turnId?: string;
  provider?: string;
  model?: string;
  cwd?: string;
  transcriptPath?: string;
  stopHookActive: boolean;
  lastAssistantMessage?: string;
  /** @deprecated For stored history, use `ctx.history.readPage()` when `ctx.history?.available`. */
  messages?: unknown[];
};

export type PluginHookBeforeAgentFinalizeResult = {
  finalPresentation?: ReplyPayload["presentation"];
  action?: "continue" | "revise" | "finalize";
  reason?: string;
  retry?: {
    instruction: string;
    idempotencyKey?: string;
    maxAttempts?: number;
  };
};
