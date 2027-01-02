import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GoogleChatApiError } from "./api.js";

const resolveGoogleChatAccount = vi.hoisted(() => vi.fn());
const sendGoogleChatMessage = vi.hoisted(() => vi.fn());
const uploadGoogleChatAttachment = vi.hoisted(() => vi.fn());
const resolveGoogleChatOutboundSpace = vi.hoisted(() => vi.fn());

// mock-isolation: Action fixtures provide account selection without loading real credentials.
vi.mock("./accounts.js", () => ({
  inspectGoogleChatAccount: vi.fn(),
  listGoogleChatAccountIds: vi.fn(),
  resolveGoogleChatAccount,
}));

vi.mock("./api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api.js")>()),
  sendGoogleChatMessage,
  uploadGoogleChatAttachment,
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
  resolveGoogleChatAccount.mockReturnValue({
    accountId: "default",
    credentialSource: "service-account",
  });
  resolveGoogleChatOutboundSpace.mockResolvedValue("spaces/AAA");
});

afterAll(() => {
  vi.doUnmock("./accounts.js");
  vi.doUnmock("./api.js");
  vi.doUnmock("./targets.js");
  vi.resetModules();
});

function send(
  params: Record<string, unknown>,
  action: ChannelMessageActionContext["action"] = "send",
  mediaLocalRoots?: readonly string[],
  cfg: ChannelMessageActionContext["cfg"] = {},
) {
  return googlechatMessageActions.handleAction({
    channel: "googlechat",
    action,
    params,
    mediaLocalRoots,
    cfg,
    accountId: "default",
  });
}

it.each([
  ["caption", undefined, "thread-1", "caption"],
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
    messageName: "spaces/AAA/messages/msg-1",
    threadName: "spaces/AAA/threads/thread-1",
  });
});

const attachment = { attachmentDataRef: { attachmentUploadToken: "uploaded" } };

it("rejects oversized local media before upload using the configured outbound limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "googlechat-size-"));
  const file = join(dir, "large.pdf");
  try {
    await writeFile(file, Buffer.alloc(1024, 1));
    await expect(
      send({ to: "spaces/AAA", media: file }, "send", [dir], {
        agents: { defaults: { mediaMaxMb: 0.0001 } },
      }),
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringMatching(/Media exceeds .* limit/i),
    });
    expect(uploadGoogleChatAttachment).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("classifies an upload timeout as retryable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "googlechat-timeout-"));
  const file = join(dir, "small.pdf");
  try {
    await writeFile(file, Buffer.from("safe fixture"));
    const timeout = new Error("upload timed out");
    timeout.name = "TimeoutError";
    uploadGoogleChatAttachment.mockRejectedValueOnce(timeout);
    await expect(send({ to: "spaces/AAA", media: file }, "send", [dir])).rejects.toMatchObject({
      retryable: true,
    });
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("preserves the provider's 403 diagnostic and adds upload eligibility guidance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "googlechat-denied-"));
  const file = join(dir, "small.pdf");
  try {
    await writeFile(file, Buffer.from("safe fixture"));
    uploadGoogleChatAttachment.mockRejectedValueOnce(
      new GoogleChatApiError(403, "permissionDenied: policy detail"),
    );
    await expect(send({ to: "spaces/AAA", media: file }, "send", [dir])).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("permissionDenied: policy detail"),
    });
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("uploads a local file once, preserves remote links, and posts the uploaded reference in thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "googlechat-file-"));
  const file = join(dir, "report.pdf");
  const buffer = Buffer.from("%PDF-1.7\nexample");
  try {
    await writeFile(file, buffer);
    uploadGoogleChatAttachment.mockResolvedValue(attachment);
    await send(
      {
        to: "spaces/AAA",
        message: "caption",
        media: file,
        mediaUrls: [file, remoteMedia],
        threadId: "spaces/AAA/threads/thread-1",
      },
      "send",
      [dir],
    );
    expect(uploadGoogleChatAttachment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        space: "spaces/AAA",
        fileName: "report.pdf",
        contentType: "application/pdf",
        buffer,
      }),
    );
    expect(sendGoogleChatMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: `caption\n\n${link}`,
        attachments: [attachment],
        thread: "spaces/AAA/threads/thread-1",
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("never uploads or posts an out-of-root file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "googlechat-root-"));
  try {
    await expect(
      send({ to: "spaces/AAA", media: join(dir, "..", "private.pdf") }, "send", [dir]),
    ).rejects.toThrow(/allowed directory/);
    expect(uploadGoogleChatAttachment).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects unsupported actions without provider access", async () => {
  await expect(send({}, "react")).rejects.toThrow(
    "Action react is not supported for provider googlechat.",
  );

  expect(sendGoogleChatMessage).not.toHaveBeenCalled();
});
