import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const resolveGoogleChatAccount = vi.hoisted(() => vi.fn());
const sendGoogleChatMessage = vi.hoisted(() => vi.fn());
const resolveGoogleChatOutboundSpace = vi.hoisted(() => vi.fn());

// mock-isolation: Action fixtures provide account selection without loading real credentials.
vi.mock("./accounts.js", () => ({
  inspectGoogleChatAccount: vi.fn(),
  listGoogleChatAccountIds: vi.fn(),
  resolveGoogleChatAccount,
}));

vi.mock("./api.js", () => ({
  sendGoogleChatMessage,
}));

vi.mock("./targets.js", () => ({
  resolveGoogleChatOutboundSpace,
}));

let googlechatMessageActions: typeof import("./message-tool-api.js").googlechatMessageActions;
const remoteMedia = "https://example.invalid/image.png";
const link = `Attachment: ${remoteMedia}`;

beforeAll(async () => {
  ({ googlechatMessageActions } = await import("./message-tool-api.js"));
});

beforeEach(() => {
  vi.clearAllMocks();
  resolveGoogleChatAccount.mockReturnValue({ enabled: true, credentialSource: "service-account" });
  resolveGoogleChatOutboundSpace.mockResolvedValue("spaces/AAA");
});

afterAll(() => {
  vi.doUnmock("./accounts.js");
  vi.doUnmock("./api.js");
  vi.doUnmock("./targets.js");
  vi.resetModules();
});

function send(params: Record<string, unknown>, action = "send") {
  return googlechatMessageActions.handleAction({
    action,
    params,
    cfg: {},
    accountId: "default",
  } as never);
}

it("supports only send actions", () => {
  expect(googlechatMessageActions.supportsAction?.({ action: "send" })).toBe(true);
  expect(googlechatMessageActions.supportsAction?.({ action: "upload-file" })).toBe(false);
});

const threadResource = "spaces/AAA/threads/Root";
it.each(["", " ", false, 7, {}, "spaces/AAA/messages/id"])(
  "rejects invalid explicit thread %j before a DM lookup",
  async (threadId) => {
    await expect(
      send({ to: "users/alice", message: "test", threadId, replyTo: threadResource }),
    ).rejects.toThrow("--thread-id");
    expect(resolveGoogleChatOutboundSpace).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  },
);

it("reports a suppressed approval follow-up without accepting a thread send", async () => {
  sendGoogleChatMessage.mockResolvedValueOnce(null);
  const result = await send({ to: "spaces/AAA", message: "follow-up", threadId: threadResource });
  expect(result.details).toEqual({ status: "suppressed", reason: "approval_followup" });
});

it.each([null, undefined])(
  "uses reply context only when an explicit thread is absent (%j)",
  async (threadId) => {
    sendGoogleChatMessage.mockResolvedValueOnce({ messageName: "spaces/AAA/messages/m" });
    const result = await send({
      to: "spaces/AAA",
      threadId,
      replyTo: threadResource,
      message: "reply",
    });
    expect(sendGoogleChatMessage.mock.lastCall?.[0].thread).toBe(threadResource);
    expect(result.details).toMatchObject({
      ok: true,
      messageId: "spaces/AAA/messages/m",
      receipt: { platformMessageIds: ["spaces/AAA/messages/m"] },
    });
    expect(result.details).not.toHaveProperty("receipt.threadId");
  },
);

it("stops a thread reply for a disabled account or a different space before dispatch", async () => {
  const params = { to: "spaces/AAA", message: "reply", threadId: "spaces/BBB/threads/root" };
  resolveGoogleChatAccount.mockReturnValueOnce({
    enabled: false,
    credentialSource: "service-account",
  });
  await expect(send(params)).rejects.toThrow("Enable");
  expect(resolveGoogleChatOutboundSpace).not.toHaveBeenCalled();
  await expect(send(params)).rejects.toThrow("--thread-id");
  expect(sendGoogleChatMessage).not.toHaveBeenCalled();
});

it.each([
  ["caption", undefined, "spaces/AAA/threads/thread-1", "caption"],
  [undefined, remoteMedia, undefined, link],
  ["caption", remoteMedia, undefined, `caption\n\n${link}`],
])("sends %s through the resolved space", async (message, media, thread, text) => {
  sendGoogleChatMessage.mockResolvedValue({
    messageName: "spaces/AAA/messages/msg-1",
    threadName: "spaces/AAA/threads/thread-1",
  });

  const result = await send({ to: "spaces/AAA", message, media, threadId: thread });
  expect(sendGoogleChatMessage.mock.lastCall?.[0]).toMatchObject({
    space: "spaces/AAA",
    text,
    thread,
  });
  expect(result.details).toEqual({
    ok: true,
    to: "spaces/AAA",
    chatId: "spaces/AAA",
    messageName: "spaces/AAA/messages/msg-1",
    threadName: "spaces/AAA/threads/thread-1",
    messageId: "spaces/AAA/messages/msg-1",
    receipt: expect.objectContaining({
      threadId: "spaces/AAA/threads/thread-1",
      primaryPlatformMessageId: "spaces/AAA/messages/msg-1",
    }),
  });
});

it.each([
  { media: "remote.png" },
  { mediaUrls: ["remote.png"] },
  { attachments: [{ url: "remote.png" }] },
])("rejects local attachments %j before provider access", async (media) => {
  await expect(send({ to: "spaces/AAA", message: "caption", ...media })).rejects.toThrow(
    "Google Chat outbound attachments require remote HTTP(S) URLs.",
  );

  expect(resolveGoogleChatAccount).not.toHaveBeenCalled();
  expect(resolveGoogleChatOutboundSpace).not.toHaveBeenCalled();
  expect(sendGoogleChatMessage).not.toHaveBeenCalled();
});

it("rejects unsupported actions without provider access", async () => {
  await expect(send({}, "react")).rejects.toThrow(
    "Action react is not supported for provider googlechat.",
  );

  expect(sendGoogleChatMessage).not.toHaveBeenCalled();
});
