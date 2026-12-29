import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordChannelBotPairLoopAndCheckSuppression } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import type * as RoutingModule from "openclaw/plugin-sdk/routing";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIngressFixtureCleanup } from "../../test-support/ingress-fixture-cleanup.test-support.js";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import { GoogleChatApiError } from "./api.js";
import {
  createGoogleChatIngressMonitor,
  type GoogleChatIngressLifecycle,
} from "./monitor-ingress.js";
import type { GoogleChatCoreRuntime, GoogleChatRuntimeEnv } from "./monitor-types.js";
import "./monitor.js";
import type { GoogleChatEvent } from "./types.js";

const apiMocks = vi.hoisted(() => ({
  deleteGoogleChatMessage: vi.fn(),
  downloadGoogleChatMedia: vi.fn(),
  sendGoogleChatMessage: vi.fn(),
  updateGoogleChatMessage: vi.fn(),
}));

const accessMocks = vi.hoisted(() => ({
  applyGoogleChatInboundAccessPolicy: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({ openChannelIngressQueue: vi.fn() }));

vi.mock("./runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime.js")>()),
  getGoogleChatRuntime: () => ({ state: runtimeMocks }),
}));

type EventProcessor = (
  event: GoogleChatEvent,
  target: Record<string, unknown>,
  turnAdoptionLifecycle?: GoogleChatIngressLifecycle,
) => Promise<void>;
const routingMocks = vi.hoisted(() => ({ processEvent: undefined as EventProcessor | undefined }));

const inboundMocks = vi.hoisted(() => ({
  buildEnvelope: vi.fn(({ body }: { body: string }) => body),
  resolveAgentRoute: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    createChannelInboundEnvelopeBuilderAsync: async () => inboundMocks.buildEnvelope,
  };
});

vi.mock("openclaw/plugin-sdk/routing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/routing")>()),
  resolveAgentRoute: inboundMocks.resolveAgentRoute,
}));

// mock-isolation: Network responses come only from the monitor fixture.
vi.mock("./api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api.js")>()),
  ...apiMocks,
}));
// mock-isolation: The fixture supplies access decisions without pairing state.
vi.mock("./monitor-access.js", () => accessMocks);

// mock-isolation: Capture ingress directly without installing HTTP webhook routes.
vi.mock("./monitor-routing.js", () => ({
  registerGoogleChatWebhookTarget: vi.fn(),
  setGoogleChatWebhookEventProcessor: vi.fn((processEvent: EventProcessor) => {
    routingMocks.processEvent = processEvent;
  }),
}));

beforeEach(() => {
  apiMocks.deleteGoogleChatMessage.mockReset();
  apiMocks.downloadGoogleChatMedia.mockReset();
  apiMocks.sendGoogleChatMessage.mockReset().mockResolvedValue(null);
  apiMocks.updateGoogleChatMessage.mockReset().mockResolvedValue({});
  accessMocks.applyGoogleChatInboundAccessPolicy.mockReset().mockResolvedValue({ ok: true });
  inboundMocks.buildEnvelope.mockReset().mockImplementation(({ body }: { body: string }) => body);
  inboundMocks.resolveAgentRoute
    .mockReset()
    .mockImplementation(({ accountId }: { accountId: string }) => ({
      agentId: "agent-1",
      accountId,
      sessionKey: "session-1",
    }));
});

function createHarness() {
  const buildContext = vi.fn((payload: unknown) => payload);
  const runTurn = vi.fn();
  const saveMediaBuffer = vi.fn(async () => ({
    path: "/tmp/googlechat-first.png",
    contentType: "image/png",
  }));
  const core = {
    logging: { shouldLogVerbose: () => false },
    channel: {
      inbound: { buildContext, run: runTurn },
      media: { saveMediaBuffer },
    },
  } as unknown as GoogleChatCoreRuntime;
  const dispatch = async (
    input: GoogleChatEvent | EventInput,
    {
      account = googleChatMediaTestAccount,
      config = {},
      runtime = createRuntimeSpies(),
      mediaMaxMb = 10,
      turnAdoptionLifecycle,
    }: {
      account?: ResolvedGoogleChatAccount;
      config?: Record<string, unknown>;
      runtime?: GoogleChatRuntimeEnv;
      mediaMaxMb?: number;
      turnAdoptionLifecycle?: GoogleChatIngressLifecycle;
    } = {},
  ) => {
    if (!routingMocks.processEvent) {
      throw new Error("Expected Google Chat webhook event processor registration");
    }
    await routingMocks.processEvent(
      "id" in input ? makeEvent(input) : input,
      { account, config, runtime, core, mediaMaxMb, path: "/googlechat" },
      turnAdoptionLifecycle,
    );
  };
  return { buildContext, core, runTurn, saveMediaBuffer, dispatch };
}

type GoogleChatIngressQueue = ReturnType<
  typeof createChannelIngressQueueForTests<{ version: 1; rawEvent: string }>
>;
type GoogleChatIngressMonitor = ReturnType<typeof createGoogleChatIngressMonitor>;

async function withIngressQueue(
  options: Parameters<typeof createGoogleChatIngressMonitor>[0],
  run: (
    ingress: GoogleChatIngressMonitor,
    queue: GoogleChatIngressQueue,
    stateDir: string,
  ) => Promise<void>,
): Promise<void> {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-googlechat-media-"));
  const stateDir = await fs.realpath(created);
  const errors: unknown[] = [];
  let ingress: GoogleChatIngressMonitor | undefined;
  try {
    const queue = createChannelIngressQueueForTests<{ version: 1; rawEvent: string }>({
      channelId: "googlechat",
      accountId: options.accountId,
      stateDir,
    });
    runtimeMocks.openChannelIngressQueue.mockReturnValue(queue);
    ingress = createGoogleChatIngressMonitor(options);
    ingress.start();
    await run(ingress, queue, stateDir);
  } catch (error) {
    errors.push(error);
  }
  if (ingress) {
    try {
      await ingress.stop();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
      path.join(stateDir, "state", "openclaw.sqlite"),
    );
    await fs.rm(stateDir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1 && errors[0] instanceof Error) {
    throw errors[0];
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Google Chat media fixture cleanup failed");
  }
}

function readGoogleChatTestIngest(runTurn: ReturnType<typeof vi.fn>) {
  const runArg = runTurn.mock.calls[0]?.[0] as
    | { adapter?: { ingest?: () => TestIngest } }
    | undefined;
  return runArg?.adapter?.ingest?.();
}

type TestIngest = Partial<Record<"rawText" | "textForAgent" | "textForCommands", string>> & {
  timestamp?: number;
};

function makeAccount(
  config: ResolvedGoogleChatAccount["config"],
  accountId = "work",
): ResolvedGoogleChatAccount {
  return { accountId, enabled: true, config, credentialSource: "inline" };
}
const googleChatMediaTestAccount = makeAccount({ typingIndicator: "none" });

type EventInput = {
  id: string;
  text?: string;
  attachments?: NonNullable<GoogleChatEvent["message"]>["attachment"];
  space?: GoogleChatEvent["space"];
  sender?: NonNullable<GoogleChatEvent["message"]>["sender"];
  eventTime?: string;
};
function makeEvent(params: EventInput): GoogleChatEvent {
  return {
    type: "MESSAGE",
    space: params.space ?? { name: "spaces/MEDIA", type: "DM" },
    eventTime: params.eventTime,
    message: {
      name: `${params.space?.name ?? "spaces/MEDIA"}/messages/${params.id}`,
      text: params.text,
      sender: params.sender ?? { name: "users/alice", type: "HUMAN" },
      attachment: params.attachments,
    },
  };
}

function attachment(name: string, contentType = "application/pdf", contentName?: string) {
  return { contentType, contentName, attachmentDataRef: { resourceName: `media/${name}` } };
}

function messageFields(body: string) {
  return { body, bodyForAgent: body, rawBody: body, commandBody: body };
}

it.each([
  {
    name: "a Format-menu hyperlink",
    text: "Please inspect Moon Jelly Manual.",
    formattedText: "Please inspect <https://example.invalid/moon-jelly|Moon Jelly Manual>.",
    expectedRaw: "Please inspect Moon Jelly Manual.",
    expectedAgent:
      "Please inspect Moon Jelly Manual.\n\n<https://example.invalid/moon-jelly|Moon Jelly Manual>",
  },
  {
    name: "hyperlinks after removing the app mention",
    text: "@App compare Manual and Manual",
    argumentText: " compare Manual and Manual ",
    formattedText:
      "<users/app> compare <https://example.invalid/first|Manual> and <https://example.invalid/second|Manual>",
    expectedRaw: "compare Manual and Manual",
    expectedAgent:
      "compare Manual and Manual\n\n<https://example.invalid/first|Manual>\n<https://example.invalid/second|Manual>",
  },
  {
    name: "hyperlink metadata without changing command arguments",
    text: "@App /compact consult Moon Jelly Manual",
    argumentText: " /compact consult Moon Jelly Manual ",
    formattedText:
      "<users/app> /compact consult <https://example.invalid/moon-jelly|Moon Jelly Manual>",
    expectedRaw: "/compact consult Moon Jelly Manual",
    expectedAgent:
      "/compact consult Moon Jelly Manual\n\n<https://example.invalid/moon-jelly|Moon Jelly Manual>",
  },
  {
    name: "plain text without formattedText",
    text: "  ordinary text  ",
    expectedRaw: "ordinary text",
    expectedAgent: "ordinary text",
  },
  {
    name: "mention-stripped text without hyperlinks",
    text: "@App hello",
    argumentText: " hello ",
    formattedText: "<users/app> *hello*",
    expectedRaw: "hello",
    expectedAgent: "hello",
  },
  {
    name: "a plain URL with native auto-link formatting",
    text: "See https://example.invalid/moon-jelly",
    formattedText: "See <https://example.invalid/moon-jelly>",
    expectedRaw: "See https://example.invalid/moon-jelly",
    expectedAgent: "See https://example.invalid/moon-jelly",
  },
  {
    name: "link markup already present in the selected text",
    text: "See <https://example.invalid/moon-jelly|Manual>",
    formattedText: "See <https://example.invalid/moon-jelly|Manual>",
    expectedRaw: "See <https://example.invalid/moon-jelly|Manual>",
    expectedAgent: "See <https://example.invalid/moon-jelly|Manual>",
  },
])("preserves inbound text for $name", async (fixture) => {
  const { buildContext, dispatch, runTurn } = createHarness();
  const message = {
    name: "spaces/fixture/messages/links",
    sender: { name: "users/fixture", type: "HUMAN" },
    text: fixture.text,
    argumentText: fixture.argumentText,
    formattedText: fixture.formattedText,
  };
  await dispatch({
    type: "MESSAGE",
    space: { name: "spaces/fixture", spaceType: "DIRECT_MESSAGE" },
    message,
  });

  expect(buildContext).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: {
        body: fixture.expectedAgent,
        bodyForAgent: fixture.expectedAgent,
        rawBody: fixture.expectedRaw,
        commandBody: fixture.expectedRaw,
      },
    }),
  );
  expect(readGoogleChatTestIngest(runTurn)).toMatchObject({
    rawText: fixture.expectedRaw,
    textForAgent: fixture.expectedAgent,
    textForCommands: fixture.expectedRaw,
  });
  expect(accessMocks.applyGoogleChatInboundAccessPolicy).toHaveBeenCalledWith(
    expect.objectContaining({ rawBody: fixture.expectedRaw }),
  );
});

it.each([
  { name: "a quote reply", type: "SPACE", senderAllowed: false },
  { name: "a direct-message quote reply", type: "DIRECT_MESSAGE", senderAllowed: true },
])("passes the quoted message to the context for $name", async ({ type, senderAllowed }) => {
  const { buildContext, dispatch } = createHarness();
  await dispatch({
    type: "MESSAGE",
    space: { name: "spaces/fixture", spaceType: type },
    message: {
      name: "spaces/fixture/messages/reply",
      sender: { name: "users/fixture", type: "HUMAN" },
      text: "can you do this now?",
      quotedMessageMetadata: {
        name: "spaces/fixture/messages/original",
        quotedMessageSnapshot: { sender: "Bea", text: " move order 42 " },
      },
    },
  });

  expect(buildContext).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      supplemental: expect.objectContaining({
        quote: {
          id: "spaces/fixture/messages/original",
          body: "move order 42",
          sender: "Bea",
          isQuote: true,
          senderAllowed,
        },
      }),
    }),
  );
});

it.each([
  { quoteType: "REPLY", quoted: true },
  { quoteType: "FORWARD", quoted: false },
] as const)("treats only replies as quotes: $quoteType", async ({ quoteType, quoted }) => {
  const { buildContext, dispatch } = createHarness();
  const thread = "spaces/fixture/threads/topic";
  await dispatch({
    type: "MESSAGE",
    space: { name: "spaces/fixture", type: "ROOM" },
    message: {
      name: "spaces/fixture/messages/quoting",
      thread: { name: thread },
      sender: { name: "users/fixture", type: "HUMAN" },
      text: "can you do this now?",
      quotedMessageMetadata: {
        name: "spaces/fixture/messages/original",
        quoteType,
        quotedMessageSnapshot: { sender: "Bea", text: "move order 42" },
      },
    },
  });

  expect(buildContext).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      reply: expect.objectContaining({
        replyToId: quoted ? undefined : thread,
        replyToIdFull: thread,
      }),
      supplemental: expect.objectContaining({
        quote: quoted ? expect.objectContaining({ body: "move order 42" }) : undefined,
      }),
    }),
  );
});

it.each([
  { replyToMode: "all", route: { replyToId: "thread", threadId: "thread" } },
  { replyToMode: "off", route: { replyToId: null } },
] as const)("delivers a quoted space reply with replyToMode $replyToMode", async (testCase) => {
  const { runTurn, dispatch } = createHarness();
  const thread = "spaces/fixture/threads/topic";
  const source = "spaces/fixture/messages/quoting";
  await dispatch(
    {
      type: "MESSAGE",
      space: { name: "spaces/fixture", type: "ROOM" },
      message: {
        name: source,
        thread: { name: thread },
        sender: { name: "users/fixture", type: "HUMAN" },
        text: "can you do this now?",
        quotedMessageMetadata: { quotedMessageSnapshot: { sender: "Bea", text: "move order 42" } },
      },
    },
    {
      account: {
        ...googleChatMediaTestAccount,
        config: { ...googleChatMediaTestAccount.config, replyToMode: testCase.replyToMode },
      },
    },
  );

  const runArg = runTurn.mock.calls[0]?.[0] as {
    adapter: {
      resolveTurn: () => {
        delivery: {
          durable: (
            payload: { text: string; replyToId: string },
            info: { kind: "final" },
          ) => unknown;
        };
      };
    };
  };
  const { delivery } = runArg.adapter.resolveTurn();

  expect(delivery.durable({ text: "done", replyToId: source }, { kind: "final" })).toEqual({
    to: "spaces/fixture",
    ...(testCase.route.replyToId ? { replyToId: thread, threadId: thread } : testCase.route),
  });
});

it("keeps an explicitly empty argumentText from becoming a turn via formattedText", async () => {
  const { dispatch, runTurn } = createHarness();
  const message = {
    name: "spaces/fixture/messages/empty",
    sender: { name: "users/fixture", type: "HUMAN" },
    text: "@App",
    argumentText: "",
    formattedText: "<users/app>",
  };
  await dispatch({ type: "MESSAGE", space: { name: "spaces/fixture", type: "DM" }, message });
  expect(runTurn).not.toHaveBeenCalled();
});

it("suppresses bot loops before creating typing messages", async () => {
  const eventTimeMs = Date.parse("2026-03-22T00:00:00.000Z");
  const accountId = `bot-loop-typing-${eventTimeMs}`;
  const conversationId = "spaces/LOOP";
  const senderId = "users/other-bot";
  const receiverId = "users/app";
  const { runTurn, dispatch } = createHarness();
  const account = makeAccount(
    {
      allowBots: true,
      botUser: receiverId,
      botLoopProtection: { maxEventsPerWindow: 1, windowSeconds: 60, cooldownSeconds: 60 },
      typingIndicator: "message",
    },
    accountId,
  );
  const event = makeEvent({
    id: "2",
    text: "loop",
    eventTime: "2026-03-22T00:00:00.001Z",
    space: { name: conversationId, type: "DM" },
    sender: { name: senderId, type: "BOT" },
  });
  recordChannelBotPairLoopAndCheckSuppression({
    scopeId: accountId,
    conversationId,
    senderId,
    receiverId,
    config: account.config.botLoopProtection,
    defaultEnabled: true,
    nowMs: eventTimeMs,
  });

  await dispatch(event, { account });

  expect(apiMocks.sendGoogleChatMessage).not.toHaveBeenCalled();
  expect(apiMocks.downloadGoogleChatMedia).not.toHaveBeenCalled();
  expect(runTurn).not.toHaveBeenCalled();
});

it("downloads every file in source order and preserves metadata-only positions", async () => {
  const { buildContext, dispatch, runTurn, saveMediaBuffer } = createHarness();
  apiMocks.downloadGoogleChatMedia
    .mockResolvedValueOnce({ buffer: Buffer.from("image"), contentType: "image/png" })
    .mockResolvedValueOnce({ buffer: Buffer.from("document"), contentType: "application/pdf" });
  saveMediaBuffer
    .mockResolvedValueOnce({ path: "/tmp/first.png", contentType: "image/png" })
    .mockResolvedValueOnce({ path: "/tmp/second.pdf", contentType: "application/pdf" });
  await dispatch({
    id: "downloaded",
    attachments: [
      attachment("first", "image/png", "first.png"),
      { contentType: "text/plain" },
      attachment("second", "application/pdf", "second.pdf"),
      { contentType: "text/plain" },
    ],
  });

  expect(
    apiMocks.downloadGoogleChatMedia.mock.calls.map(([params]) => params.resourceName),
  ).toEqual(["media/first", "media/second"]);
  const notice =
    "[Google Chat attachment unavailable: unsupported attachment source; upload the file directly]";
  expect(buildContext).toHaveBeenCalledWith(
    expect.objectContaining({
      message: messageFields(notice),
      media: [
        expect.objectContaining({ path: "/tmp/first.png", contentType: "image/png" }),
        expect.objectContaining({ contentType: "text/plain" }),
        expect.objectContaining({ path: "/tmp/second.pdf", contentType: "application/pdf" }),
        expect.objectContaining({ contentType: "text/plain" }),
      ],
    }),
  );
  expect(readGoogleChatTestIngest(runTurn)).toMatchObject({ textForAgent: notice });
});

it("continues after oversized files and emits their notice once", async () => {
  const { dispatch, runTurn, saveMediaBuffer } = createHarness();
  const runtime = createRuntimeSpies();
  const oversized = new MediaFetchError("max_bytes", "exceeds max bytes");
  apiMocks.downloadGoogleChatMedia
    .mockRejectedValueOnce(oversized)
    .mockRejectedValueOnce(oversized)
    .mockResolvedValueOnce({ buffer: Buffer.from("image"), contentType: "image/png" });
  await dispatch(
    {
      id: "oversized-first",
      attachments: [attachment("large-1"), attachment("large-2"), attachment("small", "image/png")],
    },
    { runtime },
  );

  expect(apiMocks.downloadGoogleChatMedia).toHaveBeenCalledTimes(3);
  expect(saveMediaBuffer).toHaveBeenCalledOnce();
  expect(readGoogleChatTestIngest(runTurn)).toMatchObject({
    textForAgent: "[Google Chat attachment too large; maximum 10 MB]",
  });
  expect(runtime.error).toHaveBeenCalledOnce();
});

it("honors an inbound media cap below one MiB", async () => {
  const { dispatch, runTurn, saveMediaBuffer } = createHarness();
  const buffer = Buffer.alloc(768 * 1024);
  apiMocks.downloadGoogleChatMedia.mockImplementation(
    async ({ maxBytes }: { maxBytes: number }) => {
      if (buffer.length > maxBytes) {
        throw new MediaFetchError("max_bytes", `Google Chat media exceeds max bytes (${maxBytes})`);
      }
      return { buffer, contentType: "application/pdf" };
    },
  );

  await dispatch(
    {
      id: "fractional-cap",
      text: "summarize this",
      attachments: [attachment("fractional-cap")],
    },
    { mediaMaxMb: 0.5 },
  );

  expect(apiMocks.downloadGoogleChatMedia).toHaveBeenCalledExactlyOnceWith({
    account: googleChatMediaTestAccount,
    resourceName: "media/fractional-cap",
    maxBytes: 512 * 1024,
  });
  expect(saveMediaBuffer).not.toHaveBeenCalled();
  expect(readGoogleChatTestIngest(runTurn)).toMatchObject({
    rawText: "summarize this\n\n[Google Chat attachment too large; maximum 0.5 MB]",
  });
});

it.each([
  {
    name: "Drive file without a caption",
    text: "",
    driveDataRef: { driveFileId: "private-drive-file" },
  },
  {
    name: "attachment without a data reference",
    text: "summarize this",
    driveDataRef: undefined,
  },
])("explains an unsupported $name without downloading it", async ({ text, driveDataRef }) => {
  const { buildContext, dispatch, runTurn, saveMediaBuffer } = createHarness();
  const runtime = createRuntimeSpies();
  await dispatch(
    {
      id: "unsupported",
      text,
      attachments: [
        { contentType: "application/pdf", contentName: "private-file.pdf", driveDataRef },
      ],
    },
    { runtime },
  );

  const reason = driveDataRef
    ? "Google Drive files are not downloadable"
    : "unsupported attachment source";
  const notice = `[Google Chat attachment unavailable: ${reason}; upload the file directly]`;
  const expectedBody = text ? `${text}\n\n${notice}` : notice;
  expect(apiMocks.downloadGoogleChatMedia).not.toHaveBeenCalled();
  expect(saveMediaBuffer).not.toHaveBeenCalled();
  expect(buildContext).toHaveBeenCalledWith(
    expect.objectContaining({
      message: messageFields(expectedBody),
    }),
  );
  expect(runtime.error).toHaveBeenCalledExactlyOnceWith(`[work] ${notice}`);
  expect(readGoogleChatTestIngest(runTurn)).toMatchObject({ textForAgent: expectedBody });
});

it.each([
  new MediaFetchError("fetch_failed", "socket reset"),
  new GoogleChatApiError(403, "Google Chat API 403: Forbidden"),
])("keeps an unclassified fetch failure retryable: $name", async (error) => {
  const { dispatch, runTurn } = createHarness();
  apiMocks.downloadGoogleChatMedia
    .mockResolvedValueOnce({ buffer: Buffer.from("image"), contentType: "image/png" })
    .mockRejectedValueOnce(error);
  await expect(
    dispatch({
      id: "retryable",
      text: "please summarize this",
      attachments: [attachment("available", "image/png"), attachment("retryable")],
    }),
  ).rejects.toBe(error);
  expect(runTurn).not.toHaveBeenCalled();
});

it.each([
  {
    failure: "oversized",
    error: new MediaFetchError("max_bytes", "Google Chat media exceeds max bytes (10485760)"),
    notice: "[Google Chat attachment too large; maximum 10 MB]",
  },
  {
    failure: "missing",
    error: new GoogleChatApiError(404, "Google Chat API 404: Not Found"),
    notice: "[Google Chat attachment unavailable: file not found; upload the file directly]",
  },
])(
  "adopts a $failure attachment so the next message in its durable lane can run",
  async ({ error, notice, failure }) => {
    const { buildContext, dispatch, runTurn } = createHarness();
    const runtime = createRuntimeSpies();
    const receivedBodies: string[] = [];
    const receivedMedia: unknown[] = [];
    apiMocks.downloadGoogleChatMedia
      .mockResolvedValueOnce({ buffer: Buffer.from("image"), contentType: "image/png" })
      .mockRejectedValueOnce(error);
    runTurn.mockImplementation(
      async (params: { turnAdoptionLifecycle?: GoogleChatIngressLifecycle }) => {
        const context = buildContext.mock.calls.at(-1)?.[0] as {
          message: { rawBody: string };
          media?: unknown;
        };
        receivedBodies.push(context.message.rawBody);
        receivedMedia.push(context.media);
        await params.turnAdoptionLifecycle?.onAdopted();
      },
    );
    const first = makeEvent({
      id: failure,
      text: "first caption",
      attachments: [attachment("available", "image/png"), attachment(failure)],
    });
    const second = makeEvent({ id: "follow-up", text: "next message" });

    await withIngressQueue(
      {
        accountId: googleChatMediaTestAccount.accountId,
        runtime,
        dispatch: (event, turnAdoptionLifecycle) =>
          dispatch(event, { runtime, turnAdoptionLifecycle }),
      },
      async (ingress, queue) => {
        await ingress.receive(first);
        await ingress.waitForIdle();
        await ingress.receive(second);
        await ingress.waitForIdle();

        expect(receivedBodies).toEqual([`first caption\n\n${notice}`, "next message"]);
        expect(receivedMedia[0]).toEqual([
          expect.objectContaining({ path: "/tmp/googlechat-first.png", contentType: "image/png" }),
          expect.objectContaining({ contentType: "application/pdf" }),
        ]);
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(notice));
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
      },
    );
  },
);

it.each([
  ["identity", undefined, undefined, "Alvin", "_Alvin is typing..._"],
  [
    "account over agent",
    "Workspace Bot",
    "Agent Name",
    "Identity Name",
    "_Workspace Bot is typing..._",
  ],
  ["agent over identity", undefined, "Agent Name", "Identity Name", "_Agent Name is typing..._"],
  ["fallback", " ", " ", " ", "_OpenClaw is typing..._"],
] as const)(
  "uses %s in the typing message",
  async (_name, accountName, name, identity, expectedText) => {
    const agent = { name, identity: { name: identity } };
    const { dispatch } = createHarness();
    const account = makeAccount(accountName === undefined ? {} : { name: accountName });
    await dispatch(
      {
        id: "1",
        text: "hello",
        space: { name: "spaces/IDENTITY", type: "DM" },
      },
      {
        account,
        config: { agents: { entries: { "agent-1": agent } } },
      },
    );

    expect(apiMocks.sendGoogleChatMessage).toHaveBeenCalledWith({
      account,
      space: "spaces/IDENTITY",
      text: expectedText,
      thread: undefined,
    });
  },
);

it("forwards bot sender status to the inbound context when allowBots is true", async () => {
  const { buildContext, dispatch } = createHarness();
  await dispatch(
    {
      id: "1",
      text: "hello",
      space: { name: "spaces/DM", type: "DM" },
      sender: { name: "users/sender", displayName: "Sender", type: "BOT" },
    },
    {
      account: makeAccount({ allowBots: true }),
    },
  );

  expect(buildContext).toHaveBeenCalledWith(
    expect.objectContaining({ sender: expect.objectContaining({ isBot: true }) }),
  );
});

it.each([
  {
    name: "a DM to the agent bound to its sender",
    space: { name: "spaces/guestDm", type: "DM" },
    sender: "users/222",
    expected: { agentId: "guest", sessionKey: "agent:guest:main" },
  },
  {
    name: "a DM to the agent bound to its space ahead of the sender's",
    space: { name: "spaces/roomDm", type: "DM" },
    sender: "users/222",
    expected: { agentId: "room", sessionKey: "agent:room:main" },
  },
  {
    name: "another sender's DM to the channel-wide agent",
    space: { name: "spaces/otherDm", type: "DM" },
    sender: "users/333",
    expected: { agentId: "main", sessionKey: "agent:main:main" },
  },
  {
    name: "a space message past its sender's direct binding",
    space: { name: "spaces/team", type: "ROOM" },
    sender: "users/222",
    expected: { agentId: "main", sessionKey: "agent:main:googlechat:group:spaces/team" },
  },
])("routes $name", async ({ space, sender, expected }) => {
  const { resolveAgentRoute } = await vi.importActual<typeof RoutingModule>(
    "openclaw/plugin-sdk/routing",
  );
  inboundMocks.resolveAgentRoute.mockImplementation(resolveAgentRoute);
  const { buildContext, dispatch } = createHarness();
  const match = { channel: "googlechat", accountId: "*" };
  await dispatch(
    { id: "bound", text: "hello", space, sender: { name: sender, type: "HUMAN" } },
    {
      config: {
        agents: { ownership: "explicit", entries: { main: {}, guest: {}, room: {} } },
        bindings: [
          { agentId: "guest", match: { ...match, peer: { kind: "direct", id: "users/222" } } },
          { agentId: "room", match: { ...match, peer: { kind: "direct", id: "spaces/roomDm" } } },
          { agentId: "main", match },
        ],
      },
    },
  );

  expect(buildContext).toHaveBeenCalledWith(
    expect.objectContaining({
      route: expect.objectContaining({
        agentId: expected.agentId,
        routeSessionKey: expected.sessionKey,
      }),
    }),
  );
});

it("drops invalid event timestamps from inbound runtime payloads", async () => {
  const { buildContext, dispatch, runTurn } = createHarness();
  const account = makeAccount({ typingIndicator: "message" });
  await dispatch(
    {
      id: "2",
      text: "hello",
      eventTime: "not-a-timestamp",
    },
    { account },
  );

  const noTimestamp = expect.objectContaining({ timestamp: undefined });
  expect(inboundMocks.buildEnvelope).toHaveBeenCalledWith(noTimestamp);
  expect(buildContext).toHaveBeenCalledWith(noTimestamp);
  expect(readGoogleChatTestIngest(runTurn)?.timestamp).toBeUndefined();
});

describe("Google Chat media fixture cleanup", () => {
  const observeFixture = useIngressFixtureCleanup();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function receiveBeforeCleanup(fail: boolean) {
    const { dispatch, runTurn, saveMediaBuffer } = createHarness();
    const runtime = createRuntimeSpies();
    apiMocks.downloadGoogleChatMedia.mockResolvedValueOnce({
      buffer: Buffer.from("image"),
      contentType: "image/png",
    });
    runTurn.mockImplementation(
      async (params: { turnAdoptionLifecycle?: GoogleChatIngressLifecycle }) => {
        await params.turnAdoptionLifecycle?.onAdopted();
      },
    );
    await withIngressQueue(
      {
        accountId: googleChatMediaTestAccount.accountId,
        runtime,
        dispatch: (event, turnAdoptionLifecycle) =>
          dispatch(event, { runtime, turnAdoptionLifecycle }),
      },
      async (ingress, _queue, stateDir) => {
        const observation = observeFixture(stateDir);
        const stop = ingress.stop;
        vi.spyOn(ingress, "stop").mockImplementation(async () => {
          await stop();
          observation.stopped();
        });
        await ingress.receive(
          makeEvent({
            id: "cleanup",
            text: "fixture media",
            attachments: [attachment("cleanup", "image/png")],
          }),
        );
        await ingress.waitForIdle();
        expect(saveMediaBuffer).toHaveBeenCalledOnce();
        await observation.finish(
          fail ? new Error("deliberate media fixture test failure") : undefined,
        );
      },
    );
  }

  it("closes its database before removing a successful fixture", () => receiveBeforeCleanup(false));
  it.fails("closes its database before removing a failed fixture", () =>
    receiveBeforeCleanup(true));
});
