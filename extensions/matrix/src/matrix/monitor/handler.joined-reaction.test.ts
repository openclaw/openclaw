import { shouldAckReaction } from "openclaw/plugin-sdk/channel-feedback";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import type { CoreConfig, MatrixConfig } from "../../types.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixReactionEvent,
  createMatrixTextMessageEvent,
} from "./handler.test-helpers.js";
import { EventType } from "./types.js";

const ROOM = "!room:example.org";
const MESSAGE = "$joined";

type DeferredResult = {
  deferredToActiveRun?: "steer" | "followup";
  sendPolicyDenied?: boolean;
  sourceReplyDeliveryMode?: "message_tool_only";
};

function setup(
  options: {
    group?: boolean;
    messages?: CoreConfig["messages"];
    matrix?: MatrixConfig;
    result?: DeferredResult;
  } = {},
) {
  const sendEvent = vi.fn(async (..._args: unknown[]) => "$reaction");
  const enqueueSystemEvent = vi.fn();
  const logVerboseMessage = vi.fn();
  const dispatchInboundMessage = vi.fn(async () => ({
    queuedFinal: false,
    counts: { final: 0, block: 0, tool: 0 },
    deferredToActiveRun: "steer" as const,
    ...options.result,
  }));
  const { handler } = createMatrixHandlerTestHarness({
    cfg: {
      messages: options.messages,
      channels: { matrix: { dm: { allowFrom: ["*"] }, ...options.matrix } },
    } satisfies CoreConfig,
    client: {
      sendEvent,
      sendReadReceipt: vi.fn(async () => {}),
      prepareForOneOff: vi.fn(async () => {}),
    },
    isDirectMessage: !options.group,
    roomsConfig: { [ROOM]: { requireMention: false } },
    mentionRegexes: [/@bot/i],
    shouldAckReaction,
    dispatchInboundMessage,
    logVerboseMessage,
    system: { enqueueSystemEvent },
  });
  const receive = async (body = "also check the logs") => {
    await handler(ROOM, createMatrixTextMessageEvent({ eventId: MESSAGE, body }));
    await vi.dynamicImportSettled();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(dispatchInboundMessage).toHaveBeenCalledOnce();
  };
  const reactions = () =>
    sendEvent.mock.calls
      .filter((call) => call[1] === EventType.Reaction)
      .map((call) => (call[2] as { "m.relates_to": unknown })["m.relates_to"]);
  return {
    handler,
    sendEvent,
    enqueueSystemEvent,
    logVerboseMessage,
    dispatchInboundMessage,
    receive,
    reactions,
  };
}

const annotation = (key: string) => ({ rel_type: "m.annotation", event_id: MESSAGE, key });

describe("Matrix joined reaction", () => {
  beforeEach(() => {
    installMatrixMonitorTestRuntime();
  });

  it.each([{ group: false }, { group: true }])(
    "marks a message that joined the running task: %j",
    async ({ group }) => {
      const { receive, reactions } = setup({ group });
      await receive();
      expect(reactions()).toEqual([annotation("👍")]);
    },
  );

  it("keeps a landed acknowledgement as the only reaction", async () => {
    const { receive, reactions } = setup({ group: true, messages: { ackReaction: "👀" } });
    await receive("@bot also check the logs");
    expect(reactions()).toEqual([annotation("👀")]);
  });

  it("marks the message when the acknowledgement failed to send", async () => {
    const { receive, reactions, sendEvent } = setup({
      group: true,
      messages: { ackReaction: "👀" },
    });
    sendEvent.mockRejectedValueOnce(new Error("M_LIMIT_EXCEEDED"));
    await receive("@bot also check the logs");
    expect(reactions()).toEqual([annotation("👀"), annotation("👍")]);
  });

  it.each<Parameters<typeof setup>[0]>([
    { result: { deferredToActiveRun: "followup" } },
    { result: { deferredToActiveRun: undefined } },
    { result: { sendPolicyDenied: true } },
    { result: { sourceReplyDeliveryMode: "message_tool_only" } },
    { messages: { ackReaction: "" } },
    { matrix: { ackReaction: "" } },
    { messages: { ackReactionScope: "off" } },
    { messages: { ackReactionScope: "group-all" } },
    { group: true, messages: { ackReactionScope: "direct" } },
    { matrix: { ackReactionScope: "none" } },
    { matrix: { accounts: { ops: { ackReactionScope: "group-all" } } } },
  ])("adds no reaction: %j", async (options) => {
    const { receive, reactions } = setup(options);
    await receive();
    expect(reactions()).toEqual([]);
  });

  it("lets an account restore the default scope", async () => {
    const { receive, reactions } = setup({
      messages: { ackReactionScope: "off" },
      matrix: { accounts: { ops: { ackReactionScope: "group-mentions" } } },
    });
    await receive();
    expect(reactions()).toEqual([annotation("👍")]);
  });

  it("completes the turn when the reaction fails", async () => {
    const { receive, reactions, sendEvent, logVerboseMessage } = setup();
    sendEvent.mockRejectedValueOnce(new Error("M_FORBIDDEN"));
    await receive();
    expect(reactions()).toEqual([annotation("👍")]);
    expect(logVerboseMessage).toHaveBeenCalledWith("matrix: joined reaction failed");
  });

  it("ignores the bot's own reaction when the homeserver echoes it", async () => {
    const { handler, receive, enqueueSystemEvent, dispatchInboundMessage } = setup();
    await receive();
    await handler(
      ROOM,
      createMatrixReactionEvent({
        eventId: "$reaction",
        targetEventId: MESSAGE,
        key: "👍",
        sender: "@bot:example.org",
      }),
    );
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(dispatchInboundMessage).toHaveBeenCalledOnce();
  });
});
