import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

type DispatchParams = {
  replyOptions?: Record<string, unknown> & {
    onItemEvent?: (payload: unknown) => Promise<unknown> | unknown;
    onToolStart?: (payload: unknown) => Promise<unknown> | unknown;
  };
  delivery: {
    deliver: (payload: { text?: string }, info: { kind: "tool" | "block" | "final" }) => unknown;
  };
};

const draftStream = vi.hoisted(() => ({
  update: vi.fn(),
  updateAssistantText: vi.fn(),
  flush: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
  seal: vi.fn(async () => {}),
  discardPending: vi.fn(async () => {}),
  deleteCurrentMessage: vi.fn(async () => {}),
  forceNewMessage: vi.fn(async () => {}),
  settleBoundaries: vi.fn(async () => {}),
  findPostAfter: vi.fn(async () => undefined),
  postId: vi.fn(() => undefined),
  resolveFinalText: vi.fn((text: string) => ({
    kind: "full" as const,
    text,
    publishedParts: [],
  })),
}));
const createDraftStreamMock = vi.hoisted(() => vi.fn((_params: unknown) => draftStream));
vi.mock("./draft-stream.js", () => ({ createMattermostDraftStream: createDraftStreamMock }));

const { dispatchMattermostInteractionReply } = await import("./monitor-interaction-dispatch.js");

function createHarness(params: { streamingMode: "off" | "partial" | "block" | "progress" }) {
  let dispatched: DispatchParams | undefined;
  const dispatch = vi.fn(async (value: DispatchParams) => {
    dispatched = value;
    await value.replyOptions?.onItemEvent?.(
      projectAgentToolActivity({ toolCallId: "exec-1", name: "exec", phase: "start" }),
    );
  });
  const monitor = {
    account: {
      accountId: "main",
      streamingMode: params.streamingMode,
      config: { streaming: { mode: params.streamingMode, progress: { toolProgress: true } } },
    },
    cfg: {},
    client: {},
    core: {
      channel: {
        inbound: { dispatch },
        text: {
          resolveChunkMode: () => "length",
          chunkMarkdownTextWithMode: (text: string) => (text ? [text] : []),
          convertMarkdownTables: (text: string) => text,
        },
      },
    },
    runtime: { log: vi.fn(), error: vi.fn() },
    logVerboseMessage: vi.fn(),
  };
  const eventPlan = {
    channelId: "chan-1",
    kind: "direct",
    to: "channel:chan-1",
    route: { agentId: "main", dmScope: "main", sessionKey: "agent:main:main" },
    thread: { effectiveReplyToId: undefined, sessionKey: "agent:main:main" },
    createReplyPlan: () => ({
      textLimit: 4000,
      tableMode: "off",
      replyPipeline: {},
      replyOptions: { disableBlockStreaming: false },
    }),
  };
  const run = async (kind: "button-click" | "model picker") => {
    await dispatchMattermostInteractionReply(monitor as never, eventPlan as never, {
      ctxPayload: {} as never,
      interactionMessageSid: "interaction-1",
      sourcePostId: "post-1",
      kind,
    });
    return dispatched;
  };
  return { run, dispatch };
}

describe("dispatchMattermostInteractionReply progress previews", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows tool progress for a button-started turn in progress mode", async () => {
    const { run } = createHarness({ streamingMode: "progress" });
    const dispatched = await run("button-click");

    expect(createDraftStreamMock).toHaveBeenCalledTimes(1);
    expect(createDraftStreamMock.mock.calls[0]?.[0]).toMatchObject({
      channelId: "chan-1",
      rootId: undefined,
    });
    expect(dispatched?.replyOptions).toMatchObject({
      progressPreambleEnabled: true,
      disableBlockStreaming: true,
      suppressDefaultToolProgressMessages: true,
    });
    expect(draftStream.update).toHaveBeenCalled();
    expect(String(draftStream.update.mock.calls.at(-1)?.[0])).toMatch(/exec/i);
  });

  it("stops the draft stream after the turn ends", async () => {
    const { run } = createHarness({ streamingMode: "progress" });
    await run("button-click");

    expect(draftStream.stop).toHaveBeenCalledTimes(1);
  });

  it("does not create a preview when streaming is off", async () => {
    const { run } = createHarness({ streamingMode: "off" });
    const dispatched = await run("button-click");

    expect(createDraftStreamMock).not.toHaveBeenCalled();
    expect(draftStream.update).not.toHaveBeenCalled();
    expect(dispatched?.replyOptions).toMatchObject({
      progressPreambleEnabled: false,
      disableBlockStreaming: false,
    });
  });

  it("keeps model picker confirmations out of the preview lifecycle", async () => {
    const { run } = createHarness({ streamingMode: "progress" });
    const dispatched = await run("model picker");

    expect(createDraftStreamMock).not.toHaveBeenCalled();
    expect(dispatched?.replyOptions).not.toHaveProperty("progressPreambleEnabled");
  });
});
