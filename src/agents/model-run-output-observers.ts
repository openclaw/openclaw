import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

export type ModelOutputDeltaKind = "text_delta" | "thinking_delta" | "toolcall_delta";

// The Gateway and stream producer already share this exact admitted run, including fallback
// attempts. No observer travels through public agent options, session state, or a plugin harness.
export const modelRunOutputObservers = new WeakMap<
  OperationalRunInstanceRef,
  (kind: ModelOutputDeltaKind) => void
>();

// Native harnesses own their stream. Observe their existing output callbacks without
// turning on session events or treating snapshots, usage or lifecycle events as deltas.
export function observePluginModelRunOutput(
  attempt: Pick<EmbeddedRunAttemptParams, "onAgentEvent" | "onPartialReply" | "onReasoningStream">,
  instance: OperationalRunInstanceRef,
) {
  const notify = modelRunOutputObservers.get(instance);
  if (!notify) {
    return;
  }
  const { onAgentEvent, onPartialReply, onReasoningStream } = attempt;
  attempt.onAgentEvent = (event) => {
    if (typeof event.data.delta === "string" && event.data.delta.length > 0) {
      if (event.stream === "assistant") {
        notify("text_delta");
      } else if (event.stream === "thinking") {
        notify("thinking_delta");
      }
    }
    return onAgentEvent?.(event);
  };
  attempt.onPartialReply = (payload) => {
    if (payload.delta && !payload.replace) {
      notify("text_delta");
    }
    return onPartialReply?.(payload);
  };
  let lastReasoning = "";
  attempt.onReasoningStream = (payload) => {
    if (payload.text && payload.text !== lastReasoning) {
      lastReasoning = payload.text;
      notify("thinking_delta");
    }
    return onReasoningStream?.(payload);
  };
}
