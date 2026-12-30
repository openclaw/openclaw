import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConfig, OpenClawConfig } from "../../runtime-api.js";
import { sendMSTeamsMessages } from "../messenger.js";
import { createMockApp } from "../messenger.test-helpers.js";
import { getMSTeamsTestRuntimeState } from "../monitor-handler.test-helpers.js";
import { createMSTeamsReplayContext } from "../replay-context.js";
import type { createMSTeamsReplyDispatcher } from "../reply-dispatcher.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import { recordMSTeamsSentMessage } from "../sent-message-cache.js";
import * as participation from "../thread-participation-cache.js";
import {
  clearMSTeamsThreadParticipationCache,
  recordMSTeamsThreadParticipation,
} from "../thread-participation-cache.js";
import { createMSTeamsMessageHandler } from "./message-handler.js";
import {
  buildChannelActivity,
  channelConversationId,
  createMessageHandlerDeps,
  createTurnContext,
} from "./message-handler.test-support.js";

type DispatcherParams = Pick<
  Parameters<typeof createMSTeamsReplyDispatcher>[0],
  "app" | "context" | "conversationRef" | "onSentMessageIds" | "replyStyle"
>;
const dispatcherCalls = vi.hoisted(() => [] as DispatcherParams[]);

vi.mock("../reply-dispatcher.js", () => ({
  createMSTeamsReplyDispatcher: (params: DispatcherParams) => {
    dispatcherCalls.push(params);
    return {
      dispatcherOptions: {},
      delivery: { deliver: vi.fn(async () => undefined) },
      replyOptions: {},
    };
  },
}));

vi.mock("../graph-thread.js", () => ({
  fetchChannelMessage: vi.fn(async () => undefined),
  fetchThreadReplies: vi.fn(async () => []),
  fetchChatMessageText: vi.fn(async () => undefined),
  buildThreadContext: vi.fn(() => []),
  stripHtmlFromTeamsMessage: vi.fn((value: string) => value),
}));

vi.mock("../team-identity.js", () => ({
  resolveTeamGroupId: vi.fn(async () => "group-1"),
}));

const dispatch = getMSTeamsTestRuntimeState().dispatchReplyWithBufferedBlockDispatcher;
let sequence = 0;

function conversation(root: string) {
  return { id: `${channelConversationId};messageid=${root}`, conversationType: "channel" };
}

function setup(config: MSTeamsConfig = {}, defaults?: OpenClawConfig["channels"]) {
  const cfg: OpenClawConfig = {
    channels: {
      ...defaults,
      msteams: {
        groupPolicy: "open",
        requireMention: true,
        implicitMentions: { threadParticipation: true },
        ...config,
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  const { deps } = createMessageHandlerDeps(cfg);
  const handler = createMSTeamsMessageHandler(deps);
  const handle = (input: Partial<MSTeamsTurnContext["activity"]>) =>
    handler(createTurnContext(buildChannelActivity({ id: `msg-${++sequence}`, ...input })));
  return { cfg, handle, handler };
}

async function botRepliesInThread(
  handle: ReturnType<typeof setup>["handle"],
  root: string,
  input: Partial<MSTeamsTurnContext["activity"]> = {},
) {
  await handle({ conversation: conversation(root), ...input });
  expect(dispatch).toHaveBeenCalledTimes(1);
  dispatcherCalls.at(-1)?.onSentMessageIds?.([`bot-reply-${sequence}`]);
  dispatch.mockClear();
}

describe("Teams follow-ups in channel threads the bot replied in", () => {
  beforeEach(() => {
    dispatch.mockClear();
    dispatcherCalls.length = 0;
    clearMSTeamsThreadParticipationCache();
  });
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("admits an unmentioned follow-up in the same thread", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);

    await handle({ conversation: conversation(root), entities: [], text: "and one more thing" });

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("admits a follow-up when the only answer came from a proactive threaded send", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await handle({ conversation: conversation(root) });
    dispatch.mockClear();
    await sendMSTeamsMessages({
      accountId: "default",
      replyStyle: "thread",
      recordThreadParticipation: true,
      app: createMockApp({ createFn: async () => ({ id: `tool-reply-${sequence}` }) }),
      conversationRef: {
        serviceUrl: "https://smba.trafficmanager.net/amer/",
        user: { id: "user-id" },
        agent: { id: "bot-id" },
        conversation: { id: channelConversationId, conversationType: "channel" },
        threadId: root,
      },
      messages: [{ text: "answer from the message tool" }],
    });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("applies the participation setting that is current at admission", async () => {
    const { cfg, handle } = setup();
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);
    const lookup = participation.hasMSTeamsThreadParticipationWithPersistence;
    vi.spyOn(participation, "hasMSTeamsThreadParticipationWithPersistence").mockImplementationOnce(
      async (params) => {
        const joined = await lookup(params);
        expect(joined).toBe(true);
        setRuntimeConfigSnapshot({
          channels: {
            ...cfg.channels,
            msteams: {
              ...cfg.channels?.msteams,
              implicitMentions: { threadParticipation: false },
            },
          },
        });
        return joined;
      },
    );

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("still requires a mention in threads the bot has not replied in", async () => {
    const { handle } = setup();
    await botRepliesInThread(handle, `human-root-${++sequence}`);

    await handle({
      conversation: conversation(`other-root-${++sequence}`),
      entities: [],
      text: "people talking among themselves",
    });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not join the thread when replies go top-level", async () => {
    const { handle } = setup({ replyStyle: "top-level" });
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not record participation when nothing was sent", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await handle({ conversation: conversation(root) });
    dispatcherCalls.at(-1)?.onSentMessageIds?.([]);
    dispatch.mockClear();

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { name: "unset", msteams: undefined, shared: undefined, admitted: false },
    { name: "only the shared default is true", msteams: undefined, shared: true, admitted: false },
    { name: "Teams opts out", msteams: false, shared: true, admitted: false },
    { name: "Teams opts in", msteams: true, shared: false, admitted: true },
  ])("requires a Teams opt-in: $name", async ({ msteams, shared, admitted }) => {
    const { handle } = setup(
      { implicitMentions: { threadParticipation: msteams } },
      { defaults: { implicitMentions: { threadParticipation: shared } } },
    );
    const root = `human-root-${++sequence}`;
    recordMSTeamsThreadParticipation({
      accountId: "default",
      botId: "bot-id",
      conversationId: channelConversationId,
      threadId: root,
    });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).toHaveBeenCalledTimes(admitted ? 1 : 0);
  });

  it("joins a thread only through replies sent after the opt-in", async () => {
    const { cfg, handle } = setup({ implicitMentions: undefined });
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);
    setRuntimeConfigSnapshot({
      channels: {
        msteams: { ...cfg.channels?.msteams, implicitMentions: { threadParticipation: true } },
      },
    });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });
    expect(dispatch).not.toHaveBeenCalled();

    await botRepliesInThread(handle, root);
    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("does not join the thread through a private targeted reply", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root, { recipient: { id: "bot-id", isTargeted: true } });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { style: "thread", targeted: true, audience: "private" },
    { style: "top-level", targeted: true, audience: "private" },
    { style: "top-level", targeted: false, audience: "public" },
  ] as const)(
    "sends a recovered $style reply to a $audience message to its $audience audience",
    async ({ style, targeted }) => {
      const create = vi.fn(async () => ({ id: "public-reply" }));
      const createTargeted = vi.fn(async () => ({ id: "private-reply" }));
      const app = createMockApp({ createFn: create, createTargetedFn: createTargeted });
      const { handler } = setup({ replyStyle: style });
      const root = `human-root-${++sequence}`;
      const incoming = buildChannelActivity({
        id: `msg-${++sequence}`,
        conversation: conversation(root),
        recipient: { id: "bot-id", ...(targeted ? { isTargeted: true } : {}) },
        serviceUrl: "https://smba.trafficmanager.net/amer/",
      });
      await handler(createMSTeamsReplayContext(incoming, app, { cloud: "Public" }));
      const { context, conversationRef, replyStyle } = dispatcherCalls.at(-1)!;

      await sendMSTeamsMessages({
        app,
        context,
        conversationRef,
        replyStyle,
        messages: [{ text: "answer" }],
      });

      expect(createTargeted).toHaveBeenCalledTimes(targeted ? 1 : 0);
      expect(create).toHaveBeenCalledTimes(targeted ? 0 : 1);
    },
  );

  it("keeps an unmentioned private message gated in a joined thread", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);

    await handle({
      conversation: conversation(root),
      entities: [],
      recipient: { id: "bot-id", isTargeted: true },
      text: "private follow-up",
    });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps private messages out of the public thread's history and session", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    const target = { conversation: conversation(root) };
    const recipient = { id: "bot-id", isTargeted: true };
    const lastContext = () => dispatch.mock.calls.at(-1)![0].ctx;
    const history = () => JSON.stringify([lastContext().Body, lastContext().InboundHistory]);
    await botRepliesInThread(handle, root);
    await handle({ ...target, recipient, entities: [], text: "private note" });
    expect(dispatch).not.toHaveBeenCalled();

    await handle({ ...target, entities: [], text: "public follow-up" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(history()).not.toContain("private note");
    const publicSession = lastContext().SessionKey;

    await handle({ ...target, recipient, text: "private question" });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(history()).toContain("private note");
    expect(lastContext().SessionKey).toBe(`${publicSession}:private:user-aad`);

    await handle({
      ...target,
      recipient,
      from: { id: "other-id", aadObjectId: "other-aad", name: "Other User" },
      text: "another person's question",
    });
    expect(history()).not.toContain("private note");
    expect(lastContext().SessionKey).toBe(`${publicSession}:private:other-aad`);
  });

  it("does not carry participation over to a replacement bot", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);

    await handle({
      conversation: conversation(root),
      entities: [],
      recipient: { id: "replacement-bot-id" },
      text: "follow-up",
    });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps requireMentionInBotThreads strict after bot-thread ownership expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { handle } = setup({ requireMentionInBotThreads: true });
    const root = `bot-root-${++sequence}`;
    recordMSTeamsSentMessage(channelConversationId, root, {
      accountId: "default",
      botId: "bot-id",
    });
    await botRepliesInThread(handle, root);

    vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
    await handle({ conversation: conversation(root), entities: [], text: "two days later" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("applies a strict bot-thread policy that arrives during the lookup", async () => {
    const { cfg, handle } = setup();
    const root = `bot-root-${++sequence}`;
    const scope = { accountId: "default", botId: "bot-id" };
    recordMSTeamsSentMessage(channelConversationId, root, scope);
    recordMSTeamsSentMessage(channelConversationId, root, { accountId: "default" });
    await botRepliesInThread(handle, root);
    const lookup = participation.hasMSTeamsThreadParticipationWithPersistence;
    vi.spyOn(participation, "hasMSTeamsThreadParticipationWithPersistence").mockImplementationOnce(
      async (params) => {
        const joined = await lookup(params);
        expect(joined).toBe(true);
        setRuntimeConfigSnapshot({
          channels: { msteams: { ...cfg.channels?.msteams, requireMentionInBotThreads: true } },
        });
        return joined;
      },
    );

    await handle({
      conversation: conversation(root),
      entities: [],
      replyToId: root,
      text: "follow-up",
    });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps participation past the 24-hour sent-message window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    recordMSTeamsThreadParticipation({
      accountId: "default",
      botId: "bot-id",
      conversationId: channelConversationId,
      threadId: root,
    });

    vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
    await handle({ conversation: conversation(root), entities: [], text: "two days later" });

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps participation scoped to the account", async () => {
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    recordMSTeamsThreadParticipation({
      accountId: "other-account",
      botId: "bot-id",
      conversationId: channelConversationId,
      threadId: root,
    });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });
});
