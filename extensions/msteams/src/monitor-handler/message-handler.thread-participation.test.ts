import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConfig, OpenClawConfig } from "../../runtime-api.js";
import { getMSTeamsTestRuntimeState } from "../monitor-handler.test-helpers.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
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

type DispatcherParams = { onSentMessageIds?: (ids: string[]) => void };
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
      msteams: { groupPolicy: "open", requireMention: true, ...config },
    },
  };
  const { deps } = createMessageHandlerDeps(cfg);
  const handler = createMSTeamsMessageHandler(deps);
  const handle = (input: Partial<MSTeamsTurnContext["activity"]>) =>
    handler(createTurnContext(buildChannelActivity({ id: `msg-${++sequence}`, ...input })));
  return { handle };
}

/** A mentioned message in `root`, answered by the bot with one message. */
async function botRepliesInThread(handle: ReturnType<typeof setup>["handle"], root: string) {
  await handle({ conversation: conversation(root) });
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

  it("honors channels.defaults.implicitMentions.threadParticipation=false", async () => {
    const defaults = { implicitMentions: { threadParticipation: false } };
    const { handle } = setup({}, { defaults });
    const root = `human-root-${++sequence}`;
    await botRepliesInThread(handle, root);

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps participation past the 24-hour sent-message window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { handle } = setup();
    const root = `human-root-${++sequence}`;
    recordMSTeamsThreadParticipation({
      accountId: "default",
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
      conversationId: channelConversationId,
      threadId: root,
    });

    await handle({ conversation: conversation(root), entities: [], text: "follow-up" });

    expect(dispatch).not.toHaveBeenCalled();
  });
});
