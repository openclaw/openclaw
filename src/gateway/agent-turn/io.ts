import type { RespondFn } from "../server-methods/shared-types.js";
import type { AgentTurnFrame, AgentTurnIo } from "./types.js";

export function createAgentTurnIo(
  respond: RespondFn,
  modelOutput?: { send: () => void; signal?: AbortSignal },
): AgentTurnIo {
  const emit = (frame: AgentTurnFrame, meta?: Parameters<RespondFn>[3]) => {
    // Response order is positional, and final responses may outlive the handler.
    // Delegate synchronously while preserving the original three- or four-argument call.
    if (meta === undefined) {
      respond(...frame);
      return;
    }
    respond(...frame, meta);
  };
  if (!modelOutput) {
    return { emitAcceptance: emit, emitFinal: emit };
  }
  // Keep socket writes off the token path. The trailing receipt counts the last delta before silence.
  let nextReceiptAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  return {
    emitAcceptance: emit,
    emitModelOutput(kind) {
      if (kind === "toolcall_delta" || timer || finished || modelOutput.signal?.aborted) {
        return;
      }
      timer = setTimeout(
        () => {
          timer = undefined;
          if (!modelOutput.signal?.aborted) {
            nextReceiptAt = performance.now() + 1_000;
            modelOutput.send();
          }
        },
        Math.max(0, nextReceiptAt - performance.now()),
      ).unref();
    },
    emitFinal(frame, meta) {
      finished = true;
      clearTimeout(timer);
      emit(frame, meta);
    },
  };
}
