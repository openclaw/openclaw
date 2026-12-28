import { DEFAULT_EMOJIS } from "openclaw/plugin-sdk/channel-feedback";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expect, it } from "vitest";
import * as h from "./message-handler.process.test-harness.js";
import { expectReactAckCallAt, getReactionEmojis } from "./message-handler.process.test-helpers.js";

h.registerDiscordProcessTestLifecycle();

const react = h.sendMocksForTest.reactMessageDiscord;
const unmentioned = { shouldRequireMention: false, effectiveWasMentioned: false };
const plainAck: OpenClawConfig = { messages: { statusReactions: { enabled: false } } };
type DeferredResult = Partial<Awaited<ReturnType<typeof h.dispatchInboundMessageForTest>>>;

async function defer(
  overrides: Parameters<typeof h.createAutomaticSourceDeliveryContext>[0] = {},
  result: DeferredResult = {},
) {
  h.dispatchInboundMessageForTest.mockResolvedValueOnce({
    ...h.createNoQueuedDispatchResult(),
    deferredToActiveRun: "steer",
    ...result,
  });
  await h.runProcessDiscordMessage(await h.createAutomaticSourceDeliveryContext(overrides));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

it.each([
  ["server channel", () => unmentioned],
  ["DM", () => h.createDirectMessageContextOverrides()],
  ["group DM", () => ({ ...unmentioned, isGuildMessage: false, isGroupDm: true })],
])("marks a message that joined the active run in a %s", async (_chat, overrides) => {
  await defer(overrides());
  expect(getReactionEmojis()).toEqual(["👍"]);
  expectReactAckCallAt(0, "👍", { channelId: "c1", messageId: "1001" });
});

it.each([
  ["status", {}],
  ["plain", plainAck],
])("keeps the %s acknowledgement on a joined message", async (_kind, cfg) => {
  await defer({ cfg });
  expect(getReactionEmojis()).toEqual(["👀"]);
  expect(h.sendMocksForTest.removeReactionDiscord).not.toHaveBeenCalled();
});

it.each([
  ["status", {}],
  ["plain", plainAck],
])("marks a joined message when Discord refused the %s acknowledgement", async (_kind, cfg) => {
  react.mockImplementation(async (_channel, _message, emoji) => {
    if (emoji === "👀") {
      throw new Error("Unknown Emoji");
    }
  });
  try {
    await defer({ cfg });
    expect(getReactionEmojis().at(-1)).toBe("👍");
    expect(getReactionEmojis()).not.toContain(DEFAULT_EMOJIS.error);
  } finally {
    react.mockImplementation(async () => {});
  }
});

it("waits for a slow acknowledgement before deciding", async () => {
  let finishAck = () => {};
  react.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishAck = resolve;
      }),
  );
  await defer({ cfg: plainAck });
  finishAck();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  expect(getReactionEmojis()).toEqual(["👀"]);
});

it.each<[string, Parameters<typeof defer>[0], DeferredResult?]>([
  ["a queued message", {}, { deferredToActiveRun: "followup" }],
  ["a normal turn", {}, { deferredToActiveRun: undefined }],
  ["a denied send policy", {}, { sendPolicyDenied: true }],
  ["message-tool-only delivery", {}, { sourceReplyDeliveryMode: "message_tool_only" }],
  ["a room event", { inboundEventKind: "room_event" }],
  ["scope off", { ackReactionScope: "off" }],
  ["scope direct", { ackReactionScope: "direct" }],
  ["an empty ackReaction", { cfg: { messages: { ackReaction: "" } } }],
  [
    "an empty account ackReaction",
    { cfg: { channels: { discord: { accounts: { default: { ackReaction: "" } } } } } },
  ],
])("adds no joined reaction for %s", async (_case, overrides, result) => {
  await defer({ ...unmentioned, ...overrides }, result);
  expect(react).not.toHaveBeenCalled();
});

it("finishes the turn when the joined reaction fails", async () => {
  react.mockRejectedValueOnce(new Error("Missing Permissions"));
  await expect(defer(unmentioned)).resolves.toBeUndefined();
  expect(getReactionEmojis()).toEqual(["👍"]);
  const reactionLogs = h.logVerboseForTest.mock.calls
    .flat()
    .filter((line) => /ack|reaction/.test(line));
  expect(reactionLogs).toEqual([
    "discord joined reaction failed target=c1/1001: Error: Missing Permissions",
  ]);
});

it("shows no joined reaction when the run failed", async () => {
  h.readAgentRunTerminalOutcomeForTest.mockReturnValueOnce("failed");
  await defer(unmentioned);
  expect(react).not.toHaveBeenCalled();
});
