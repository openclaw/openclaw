import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { resolveCommandAuthorizationAsync } from "openclaw/plugin-sdk/command-auth-native";
import { buildAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import { createFeishuTestRoute } from "./bot.test-support.js";
import { handleFeishuCommentEvent } from "./comment-handler.js";
import { setFeishuRuntime } from "./runtime.js";
import type { FeishuConfig } from "./types.js";

const resolveDriveCommentEventTurnMock = vi.hoisted(() => vi.fn());
const createCommentTypingReactionLifecycleMock = vi.hoisted(() => vi.fn());
const maybeCreateDynamicAgentMock = vi.hoisted(() => vi.fn());
const createFeishuClientMock = vi.hoisted(() => vi.fn(() => ({ request: vi.fn() })));
const deliverCommentThreadTextMock = vi.hoisted(() => vi.fn());
const dispatchInboundMessageMock = vi.hoisted(() => vi.fn());

vi.mock("./monitor.comment.js", () => ({
  resolveDriveCommentEventTurn: resolveDriveCommentEventTurnMock,
}));

vi.mock("./comment-reaction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./comment-reaction.js")>()),
  createCommentTypingReactionLifecycle: createCommentTypingReactionLifecycleMock,
}));

// mock-isolation: comment dispatch must not create real dynamic agents.
vi.mock("./dynamic-agent.js", () => ({ maybeCreateDynamicAgent: maybeCreateDynamicAgentMock }));
// mock-isolation: comment dispatch uses a synthetic client, without network access.
vi.mock("./client.js", () => ({ createFeishuClient: createFeishuClientMock }));
// mock-isolation: capture comment delivery without calling the remote drive API.
vi.mock("./drive.js", () => ({ deliverCommentThreadText: deliverCommentThreadTextMock }));

async function raceWithNextMacrotask<T>(promise: Promise<T>): Promise<T | "pending"> {
  return await Promise.race([
    promise,
    new Promise<"pending">((resolve) => {
      setImmediate(() => resolve("pending"));
    }),
  ]);
}

function buildConfig(overrides: Partial<FeishuConfig> = {}): ClawdbotConfig {
  return {
    channels: {
      feishu: {
        enabled: true,
        dmPolicy: "open",
        allowFrom: ["*"],
        ...overrides,
      },
    },
  } as ClawdbotConfig;
}

let currentRuntimeConfig = buildConfig();

function useRuntime(
  currentCfg = currentRuntimeConfig,
  matchedBy: "binding.channel" | "default" = "default",
) {
  const runtime = createPluginRuntimeMock({
    config: { current: vi.fn(() => currentCfg) },
    channel: {
      routing: {
        buildAgentSessionKey,
        resolveAgentRoute: vi.fn(() =>
          createFeishuTestRoute({
            sessionKey: "agent:main:feishu:direct:ou_sender",
            matchedBy,
          }),
        ),
      },
      inbound: {
        buildContext: buildChannelInboundEventContext,
      },
      reply: { dispatchReplyWithBufferedBlockDispatcher: dispatchInboundMessageMock },
      text: {
        resolveTextChunkLimit: vi.fn(() => 4000),
        resolveChunkMode: vi.fn((): "newline" => "newline"),
        chunkTextWithMode: vi.fn((text: string) => [text]),
      },
      pairing: {
        readAllowFromStore: vi.fn(async () => []),
        upsertPairingRequest: vi.fn(async () => ({ code: "TESTCODE", created: true })),
      },
    },
  });
  setFeishuRuntime(runtime);
  return runtime;
}

function mockTypingReaction(cleanup = vi.fn(async () => {})) {
  createCommentTypingReactionLifecycleMock.mockReturnValue({
    start: vi.fn(async () => {}),
    cleanup,
  });
}

function handleComment(overrides: Partial<Parameters<typeof handleFeishuCommentEvent>[0]> = {}) {
  return handleFeishuCommentEvent({
    cfg: buildConfig(),
    accountId: "default",
    event: { event_id: "evt_1" },
    botOpenId: "ou_bot",
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    ...overrides,
  });
}

describe("handleFeishuCommentEvent", () => {
  afterAll(() => {
    vi.doUnmock("./monitor.comment.js");
    vi.doUnmock("./comment-reaction.js");
    vi.doUnmock("./dynamic-agent.js");
    vi.doUnmock("./client.js");
    vi.doUnmock("./drive.js");
    vi.resetModules();
  });

  function mockCommentTurn(fileType: string, commentId: string, replyId?: string) {
    resolveDriveCommentEventTurnMock.mockResolvedValue({
      eventId: "evt_1",
      messageId: "drive-comment:evt_1",
      commentId,
      replyId,
      fileToken: "doc_token_1",
      fileType,
      isWholeComment: false,
      senderId: "ou_sender",
      senderUserId: "on_sender_user",
      timestamp: "1774951528000",
      isMentioned: true,
      documentTitle: "Project review",
      prompt: "prompt body",
      preview: "prompt body",
      rootCommentText: "root comment",
      targetReplyText: "latest reply",
      senderReplyText: "latest reply",
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dispatchInboundMessageMock.mockResolvedValue({
      queuedFinal: true,
      counts: { tool: 0, block: 0, final: 1 },
    });
    currentRuntimeConfig = buildConfig();
    maybeCreateDynamicAgentMock.mockImplementation(async ({ cfg }) => ({
      created: false,
      updatedCfg: cfg,
    }));
    mockCommentTurn("docx", "comment_1", "reply_1");
    deliverCommentThreadTextMock.mockResolvedValue({
      delivery_mode: "reply_comment",
      reply_id: "r1",
    });

    useRuntime(currentRuntimeConfig, "binding.channel");

    mockTypingReaction();
  });

  it("dispatches a comment-thread inbound context with a routable Feishu origin", async () => {
    const runtime = useRuntime(currentRuntimeConfig, "binding.channel");
    const abortController = new AbortController();
    await handleComment({
      abortSignal: abortController.signal,
    });

    expect(resolveDriveCommentEventTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
    );

    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(dispatchInboundMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({
          From: "feishu:ou_sender",
          To: "comment:docx:doc_token_1:comment_1",
          Surface: "feishu-comment",
          OriginatingChannel: "feishu",
          OriginatingTo: "comment:docx:doc_token_1:comment_1",
          MessageSid: "drive-comment:evt_1",
          MessageThreadId: "reply_1",
        }),
      }),
    );
    expect(runtime.channel.inbound.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        route: {
          agentId: "main",
          sessionKey: "agent:main:feishu:default:direct:comment-doc:docx:doc_token_1",
        },
      }),
    );
  });

  it.each([
    ["bitable", "101", undefined, "comment:bitable:doc_token_1:101"],
    ["bitable", "101", "reply_2", "comment:bitable:doc_token_1:101"],
    ["bitable", "102", undefined, "comment:bitable:doc_token_1:102"],
    ["doc", "101", undefined, "comment-doc:doc:doc_token_1"],
    ["docx", "102", "reply_2", "comment-doc:docx:doc_token_1"],
  ] as const)(
    "routes %s comment %s (reply %s) to the expected conversation",
    async (fileType, commentId, replyId, peerId) => {
      mockCommentTurn(fileType, commentId, replyId);
      await handleComment();
      expect(dispatchInboundMessageMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ctx: expect.objectContaining({
            SessionKey: `agent:main:feishu:default:direct:${peerId}`,
            To: `comment:${fileType}:doc_token_1:${commentId}`,
          }),
        }),
      );
    },
  );

  it.each([
    { name: "textless reply", text: "", author: "ou_sender", named: true, expected: "" },
    { name: "named foreign reply", text: "/status", author: "ou_other", named: true, expected: "" },
    {
      name: "unnamed foreign reply",
      text: "/status",
      author: "ou_other",
      named: false,
      expected: "",
    },
    {
      name: "reply without an author",
      text: "/status",
      author: undefined,
      named: true,
      expected: "",
    },
    {
      name: "sender's named command",
      text: "/status",
      author: "ou_sender",
      named: true,
      expected: "/status",
    },
    {
      name: "sender's unnamed command",
      text: "/status",
      author: "ou_sender",
      named: false,
      expected: "/status",
    },
  ])(
    "preserves sender command attribution for $name",
    async ({ text, author, named, expected }) => {
      const { resolveDriveCommentEventTurn } =
        await vi.importActual<typeof import("./monitor.comment.js")>("./monitor.comment.js");
      resolveDriveCommentEventTurnMock.mockImplementationOnce(resolveDriveCommentEventTurn);
      const replies = [
        {
          reply_id: "root",
          user_id: "ou_other",
          content: { elements: [{ type: "text_run", text_run: { text: "/new" } }] },
        },
        {
          reply_id: "reply_1",
          user_id: author,
          content: { elements: text ? [{ type: "text_run", text_run: { text } }] : [] },
        },
      ];
      createFeishuClientMock.mockReturnValueOnce({
        request: vi.fn(async ({ url }: { url: string }) => ({
          code: 0,
          data: url.includes("/comments/batch_query")
            ? { items: [{ comment_id: "comment_1", reply_list: { replies } }] }
            : { metas: [{ title: "Project review" }] },
        })),
      });
      const cfg = {
        ...buildConfig({ dmPolicy: "allowlist", allowFrom: ["ou_sender"] }),
        commands: { allowFrom: { "*": ["ou_sender"] } },
      };
      useRuntime(cfg, "binding.channel");
      await handleComment({
        cfg,
        event: {
          event_id: "evt_1",
          comment_id: "comment_1",
          reply_id: named ? "reply_1" : undefined,
          notice_meta: {
            notice_type: "add_reply",
            file_token: "doc_token_1",
            file_type: "docx",
            from_user_id: { open_id: "ou_sender" },
          },
        },
      });
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
      const dispatch = dispatchInboundMessageMock.mock.calls[0];
      if (!dispatch) {
        throw new Error("comment was not dispatched");
      }
      const ctx = dispatch[0].ctx;
      expect(
        await resolveCommandAuthorizationAsync({ ctx, cfg, commandAuthorized: false }),
      ).toMatchObject({
        senderId: "ou_sender",
        isAuthorizedSender: true,
      });
      expect(ctx).toMatchObject({
        RawBody: expected,
        CommandBody: expected,
        BodyForCommands: expected,
        SenderId: "ou_sender",
        Surface: "feishu-comment",
      });
      expect(ctx.BodyForAgent).toContain('Original comment text: "/new"');
    },
  );

  it("allows comment senders matched by user_id allowlist entries", async () => {
    await handleComment({
      cfg: buildConfig({ dmPolicy: "allowlist", allowFrom: ["on_sender_user"] }),
    });

    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(deliverCommentThreadTextMock).not.toHaveBeenCalled();
  });

  it("passes the resolved account to dynamic agents and delivers with their refreshed config", async () => {
    const cfg = buildConfig({
      configWrites: false,
      dynamicAgentCreation: { enabled: true },
    });
    const refreshedCfg = buildConfig({ appId: "refreshed_app", appSecret: "test_secret" });
    maybeCreateDynamicAgentMock.mockResolvedValueOnce({ created: true, updatedCfg: refreshedCfg });
    useRuntime(cfg);
    await handleComment({ cfg });

    expect(maybeCreateDynamicAgentMock).toHaveBeenCalledTimes(1);
    expect(maybeCreateDynamicAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ senderOpenId: "ou_sender", accountId: "default" }),
    );
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(createFeishuClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "default", appId: "refreshed_app" }),
    );
  });

  it("drops a comment denied by refreshed dynamic-agent policy", async () => {
    const refreshedCfg = buildConfig({ dmPolicy: "allowlist", allowFrom: ["ou_admin"] });
    useRuntime(refreshedCfg);
    await handleComment();

    expect(maybeCreateDynamicAgentMock).not.toHaveBeenCalled();
    expect(deliverCommentThreadTextMock).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  });

  it("issues a private pairing challenge in the comment thread before dynamic agent creation", async () => {
    const log = vi.fn();
    const cfg = buildConfig({
      dmPolicy: "pairing",
      allowFrom: [],
      dynamicAgentCreation: { enabled: true },
    });
    useRuntime(cfg);
    await handleComment({
      runtime: { log, error: vi.fn(), exit: vi.fn() },
      cfg,
    });

    expect(maybeCreateDynamicAgentMock).not.toHaveBeenCalled();
    expect(deliverCommentThreadTextMock).toHaveBeenCalledTimes(1);
    expect(deliverCommentThreadTextMock).toHaveBeenCalledWith(
      createFeishuClientMock.mock.results[0]?.value,
      {
        file_token: "doc_token_1",
        file_type: "docx",
        comment_id: "comment_1",
        content: [
          "OpenClaw: You need approval to continue.",
          "Share this pairing code privately with the bot owner.",
          "",
          "Your Feishu user id: ou_sender",
          "Pairing code:",
          "```",
          "TESTCODE",
          "```",
          "",
          "For the bot owner: Review the request in Settings → Channels → DM access requests, or approve DM access with:",
          "```",
          "openclaw pairing approve feishu TESTCODE",
          "```",
        ].join("\n"),
        timeoutMs: 30_000,
        is_whole_comment: false,
      },
    );
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("TESTCODE");
    expect(log).toHaveBeenCalledWith("feishu[default]: comment pairing request sender=ou_sender");
  });

  it("always finalizes comment typing cleanup even when dispatch fails", async () => {
    dispatchInboundMessageMock.mockRejectedValueOnce(new Error("dispatch failed"));
    const cleanupTypingReaction = vi.fn(async () => {});
    mockTypingReaction(cleanupTypingReaction);

    await expect(handleComment()).rejects.toThrow("dispatch failed");

    expect(cleanupTypingReaction).toHaveBeenCalledTimes(1);
  });

  it("does not wait for comment typing cleanup before returning", async () => {
    let resolveCleanup: (() => void) | undefined;
    const cleanupTypingReaction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    );
    mockTypingReaction(cleanupTypingReaction);

    const eventPromise = handleComment();

    const status = await raceWithNextMacrotask(eventPromise.then(() => "done"));

    expect(status).toBe("done");
    expect(cleanupTypingReaction).toHaveBeenCalledTimes(1);

    resolveCleanup?.();
    await eventPromise;
  });
});
