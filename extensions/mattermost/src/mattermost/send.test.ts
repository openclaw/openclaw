import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import {
  chunkMarkdownTextWithMode,
  resolveChunkMode,
  resolveTextChunkLimit,
} from "openclaw/plugin-sdk/reply-chunking";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setMattermostRuntime } from "../runtime.js";
import type * as Client from "./client.js";
import type { MattermostSendResult } from "./send.js";

let sendMessageMattermost: typeof import("./send.js").sendMessageMattermost;
const TEST_CFG = {};

const mockState = vi.hoisted(() => ({
  currentConfig: vi.fn(() => ({})),
  loadOutboundMediaFromUrl: vi.fn(),
  recordActivity: vi.fn(),
  resolveMattermostAccount: vi.fn<() => ReturnType<typeof makeAccount>>(),
  createMattermostClient: vi.fn(),
  createMattermostDirectChannelWithRetry:
    vi.fn<typeof Client.createMattermostDirectChannelWithRetry>(),
  createMattermostPost: vi.fn<typeof Client.createMattermostPost>(),
  fetchMattermostChannelByName: vi.fn(),
  fetchMattermostMe: vi.fn(),
  fetchMattermostUser: vi.fn(),
  fetchMattermostUserTeams: vi.fn(),
  fetchMattermostUserByUsername: vi.fn(),
  uploadMattermostFile: vi.fn<typeof Client.uploadMattermostFile>(),
}));

function makeAccount(botToken: string, config = {}) {
  return { accountId: "default", botToken, baseUrl: "https://mattermost.example.com", config };
}

vi.mock("../../runtime-api.js", () => ({
  loadOutboundMediaFromUrl: mockState.loadOutboundMediaFromUrl,
}));

vi.mock("./runtime-api.js", () => ({
  loadOutboundMediaFromUrl: mockState.loadOutboundMediaFromUrl,
}));

vi.mock("./accounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accounts.js")>()),
  resolveMattermostAccount: mockState.resolveMattermostAccount,
}));

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createMattermostClient: mockState.createMattermostClient,
  createMattermostDirectChannelWithRetry: mockState.createMattermostDirectChannelWithRetry,
  createMattermostPost: mockState.createMattermostPost,
  fetchMattermostChannelByName: mockState.fetchMattermostChannelByName,
  fetchMattermostMe: mockState.fetchMattermostMe,
  fetchMattermostUser: mockState.fetchMattermostUser,
  fetchMattermostUserTeams: mockState.fetchMattermostUserTeams,
  fetchMattermostUserByUsername: mockState.fetchMattermostUserByUsername,
  uploadMattermostFile: mockState.uploadMattermostFile,
}));

beforeAll(async () => ({ sendMessageMattermost } = await import("./send.js")));

let defaultAccountSequence = 0;

beforeEach(() => {
  vi.resetAllMocks();
  setMattermostRuntime(
    createPluginRuntimeMock({
      config: { current: mockState.currentConfig },
      channel: {
        activity: { record: mockState.recordActivity },
        text: { chunkMarkdownTextWithMode, resolveChunkMode, resolveTextChunkLimit },
      },
    }),
  );
  mockState.currentConfig.mockReturnValue({});
  mockState.resolveMattermostAccount.mockReturnValue(
    makeAccount("mattermost-cache-" + defaultAccountSequence++),
  );
  mockState.createMattermostClient.mockImplementation(({ baseUrl, botToken }) => ({
    baseUrl,
    token: botToken,
  }));
  mockState.createMattermostPost.mockResolvedValue({ id: "post-id" });
  mockState.createMattermostDirectChannelWithRetry.mockResolvedValue({ id: "dm-channel-id" });
  mockState.fetchMattermostMe.mockResolvedValue({ id: "bot-id" });
  mockState.fetchMattermostUserTeams.mockResolvedValue([{ id: "team-1" }]);
  mockState.fetchMattermostChannelByName.mockResolvedValue({ id: "town-square" });
  mockState.uploadMattermostFile.mockResolvedValue({ id: "file-1" });
  mockState.loadOutboundMediaFromUrl.mockResolvedValue({
    buffer: Buffer.from("file"),
  });
});

describe("sendMessageMattermost", () => {
  it("keeps a named link whole when splitting a file caption at the default limit", async () => {
    const prose = "The finance team reviewed the April totals and approved the revised figures. "
      .repeat(54)
      .slice(0, 3980);
    const prefix = prose.slice(0, prose.lastIndexOf(" "));
    const link = "[the final quarterly budget workbook](https://reports.example.test/budget/april)";
    mockState.createMattermostPost
      .mockResolvedValueOnce({ id: "caption-first" })
      .mockResolvedValueOnce({ id: "caption-rest" });

    const result = await sendMessageMattermost(
      "channel:town-square",
      `${prefix} ${link} before signing.`,
      {
        cfg: TEST_CFG,
        mediaUrl: "https://example.com/report.pdf",
        replyToId: "root-post",
      },
    );

    const posts = mockState.createMattermostPost.mock.calls.map(([, post]) => post);
    expect(posts.map((post) => post.message)).toEqual([prefix, `${link} before signing.`]);
    expect(posts.every((post) => post.message.length <= 4000)).toBe(true);
    expect(posts.map((post) => post.fileIds)).toEqual([["file-1"], undefined]);
    expect(posts.map((post) => post.rootId)).toEqual(["root-post", "root-post"]);
    expect(mockState.uploadMattermostFile).toHaveBeenCalledTimes(1);
    expect(result.receipt.platformMessageIds).toEqual(["caption-first", "caption-rest"]);
  });

  it.each<[number, string, string]>([
    [404, "Not Found", "missing channel"],
    [503, "Service Unavailable", "upstream returned 404"],
  ])("preserves named-channel resolution failure %s", async (status, statusText, message) => {
    const error = new Error(`Mattermost API ${status} ${statusText}: ${message}`);
    mockState.fetchMattermostUserTeams.mockResolvedValueOnce([
      { id: "team-first" },
      { id: "team-second" },
    ]);
    mockState.fetchMattermostChannelByName.mockRejectedValue(error);
    const sending = sendMessageMattermost("#release-alerts", "hello", { cfg: TEST_CFG });
    if (status === 404) {
      await expect(sending).rejects.toThrow(
        'Mattermost channel "#release-alerts" not found in any team',
      );
    } else {
      await expect(sending).rejects.toBe(error);
    }
    expect(mockState.fetchMattermostChannelByName).toHaveBeenCalledTimes(status === 404 ? 2 : 1);
    expect(mockState.createMattermostPost).not.toHaveBeenCalled();
  });

  it("fails hard when cfg is omitted", async () => {
    await expect(
      sendMessageMattermost("channel:town-square", "hello", undefined as never),
    ).rejects.toThrow("Mattermost send requires a resolved runtime config");
    expect(mockState.currentConfig).not.toHaveBeenCalled();
    expect(mockState.resolveMattermostAccount).not.toHaveBeenCalled();
  });

  it.each(["post", "activity"])("preserves media delivery before %s fails", async (stage) => {
    const events: string[] = [];
    const failure = new Error("delivery failed");
    const onDeliveryResult = vi.fn(
      (sent: MattermostSendResult) => void events.push(sent.messageId),
    );
    mockState.recordActivity.mockImplementation(() => {
      events.push("activity");
      if (stage === "activity") {
        throw failure;
      }
    });
    let posted = 0;
    mockState.createMattermostPost.mockImplementation(async () => {
      if (stage === "post" && posted === 1) {
        throw failure;
      }
      return { id: `post-${++posted}`, message: "provider-final" };
    });
    const caption = "first part\nsecond part\nthird part";
    const result: unknown = await sendMessageMattermost("channel:town-square", caption, {
      cfg: { channels: { mattermost: { textChunkLimit: 12 } } },
      mediaUrl: "https://example.com/report.pdf",
      replyToId: "root-post",
      onDeliveryResult,
    }).catch((error: unknown) => error);
    if (!isChannelPartialDeliveryError(result)) {
      throw new Error("expected partial delivery");
    }
    const ids = stage === "post" ? ["post-1"] : ["post-1", "post-2", "post-3"];
    expect(result.cause).toBe(failure);
    expect(result.deliveryResult).toMatchObject({
      messageIds: ids,
      visibleReplySent: true,
      content: ids.map(() => "provider-final").join("\n"),
    });
    expect(events).toEqual(stage === "post" ? ids : [...ids, "activity"]);
    expect(onDeliveryResult.mock.calls.map(([sent]) => sent.receipt.platformMessageIds)).toEqual(
      ids.map((id) => [id]),
    );
    const calls = mockState.createMattermostPost.mock.calls.map(([, post]) => post);
    expect(calls.map((post) => post.message)).toEqual(
      caption.split("\n").slice(0, stage === "post" ? 2 : 3),
    );
    expect(calls.map((post) => post.rootId)).toEqual(calls.map(() => "root-post"));
    expect(calls.map((post) => post.fileIds)).toEqual(
      calls.map((_, i) => (i === 0 ? ["file-1"] : undefined)),
    );
  });

  it("builds interactive button props when buttons are provided", async () => {
    mockState.resolveMattermostAccount.mockReturnValue(
      makeAccount("bot-token", {
        interactions: { callbackBaseUrl: "https://callbacks.example.test/" },
      }),
    );

    await sendMessageMattermost("channel:town-square", "Pick a model", {
      cfg: TEST_CFG,
      buttons: [[{ callback_data: "mdlprov", text: "Browse providers" }]],
    });

    expect(mockState.createMattermostPost.mock.calls[0]?.[1].props).toMatchObject({
      attachments: [
        {
          actions: [
            {
              id: "mdlprov",
              name: "Browse providers",
              integration: {
                url: "https://callbacks.example.test/mattermost/interactions/default",
              },
            },
          ],
        },
      ],
    });
    expect(mockState.resolveMattermostAccount).toHaveBeenCalledTimes(1);
  });

  it("chunks long text sends without files unless singlePost is set", async () => {
    mockState.resolveMattermostAccount.mockReturnValue(
      makeAccount("bot-token", {
        interactions: { callbackBaseUrl: "https://callbacks.example.test/" },
      }),
    );
    const opts = {
      cfg: { channels: { mattermost: { textChunkLimit: 7 } } },
      replyToId: "root-post",
      buttons: [[{ callback_data: "mdlprov", text: "Browse providers" }]],
    };
    mockState.createMattermostPost
      .mockResolvedValueOnce({ id: "first" })
      .mockResolvedValueOnce({ id: "second" });
    const chunked = await sendMessageMattermost("channel:town-square", "Pick a model", opts);
    const posts = mockState.createMattermostPost.mock.calls.map(([, post]) => post);
    expect(posts.map((post) => post.message)).toEqual(["Pick a", "model"]);
    expect(posts.map((post) => post.rootId)).toEqual(["root-post", "root-post"]);
    expect(posts.map((post) => Boolean(post.props))).toEqual([true, false]);
    expect(chunked.receipt.platformMessageIds).toEqual(["first", "second"]);

    mockState.createMattermostPost.mockClear();
    mockState.createMattermostPost.mockResolvedValueOnce({ id: "picker" });
    await sendMessageMattermost("channel:town-square", "Pick a model", {
      ...opts,
      singlePost: true,
    });
    expect(mockState.createMattermostPost).toHaveBeenCalledTimes(1);
    expect(mockState.createMattermostPost.mock.calls[0]?.[1]).toMatchObject({
      message: "Pick a model",
      rootId: "root-post",
      props: expect.objectContaining({ attachments: expect.any(Array) }),
    });
  });
});

describe("sendMessageMattermost user-first resolution", () => {
  it("forwards retry settings when resolving a bare user id and sends via DM", async () => {
    const userId = "iiiiii9999999999iiiiii9999";
    const base = { maxRetries: 2, initialDelayMs: 1000, timeoutMs: 20000 };
    mockState.resolveMattermostAccount.mockReturnValue(
      makeAccount("token-retry-capture", { dmChannelRetry: base }),
    );
    mockState.fetchMattermostUser.mockResolvedValueOnce({ id: userId });
    await sendMessageMattermost(userId, "captured", { cfg: TEST_CFG });
    expect(mockState.createMattermostDirectChannelWithRetry).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      ["bot-id", userId],
      { ...base, onRetry: expect.any(Function) },
    );
  });
});

describe("sendMessageMattermost outbound cache bounds", () => {
  const baseUrl = "https://mattermost.example.com";

  beforeEach(() => {
    mockState.resolveMattermostAccount.mockReturnValue(makeAccount("default-token"));
    mockState.createMattermostDirectChannelWithRetry.mockImplementation(
      async (_client, userIds: string[]) => ({ id: `dm-${userIds[1]}` }),
    );
    mockState.fetchMattermostUserByUsername.mockImplementation(
      async (_client, username: string) => ({
        id: `user-${username}`,
      }),
    );
    mockState.fetchMattermostUserTeams.mockResolvedValue([{ id: "team-id" }]);
    mockState.fetchMattermostChannelByName.mockImplementation(
      async (_client, _teamId: string, name: string) => ({ id: `channel-${name}` }),
    );
  });

  const send = async (to: string, token: string) =>
    await sendMessageMattermost(to, "hello", {
      cfg: TEST_CFG,
      botToken: token,
      baseUrl,
    });

  it.each(["username", "channel-name"])(
    "bounds %s entries and retains the newest target",
    async (kind) => {
      const username = kind === "username";
      const token = username ? "username-cache-token" : "channel-cache-token";
      const target = (index: number) => (username ? `@name-${index}` : `#channel-${index}`);
      for (let index = 0; index < 1024; index += 1) {
        await send(target(index), token);
      }
      await send(target(0), token);
      await send(target(1024), token);
      await send(target(0), token);
      await send(target(1024), token);
      expect(
        username ? mockState.fetchMattermostUserByUsername : mockState.fetchMattermostChannelByName,
      ).toHaveBeenCalledTimes(1026);
      if (username) {
        expect(mockState.createMattermostDirectChannelWithRetry).toHaveBeenCalledTimes(1026);
      }
    },
  );

  it("bounds bot-user entries independently from DM channel entries", async () => {
    for (let index = 0; index < 64; index += 1) {
      await send(`user:user-${index}`, `bot-cache-token-${index}`);
    }
    await send("user:probe-before-overflow", "bot-cache-token-0");
    await send("user:user-64", "bot-cache-token-64");
    await send("user:probe-after-overflow", "bot-cache-token-0");
    await send("user:newest-probe", "bot-cache-token-64");

    expect(mockState.fetchMattermostMe).toHaveBeenCalledTimes(66);
  });
});

describe("sendMessageMattermost attachments", () => {
  const urls = (count: number) =>
    Array.from({ length: count }, (_, index) => `https://example.com/${index}.png`);
  function expectUploads(count: number) {
    mockState.loadOutboundMediaFromUrl.mockImplementation(async (url: string) => ({
      buffer: Buffer.from(url),
      fileName: `${url.split("/").at(-1)}`,
      contentType: "image/png",
    }));
    let uploads = 0;
    mockState.uploadMattermostFile.mockImplementation(async () => ({ id: `file-${++uploads}` }));
    return () => expect(mockState.uploadMattermostFile).toHaveBeenCalledTimes(count);
  }

  it("uploads every distinct media URL into one post", async () => {
    const expectUploaded = expectUploads(2);
    await sendMessageMattermost("channel:town-square", "caption", {
      cfg: TEST_CFG,
      mediaUrl: "https://example.com/a.png",
      mediaUrls: ["https://example.com/b.png", "https://example.com/a.png"],
    });
    expectUploaded();
    expect(mockState.createMattermostPost).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ message: "caption", fileIds: ["file-1", "file-2"] }),
    );
  });

  it.each([
    { name: "in the reply thread", replyToId: "root-1", rootIds: ["root-1", "root-1"] },
    { name: "under the first post", replyToId: undefined, rootIds: [undefined, "post-first"] },
  ])("continues past the per-post file cap $name", async ({ replyToId, rootIds }) => {
    const expectUploaded = expectUploads(11);
    mockState.createMattermostPost
      .mockResolvedValueOnce({ id: "post-first" })
      .mockResolvedValueOnce({ id: "post-overflow" });
    const result = await sendMessageMattermost("channel:town-square", "caption", {
      cfg: TEST_CFG,
      mediaUrls: urls(11),
      replyToId,
    });
    expectUploaded();
    const posts = mockState.createMattermostPost.mock.calls.map(([, params]) => params);
    expect(posts.map((post) => post.rootId)).toEqual(rootIds);
    expect(posts[0]?.fileIds).toHaveLength(10);
    expect(posts[1]).toMatchObject({ message: "", fileIds: ["file-11"] });
    expect(result.messageId).toBe("post-first");
    expect(result.receipt.platformMessageIds).toEqual(["post-first", "post-overflow"]);
  });

  it("reports the posts that landed when an overflow post fails", async () => {
    expectUploads(21);
    mockState.createMattermostPost
      .mockResolvedValueOnce({ id: "post-first" })
      .mockResolvedValueOnce({ id: "post-overflow" })
      .mockRejectedValueOnce(new Error("Mattermost API 503 Service Unavailable"));
    const failure = await sendMessageMattermost("channel:town-square", "caption", {
      cfg: TEST_CFG,
      mediaUrls: urls(21),
    }).catch((error: unknown) => error);
    expect(isChannelPartialDeliveryError(failure)).toBe(true);
    expect(failure).toMatchObject({
      message: "Mattermost API 503 Service Unavailable",
      deliveryResult: {
        messageIds: ["post-first", "post-overflow"],
        visibleReplySent: true,
        content: "caption",
      },
    });
    expect(mockState.recordActivity).not.toHaveBeenCalled();
  });

  it("splits a long caption and reports each attachment overflow post in the reply thread", async () => {
    const expectUploaded = expectUploads(11);
    mockState.createMattermostPost
      .mockResolvedValueOnce({ id: "post-first" })
      .mockResolvedValueOnce({ id: "post-caption" })
      .mockResolvedValueOnce({ id: "post-overflow" });
    const onDeliveryResult = vi.fn<(sent: MattermostSendResult) => void>();

    const result = await sendMessageMattermost("channel:town-square", "first part\nsecond part", {
      cfg: { channels: { mattermost: { textChunkLimit: 12 } } },
      mediaUrls: urls(11),
      replyToId: "root-1",
      onDeliveryResult,
    });

    expectUploaded();
    const posts = mockState.createMattermostPost.mock.calls.map(([, params]) => params);
    expect(posts.map(({ message, rootId, fileIds }) => [message, rootId, fileIds?.length])).toEqual(
      [
        ["first part", "root-1", 10],
        ["second part", "root-1", undefined],
        ["", "root-1", 1],
      ],
    );
    const ids = ["post-first", "post-caption", "post-overflow"];
    expect(onDeliveryResult.mock.calls.map(([sent]) => sent.receipt.platformMessageIds)).toEqual(
      ids.map((id) => [id]),
    );
    expect(result.receipt.platformMessageIds).toEqual(ids);
    expect(result.content).toBe("first part\nsecond part");
  });
});
