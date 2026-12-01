import { expect, it, vi } from "vitest";
import { createTypingSignaler } from "./typing-mode.js";
import { createTypingController } from "./typing.js";

it.for(["message", "never"] as const)(
  "%s execution activity waits for visible reply text before typing",
  async (mode, { onTestFinished }) => {
    const onReplyStart = vi.fn(async () => {});
    const typing = createTypingController({ onReplyStart, typingIntervalSeconds: 0 });
    onTestFinished(typing.cleanup);
    const signals = createTypingSignaler({ typing, mode });
    await signals.signalRunStart();
    await signals.signalExecutionActivity?.();
    await signals.signalToolStart();
    await signals.signalMessageStart();
    await signals.signalTextDelta(" \t\n");
    await signals.signalReasoningDelta();
    expect(onReplyStart).not.toHaveBeenCalled();
    await signals.signalTextDelta("The next step is done.");
    await signals.signalExecutionActivity?.();
    expect(onReplyStart).toHaveBeenCalledTimes(mode === "message" ? 1 : 0);
  },
);
