import { listMemoryFlushExecutableToolNames } from "../../agents/agent-tools.memory-flush.js";
import type { MemoryFlushToolRunContext } from "../../agents/agent-tools.memory-flush.types.js";
import {
  readSessionPinFromBranch,
  type SessionForkRequest,
} from "../../agents/embedded-agent-runner/session-fork-request.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";

type MemoryFlushRequestOverrides = {
  prompt: string;
  extraSystemPrompt: string | undefined;
  sessionForkRequest?: SessionForkRequest;
  toolExecutionAllow?: readonly string[];
};

/**
 * The flush's request, built so the provider can serve the session's cached prefix.
 *
 * A session that pinned its system prompt and tool list on the flush's model sends both
 * unchanged. The flush instructions ride in the one appended prompt, so the request is the
 * session's next normal request plus that item. The flush's tool limits apply when a tool runs:
 * its own tools execute (the file writer stays append-only to one path) and every other
 * pinned tool refuses its calls. A session without such a pin, and an overflow-recovery flush
 * (which must fit a window the session's own request just overflowed), get the flush's own,
 * smaller request, as before.
 */
export function buildMemoryFlushRequest(params: {
  sessionManager: SessionManager;
  provider: string;
  model: string;
  plan: { prompt: string; systemPrompt?: string };
  memoryFlushTools: MemoryFlushToolRunContext | undefined;
  /** An overflow-recovery flush must fit a window the session's own request just overflowed. */
  recovery: boolean;
  /** The file arm's one target; the pinned write description does not name it. */
  writePath?: string;
  /** The source turn's extra system prompt, unchanged. */
  sourceExtraSystemPrompt: string | undefined;
  /** The source turn's extra system prompt with the plan's instructions appended. */
  flushExtraSystemPrompt: string;
}): MemoryFlushRequestOverrides {
  const pin = params.recovery
    ? undefined
    : readSessionPinFromBranch(params.sessionManager.getBranch(), {
        provider: params.provider,
        model: params.model,
      });
  if (!pin) {
    return { prompt: params.plan.prompt, extraSystemPrompt: params.flushExtraSystemPrompt };
  }
  return {
    prompt: [
      params.plan.systemPrompt,
      params.plan.prompt,
      params.writePath &&
        `The write tool appends your content verbatim to ${params.writePath}. Send only new text, never existing entries.`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    extraSystemPrompt: params.sourceExtraSystemPrompt,
    sessionForkRequest: { pin, ownOutputLimit: false },
    toolExecutionAllow: listMemoryFlushExecutableToolNames(params.memoryFlushTools),
  };
}
