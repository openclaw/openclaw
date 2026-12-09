import { expectDefined } from "@openclaw/normalization-core";
import {
  buildChannelProgressDraftLine,
  createStructuredOutboundPayloadPlan,
} from "openclaw/plugin-sdk/channel-outbound";
import { expect, it } from "vitest";
import {
  createContext,
  createDirectSessionPayload,
  deliverReplies,
  describeTelegramDispatch,
  emitToolStart,
  dispatchReplyWithBufferedBlockDispatcher,
  dispatchWithContext,
  type DispatchReplyWithBufferedBlockDispatcherArgs,
  createReasoningStreamContext,
  expectDeliveredReply,
  loadSessionStore,
  setupDraftStreams,
  type TelegramMessageContext,
} from "./bot-message-dispatch.test-harness.js";
import { renderTelegramProgressDraftPreview } from "./progress-draft-preview.js";

describeTelegramDispatch("dispatchTelegramMessage progress cards", () => {
  it.each(["status", "raw"] as const)(
    "compacts consecutive tool rows only with %s command text",
    async (commandText) => {
      const { answerDraftStream } = setupDraftStreams();
      // Dispatch catches and logs errors, so assert after dispatch.
      let preview = "";
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ replyOptions }) => {
        for (const id of ["1", "2", "3"]) {
          const event = { toolCallId: id, name: "bash", args: { command: `printf ${id}` } };
          await emitToolStart(replyOptions, { ...event, phase: "start" });
          await replyOptions?.onItemEvent?.({
            ...event,
            itemId: `tool:${id}`,
            kind: "tool",
            phase: "end",
            status: "completed",
          });
          await answerDraftStream.flush();
        }
        preview = answerDraftStream.updatePreview.mock.lastCall?.[0].text ?? "";
        return { queuedFinal: false };
      });
      await dispatchWithContext({
        context: createContext({
          ctxPayload: createDirectSessionPayload(),
          threadSpec: { id: undefined, scope: "none" },
          replyThreadId: undefined,
        }),
        streamMode: "progress",
        telegramCfg: {
          streaming: { mode: "progress", progress: { toolProgress: true, commandText } },
        },
      });
      expect(preview.match(/Bash/g)).toHaveLength(commandText === "status" ? 1 : 3);
      expect(preview.includes("Bash ×3")).toBe(commandText === "status");
    },
  );

  const plan = [
    { step: "Inspect", status: "completed" as const },
    { step: "Repair", status: "in_progress" as const },
    { step: "Verify", status: "pending" as const },
  ];
  it("keeps a full plan and recent activity after failed named tool items", () => {
    const commandLines = Array.from({ length: 8 }, (_, index) =>
      buildChannelProgressDraftLine(
        {
          event: "item",
          itemKind: "command",
          itemId: `command-${index}`,
          name: "exec",
          status: "failed",
          meta: `command ${index}`,
        },
        { commandText: "raw" },
      ),
    ).filter((line) => line !== undefined);
    const preview = renderTelegramProgressDraftPreview(
      {
        lines: [
          ...["automations", "read", "browser", "custom_command_runner"].map((name) =>
            buildChannelProgressDraftLine({
              event: "item",
              itemKind: "tool",
              itemId: `failed-${name}`,
              name,
              status: "failed",
            })!,
          ),
          ...commandLines,
        ],
        plan,
      },
      { richMessages: true, toolProgress: true, maxLines: 5, maxLineChars: 300 },
    );
    expect(preview.text).toContain("Inspect");
    expect(preview.text).toContain("Repair");
    expect(preview.text).toContain("Verify");
    expect(preview.text).toContain("command 7");
    expect(preview.text).not.toContain("command 0");
    expect(preview.text).not.toContain("Automations");
    expect(preview.text).not.toContain("Browser");
    expect(preview.text).not.toContain("Custom Command Runner");
  });

  it("shows a fresh named failure before newer activity replaces it", () => {
    const failed = buildChannelProgressDraftLine({
      event: "item",
      itemKind: "tool",
      name: "read",
      status: "failed",
    })!;
    const options = { richMessages: false, toolProgress: true, maxLines: 3, maxLineChars: 300 };
    const initial = renderTelegramProgressDraftPreview({ lines: [failed], plan }, options);
    expect(initial.text).toContain("Read");
    expect(initial.text).toContain("Repair");

    const after = renderTelegramProgressDraftPreview(
      {
        lines: [failed, buildChannelProgressDraftLine({ event: "tool", name: "browser" })!],
        plan,
      },
      options,
    );
    expect(after.text).not.toContain("Read");
    expect(after.text).toContain("Browser");
    expect(after.text).toContain("Repair");
  });
});

function mockTurn(run: (params: DispatchReplyWithBufferedBlockDispatcherArgs) => Promise<void>) {
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async (params) => {
    await run(params);
    return { queuedFinal: true };
  });
}

async function deliverReasoningFinal({
  dispatcherOptions,
}: DispatchReplyWithBufferedBlockDispatcherArgs) {
  const [plan] = createStructuredOutboundPayloadPlan([{ text: "hidden", isReasoning: true }]);
  await expectDefined(dispatcherOptions.deliverPrepared, "prepared Telegram delivery")(
    expectDefined(plan, "reasoning plan"),
    { kind: "final" },
  );
}

describeTelegramDispatch("dispatchTelegramMessage reasoning-room-events", () => {
  const reasoningLanes = () =>
    setupDraftStreams({ answerMessageId: 2001, reasoningMessageId: 3001 });
  it("routes prepared typed reasoning-only finals to the reasoning lane when reasoning streams", async () => {
    const { answerDraftStream, reasoningDraftStream } = reasoningLanes();
    mockTurn(deliverReasoningFinal);
    await dispatchWithContext({ context: createReasoningStreamContext() });
    expect(reasoningDraftStream.update).toHaveBeenCalledWith(
      "🧠 _hidden_",
      expect.objectContaining({ onPlatformSendDispatch: expect.any(Function) }),
    );
    expect(answerDraftStream.update).not.toHaveBeenCalled();
    expect(deliverReplies).not.toHaveBeenCalled();
  });

  it("suppresses whitespace-form internal prefixes until one visible final", async () => {
    const { answerDraftStream, reasoningDraftStream } = reasoningLanes();
    mockTurn(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver(
        { text: "< / internal", isReasoning: true },
        { kind: "block" },
      );
      expect(reasoningDraftStream.update).not.toHaveBeenCalled();
      expect(deliverReplies).not.toHaveBeenCalled();
      await dispatcherOptions.deliver({ text: "VISIBLE" }, { kind: "final" });
    });

    await dispatchWithContext({ context: createReasoningStreamContext() });

    expect(reasoningDraftStream.update).not.toHaveBeenCalled();
    expect(answerDraftStream.update).toHaveBeenCalledTimes(1);
    expect(answerDraftStream.update).toHaveBeenCalledWith(
      "VISIBLE",
      expect.objectContaining({ onPlatformSendDispatch: expect.any(Function) }),
    );
    expect(deliverReplies).not.toHaveBeenCalled();
  });

  it("routes prepared typed reasoning-only finals to durable delivery when reasoning is persistent", async () => {
    const sessionKey = "agent:default:telegram:direct:123";
    loadSessionStore.mockReturnValue({
      [sessionKey]: { reasoningLevel: "on" },
    });
    mockTurn(deliverReasoningFinal);
    await dispatchWithContext({
      context: createContext({
        ctxPayload: { SessionKey: sessionKey } as unknown as TelegramMessageContext["ctxPayload"],
      }),
    });
    expectDeliveredReply(0, { text: "🧠 _hidden_" });
    expect(deliverReplies).toHaveBeenCalledTimes(1);
  });

  it("does not persist typed reasoning-only finals in progress stream mode", async () => {
    const { answerDraftStream } = setupDraftStreams({ answerMessageId: 2001 });
    mockTurn(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver(
        { text: "<think>hidden</think>", isReasoning: true },
        { kind: "final" },
      );
    });

    await dispatchWithContext({
      context: createReasoningStreamContext(),
      streamMode: "progress",
    });

    expect(deliverReplies).not.toHaveBeenCalled();
    expect(answerDraftStream.update).not.toHaveBeenCalled();
  });
});
