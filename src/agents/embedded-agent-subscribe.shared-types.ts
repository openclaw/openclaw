import type { PreparedReplyTranscriptStart } from "../auto-reply/get-reply-options.types.js";
import type { AgentCommandOutputEventFields } from "../infra/agent-activity-events.js";
export type { BlockReplyChunking } from "./embedded-agent-block-chunker.js";

export type ToolResultFormat = "markdown" | "plain";
export type ToolProgressDetailMode = "explain" | "raw";

export type EmbeddedAgentEvent = {
  stream: string;
  transcriptStart?: PreparedReplyTranscriptStart | null;
  assistantAppendBase?: string;
  data: Record<string, unknown> &
    Omit<Partial<AgentCommandOutputEventFields>, "phase" | "status"> & {
      phase?: string;
      status?: string;
      args?: Record<string, unknown>;
      summary?: string;
      commandBearing?: boolean;
      isError?: boolean;
    };
  sessionKey?: string;
};
