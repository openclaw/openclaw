import { describe, expect, it, vi } from "vitest";
import type { ReplyResolverOptions } from "./bot-message-dispatch.telegram-http.test-support.js";
import { createTelegramDispatchHttpFixture } from "./bot-message-dispatch.telegram-http.test-support.js";

type DispatchScenario = NonNullable<
  Parameters<ReturnType<typeof createTelegramDispatchHttpFixture>["dispatchProgressTurn"]>[1]
>;

// Discord parity: the utility-model narration of an in-progress turn is a
// channel-owned seam. Core only calls `onNarrationUpdate` because the channel
// supplied it, so a progress-mode Telegram turn must opt in exactly like
// Discord's `message-handler.process.ts` does.
function progressStreaming(narration?: boolean) {
  return {
    mode: "progress" as const,
    preview: { toolProgress: true, commandText: "raw" as const },
    progress: {
      toolProgress: true,
      commandText: "raw" as const,
      ...(narration === undefined ? {} : { narration }),
    },
  };
}

async function startTool(
  options: NonNullable<ReplyResolverOptions>,
  toolCallId: string,
  name = "exec",
) {
  await options.onToolStart?.({ name, phase: "start", toolCallId });
  await options.onItemEvent?.({
    itemId: toolCallId,
    kind: "tool",
    name,
    phase: "start",
    toolCallId,
  });
}

describe("Telegram progress narration through HTTP", () => {
  const http = createTelegramDispatchHttpFixture();
  const { waitForBotApiCall: waitForCall } = http;

  const dispatch = (
    events: Parameters<typeof http.dispatchProgressTurn>[0],
    streaming: ReturnType<typeof progressStreaming> | undefined,
    mode: DispatchScenario["mode"] = "progress",
  ) =>
    http.dispatchProgressTurn(events, {
      mode,
      toolProgress: true,
      ...(streaming ? { telegramCfg: { streaming } } : {}),
      ...(mode === "progress" ? {} : { finalReply: { text: "The command failed." } }),
    });

  it("wires the utility-model narration callbacks into a progress-mode turn", async () => {
    let seen: ReplyResolverOptions | undefined;
    await dispatch(async (options) => {
      seen = options;
    }, progressStreaming());
    expect(seen?.onNarrationUpdate).toBeTypeOf("function");
    expect(seen?.onProgressNarratorLifecycle).toBeTypeOf("function");
    expect(seen?.isProgressDraftVisible).toBeTypeOf("function");
    // "raw" command text must not hide command detail from the utility model.
    expect(seen?.narrationHideCommandText).toBeUndefined();
  });

  it("renders narration text on the Telegram progress card", async () => {
    const narration = "Reading the requested files before answering.";
    await dispatch(async (options) => {
      if (!options) {
        throw new Error("expected reply options");
      }
      expect(options.onNarrationUpdate).toBeTypeOf("function");
      await startTool(options, "read-1", "read");
      await waitForCall((call) => call.method === "sendMessage");
      await options.onNarrationUpdate?.({ text: narration });
      await vi.advanceTimersByTimeAsync(1_500);
      await waitForCall((call) => String(call.fields.text).includes(narration));
      expect([...http.visibleMessages.values()][0]).toContain(narration);
    }, progressStreaming());
  });

  it("clears narration without retracting retained tool lines", async () => {
    const narration = "Comparing the results with the pending invitations.";
    await dispatch(async (options) => {
      if (!options) {
        throw new Error("expected reply options");
      }
      expect(options.onNarrationUpdate).toBeTypeOf("function");
      await startTool(options, "read-2", "read");
      await waitForCall((call) => call.method === "sendMessage");
      await options.onNarrationUpdate?.({ text: narration });
      await vi.advanceTimersByTimeAsync(1_500);
      await waitForCall((call) => String(call.fields.text).includes(narration));
      await options.onNarrationUpdate?.({ text: "" });
      await vi.advanceTimersByTimeAsync(1_500);
      await waitForCall(
        (call) =>
          call.method === "editMessageText" && !String(call.fields.text).includes(narration),
      );
      expect([...http.visibleMessages.values()][0]).not.toContain(narration);
    }, progressStreaming());
  });

  it("keeps narration off when the channel disables it", async () => {
    let seen: ReplyResolverOptions | undefined;
    await dispatch(async (options) => {
      seen = options;
    }, progressStreaming(false));
    expect(seen?.onNarrationUpdate).toBeUndefined();
    expect(seen?.onProgressNarratorLifecycle).toBeUndefined();
    expect(seen?.isProgressDraftVisible).toBeUndefined();
  });

  it("stays off outside progress mode", async () => {
    let seen: ReplyResolverOptions | undefined;
    await dispatch(
      async (options) => {
        seen = options;
      },
      undefined,
      "partial",
    );
    expect(seen?.onNarrationUpdate).toBeUndefined();
  });
});
