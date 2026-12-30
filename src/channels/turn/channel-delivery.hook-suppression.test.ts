import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createRuntimeChannel } from "../../plugins/runtime/runtime-channel.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createCtx, expectDispatched } from "./run-channel-turn.delivery.test-helpers.js";
import type { ChannelTurnDeliveryAdapter } from "./types.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-channel-hook-suppression-");

afterEach(resetGlobalHookRunner);

it.each([
  {
    hookName: "reply_payload_sending",
    effect: { cancel: true },
    reason: "cancelled_by_reply_payload_sending_hook",
  },
  {
    hookName: "reply_payload_sending",
    effect: { payload: { text: "" } },
    reason: "empty_after_reply_payload_sending_hook",
  },
  {
    hookName: "message_sending",
    effect: { content: "" },
    reason: "empty_after_message_sending_hook",
  },
])("sends only the surviving reply after $reason", async ({ hookName, effect, reason }) => {
  const suppressedText = "remove this reply";
  const deliveredText = "keep this reply";
  const store = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:hook-suppression";
  const deliver = vi.fn(async (_payload: ReplyPayload) => ({ messageIds: ["sent-1"] }));
  const onDelivered = vi.fn<NonNullable<ChannelTurnDeliveryAdapter["onDelivered"]>>();
  const messageSent = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName,
        handler: (event) => {
          const { content, payload } = event as { content?: string; payload?: ReplyPayload };
          return (content ?? payload?.text) === suppressedText ? effect : undefined;
        },
      },
      { hookName: "message_sent", handler: messageSent },
    ]),
  );
  const runtime = createRuntimeChannel({
    dispatchReplyFromConfig: async ({ dispatcher }) => {
      dispatcher.sendFinalReply({ text: suppressedText });
      dispatcher.sendFinalReply({ text: deliveredText });
      return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
    },
  });
  const result = await runtime.inbound.dispatch({
    cfg: { session: { store } },
    channel: "telegram",
    route: { agentId: "main", sessionKey },
    ctxPayload: createCtx({ Provider: "telegram", Surface: "telegram", SessionKey: sessionKey }),
    record: { createIfMissing: false },
    delivery: { deliver, observeMessageSent: true, onDelivered },
  });

  expectDispatched(result);
  expect(deliver.mock.calls.map(([payload]) => payload.text)).toEqual([deliveredText]);
  expect(messageSent.mock.calls.map(([event]) => event)).toMatchObject([
    { content: deliveredText, messageId: "sent-1", success: true },
  ]);
  expect(onDelivered.mock.calls.map((call) => call[2])).toMatchObject([
    { visibleReplySent: false, suppression: { reason } },
    { messageIds: ["sent-1"] },
  ]);
});
