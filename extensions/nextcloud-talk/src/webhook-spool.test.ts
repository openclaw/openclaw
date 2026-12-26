import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import {
  createPluginRuntimeMock,
  createStartAccountContext,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { OpenAsyncKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIngressFixtureCleanup } from "../../test-support/ingress-fixture-cleanup.test-support.js";
import { resolveNextcloudTalkAccount } from "./accounts.js";
import { nextcloudTalkPlugin } from "./channel.js";
import { cleanupIngressFixture, throwFixtureErrors } from "./ingress.test-support.js";
import {
  createFileSharedActivityBody,
  createReactionAddedBody,
  createReactionRemovedBody,
  createSignedCreateMessageRequest,
  createVoiceMessageActivityBody,
  reactedNote,
  signWebhookBody,
} from "./monitor.test-fixtures.js";
import { resolveWebhookUrl } from "./monitor.test-harness.js";
import { setNextcloudTalkRuntime } from "./runtime.js";
import type { CoreConfig } from "./types.js";
import { createNextcloudTalkWebhookSpool } from "./webhook-spool.js";

type SpoolOptions = Parameters<typeof createNextcloudTalkWebhookSpool>[0];
type NextcloudTalkIngressQueue = NonNullable<SpoolOptions["queue"]>;
type NextcloudTalkIngressPayload = Parameters<NextcloudTalkIngressQueue["enqueue"]>[1];
type NextcloudTalkIngressDeliver = SpoolOptions["deliver"];
const deferredDelivery = () =>
  vi.fn<NextcloudTalkIngressDeliver>(async (_message, lifecycle) => {
    lifecycle.onDeferred();
  });
const adoptedDelivery = () =>
  vi.fn<NextcloudTalkIngressDeliver>(async (_message, lifecycle) => {
    await lifecycle.onAdopted();
  });

function expectDelivered(deliver: NextcloudTalkIngressDeliver, message: object) {
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining(message), expect.any(Object));
}

function activityBody(object: { id: string; name?: string; content: string }) {
  const payload = JSON.parse(createFileSharedActivityBody()) as {
    object: { id: string; name: string; content: string };
  };
  return JSON.stringify({ ...payload, object: { ...payload.object, ...object } });
}

function quoted(content: unknown, object: Record<string, unknown> = {}) {
  return {
    type: "Note",
    actor: { type: "Person", id: "users/ada", name: "Ada" },
    object: { type: "Note", id: "parent-1", content, ...object },
  };
}

function startDelivery(deliver = adoptedDelivery()) {
  return { deliver, spool: startSpool(queue, deliver) };
}

function createRawEvent(params?: {
  messageId?: string;
  roomToken?: string;
  text?: string;
  quote?: unknown;
}) {
  const { body } = createSignedCreateMessageRequest();
  const payload = JSON.parse(body) as {
    object: { id: string; content: string; name: string; inReplyTo?: unknown };
    target: { id: string };
  };
  payload.object.id = params?.messageId ?? "msg-1";
  payload.target.id = params?.roomToken ?? "test-room-token";
  payload.object.content = params?.text ?? "hello";
  payload.object.name = params?.text ?? "hello";
  if (params && Object.hasOwn(params, "quote")) {
    payload.object.inReplyTo = params.quote;
  }
  return JSON.stringify(payload);
}

function startSpool(
  queue: NextcloudTalkIngressQueue,
  deliver: NextcloudTalkIngressDeliver,
  {
    log = vi.fn(),
    legacyReplayStore = null,
    reactionNotifications,
  }: {
    log?: SpoolOptions["runtime"]["log"];
    legacyReplayStore?: SpoolOptions["legacyReplayStore"];
    reactionNotifications?: SpoolOptions["reactionNotifications"];
  } = {},
) {
  const spool = createNextcloudTalkWebhookSpool({
    accountId: "default",
    queue,
    deliver,
    runtime: { error: vi.fn(), log },
    pollIntervalMs: 60_000,
    adoptionStallTimeoutMs: 5_000,
    legacyReplayStore,
    reactionNotifications,
  });
  spools.push(spool);
  return spool;
}

async function receive(spool: ReturnType<typeof startSpool>, body: string) {
  await expect(spool.receive(body)).resolves.toBe("accepted");
  await spool.waitForIdle();
}

async function expectClaim(id: string, laneKey: string, rawEvent: string) {
  expect(await queue.listClaims()).toEqual([
    expect.objectContaining({
      id,
      laneKey,
      payload: expect.objectContaining({ rawEvent }),
    }),
  ]);
}

async function expectIgnored(
  spool: ReturnType<typeof startSpool>,
  body: string,
  deliver: ReturnType<typeof vi.fn>,
) {
  await expect(spool.receive(body)).resolves.toBe("ignored");
  expect(await queue.listPending({ limit: "all" })).toEqual([]);
  expect(deliver).not.toHaveBeenCalled();
}

let queue: NextcloudTalkIngressQueue;
let stateDir: string;
const spools: ReturnType<typeof createNextcloudTalkWebhookSpool>[] = [];
beforeEach(async () => {
  stateDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-nextcloud-ingress-")),
  );
  queue = createChannelIngressQueueForTests<NextcloudTalkIngressPayload>({
    channelId: "nextcloud-talk",
    accountId: "default",
    stateDir,
  });
});
afterEach(async () => {
  const errors = await cleanupIngressFixture({ stateDir, spools });
  try {
    vi.restoreAllMocks();
  } catch (error) {
    errors.push(error);
  }
  throwFixtureErrors(errors);
});

describe("Nextcloud Talk durable ingress", () => {
  it.each([
    ["plain text", "Plain quoted text", "Plain quoted text"],
    [
      "referenced rich labels without unreferenced metadata",
      JSON.stringify({
        message: "Ask {mention-user1} about {file}",
        parameters: {
          "mention-user1": { type: "user", name: "Ada", id: "ada" },
          file: { type: "file", name: "plan.pdf", link: "https://unused.invalid/secret" },
          unused: { name: "Do not include me", link: "https://unused.invalid/other" },
        },
      }),
      "Ask Ada about plan.pdf",
    ],
  ])("delivers %s as quoted context", async (_kind, content, body) => {
    const { deliver, spool } = startDelivery();
    await receive(spool, createRawEvent({ quote: quoted(content) }));
    expectDelivered(deliver, {
      quote: { id: "parent-1", senderId: "users/ada", senderName: "Ada", body },
    });
  });

  it.each([
    ["non-object", "parent-1"],
    ["missing parent", { type: "Note", actor: { id: "users/ada" } }],
    ["malformed structured body", quoted(JSON.stringify({ message: 7, parameters: [] }))],
    ["invalid parent body", quoted({ message: "Wrong shape" })],
  ])("keeps the current message when optional quote is %s", async (_kind, quote) => {
    const { deliver, spool } = startDelivery();
    await receive(spool, createRawEvent({ text: "Current text", quote }));
    expect(deliver).toHaveBeenCalledTimes(1);
    expectDelivered(deliver, { messageId: "msg-1", text: "Current text" });
    expect(deliver.mock.calls[0]?.[0]).not.toHaveProperty("quote");
  });

  it("delivers file metadata without the optional hide-download flag", async () => {
    const { deliver, spool } = startDelivery();
    const envelope = JSON.parse(createFileSharedActivityBody()) as { object: { content: string } };
    const content = JSON.parse(envelope.object.content) as {
      parameters: { file: Record<string, unknown> };
    };
    delete content.parameters.file["hide-download"];
    envelope.object.content = JSON.stringify(content);
    await receive(spool, JSON.stringify(envelope));
    expectDelivered(deliver, { attachment: expect.objectContaining({ hideDownload: false }) });
  });

  it("finishes durable admission for a receive that began before migration-time stop", async () => {
    const migration = Promise.withResolvers<[]>();
    const entries = vi.fn(() => migration.promise);
    const deliver = vi.fn();
    const prune = vi.spyOn(queue, "prune");
    const spool = startSpool(queue, deliver, {
      legacyReplayStore: { entries, clear: vi.fn(async () => {}) },
    });

    const receiving = spool.receive(createRawEvent({ messageId: "msg-before-stop" }));
    const stopping = spool.stop();
    await vi.waitFor(() => expect(entries).toHaveBeenCalledTimes(1));
    migration.resolve([]);

    await expect(receiving).resolves.toBe("accepted");
    await stopping;
    expect(prune).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(await queue.listPending({ limit: "all" })).toHaveLength(1);
  });

  it("migrates the shipped replay guard window into completion tombstones", async () => {
    const store = {
      entries: vi.fn(async () => [{ value: { key: "test-room:msg-legacy", seenAt: Date.now() } }]),
      clear: vi.fn(async () => {}),
    };

    const deliver = adoptedDelivery();
    const spool = startSpool(queue, deliver, { legacyReplayStore: store });
    await spool.ready();
    await receive(spool, createRawEvent({ roomToken: "test-room", messageId: "msg-legacy" }));
    expect(deliver).not.toHaveBeenCalled();
    expect((await queue.enqueue("msg-legacy", {} as NextcloudTalkIngressPayload)).kind).toBe(
      "completed",
    );
    expect(store.clear).toHaveBeenCalledTimes(1);
  });

  it("propagates append failure without live-dispatch fallback", async () => {
    const appendError = new Error("sqlite unavailable");
    const failingQueue = {
      ...queue,
      enqueue: vi.fn().mockRejectedValue(appendError),
    } satisfies NextcloudTalkIngressQueue;
    const deliver = vi.fn();
    const spool = startSpool(failingQueue, deliver);
    await expect(spool.receive(createRawEvent())).rejects.toBe(appendError);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("keeps the claim until adoption finalization reaches its terminal callback", async () => {
    let adopt: (() => void | Promise<void>) | undefined;
    const deliver = vi.fn(async (_message, lifecycle) => {
      lifecycle.onAdoptionFinalizing();
      adopt = lifecycle.onAdopted;
    });
    const spool = startSpool(queue, deliver);
    const rawEvent = createRawEvent({ messageId: "msg-finalizing" });
    await spool.receive(rawEvent);
    await spool.waitForIdle();
    expect(await queue.listClaims()).toHaveLength(1);
    if (!adopt) {
      throw new Error("Expected adoption callback after finalization");
    }

    await adopt();
    await spool.receive(rawEvent);
    await spool.waitForIdle();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      kind: "text",
      body: createRawEvent({
        messageId: "msg-restart",
        text: "What about this?",
        quote: {
          ...quoted(JSON.stringify({ message: "Look north.", parameters: [] }), {
            inReplyTo: { object: { id: "ancestor", content: "Do not include this ancestor" } },
          }),
          actor: { type: "Person", id: "bots/quoted-bot", name: "Quoted bot" },
        },
      }),
      lane: "room:test-room-token",
      message: {
        messageId: "msg-restart",
        roomToken: "test-room-token",
        text: "What about this?",
        senderId: "alice",
        mediaType: "text/plain",
        quote: {
          id: "parent-1",
          senderId: "bots/quoted-bot",
          senderName: "Quoted bot",
          body: "Look north.",
        },
      },
    },
    {
      kind: "file_shared",
      body: createFileSharedActivityBody({ fileSize: 1_234_567 }),
      lane: "room:redacted-room-token",
      message: {
        messageId: "4242",
        roomToken: "redacted-room-token",
        senderId: "users/alice",
        senderName: "Alice",
        roomName: "Receipts",
        text: "@openclaw please inspect this receipt",
        timestamp: expect.any(Number),
        attachment: {
          fileId: "9001",
          name: "receipt.pdf",
          mimeType: "application/pdf",
          declaredSizeBytes: 1_234_567,
          shareUrl: "https://nextcloud.example/s/redacted-share-token",
          hideDownload: false,
        },
      },
    },
    {
      kind: "voice",
      body: createVoiceMessageActivityBody(),
      lane: "room:redacted-room-token",
      message: {
        messageId: "4250",
        roomToken: "redacted-room-token",
        senderId: "users/alice",
        senderName: "Alice",
        roomName: "Voice notes",
        text: "",
        attachment: {
          fileId: "9010",
          name: "voice-note.wav",
          mimeType: "audio/wav",
          declaredSizeBytes: 557_804,
          shareUrl: "https://nextcloud.example/s/redacted-voice-share-token",
          hideDownload: false,
        },
      },
    },
    {
      kind: "reaction",
      body: createReactionAddedBody(),
      reactionNotifications: "all" as const,
      lane: "room:redacted-room-token",
      message: {
        messageId: "4243:reaction:ab20ea7273275003362ba906291a4cf0",
        roomToken: "redacted-room-token",
        senderId: "users/alice",
        senderName: "Alice",
        roomName: "Receipts",
        text: "[reacted with 👍 to message 4243]",
        reaction: {
          emoji: "👍",
          messageId: "4243",
          body: "Proposal: archive the three receipts and file the fourth for review.",
        },
      },
    },
  ])(
    "durably admits and recovers $kind in its original lane exactly once",
    async ({ body, lane, message, reactionNotifications }) => {
      const deferred = deferredDelivery();
      const interrupted = startSpool(queue, deferred, { reactionNotifications });
      await receive(interrupted, body);
      await expectClaim(message.messageId, lane, body);
      expectDelivered(deferred, message);
      await interrupted.stop();
      const deliver = adoptedDelivery();
      const recovered = startSpool(queue, deliver, { reactionNotifications });
      await recovered.waitForIdle();
      await receive(recovered, body);
      expect(deliver).toHaveBeenCalledTimes(1);
      expectDelivered(deliver, message);
    },
  );

  it("starts one turn per signed reaction event and none for an exact replay", async () => {
    const core = createPluginRuntimeMock({
      state: {
        openChannelIngressQueue: <T, M = unknown, C = unknown>() =>
          createChannelIngressQueueForTests<T, M, C>({
            channelId: "nextcloud-talk",
            accountId: "default",
            stateDir,
          }),
        openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions) =>
          createPluginStateKeyedStoreForTests<T>("nextcloud-talk", {
            ...options,
            env: { OPENCLAW_STATE_DIR: stateDir },
          }),
      },
    });
    setNextcloudTalkRuntime(core);
    const webhookPath = "/nextcloud-reactions";
    const cfg: CoreConfig = {
      channels: {
        "nextcloud-talk": {
          baseUrl: "https://nextcloud.example",
          botSecret: "nextcloud-secret",
          webhookPath,
          reactionNotifications: "all",
          groupPolicy: "open",
          rooms: { "redacted-room-token": { requireMention: false } },
        },
      },
    };
    const controller = new AbortController();
    const ready = createDeferred<void>();
    const task = nextcloudTalkPlugin.gateway!.startAccount!(
      createStartAccountContext({
        cfg,
        account: resolveNextcloudTalkAccount({ cfg }),
        abortSignal: controller.signal,
        statusPatchSink: (patch) => {
          if (patch.lifecycle === "ready") {
            ready.resolve();
          }
        },
      }),
    );
    try {
      await Promise.race([ready.promise, task]);
      const postAndSettle = async (body: string) => {
        const response = await fetch(resolveWebhookUrl(webhookPath), {
          method: "POST",
          ...signWebhookBody(body),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-openclaw-delivery-accepted")).toBe("durable");
        await vi.waitFor(async () => {
          expect(await queue.listPending({ limit: "all" })).toEqual([]);
          expect(await queue.listClaims()).toEqual([]);
        });
      };
      const first = createReactionAddedBody();
      await postAndSettle(first);
      await postAndSettle(createReactionAddedBody({ published: "2026-12-26T05:43:21+00:00" }));
      await postAndSettle(
        createReactionAddedBody({ actor: { type: "Person", id: "users/bob", name: "Bob" } }),
      );
      await postAndSettle(createReactionAddedBody({ content: "👎" }));
      await postAndSettle(first);
      expect(
        vi
          .mocked(core.channel.inbound.dispatch)
          .mock.calls.map(([request]) => request.ctxPayload.MessageSid),
      ).toEqual([
        "4243:reaction:ab20ea7273275003362ba906291a4cf0",
        "4243:reaction:d973c28fd3482ee0cdd93d719fed5739",
        "4243:reaction:e9617107d6b25bd04e743c9de8a809c6",
        "4243:reaction:4666910aaae2ac3d948039ec490bf6ea",
      ]);
    } finally {
      controller.abort();
      await task;
    }
  });

  it("completes a pending reaction without delivery after notifications are turned off", async () => {
    const eventId = "4243:reaction:ab20ea7273275003362ba906291a4cf0";
    const body = createReactionAddedBody();
    const interrupted = startSpool(queue, deferredDelivery(), { reactionNotifications: "all" });
    await receive(interrupted, body);
    await expectClaim(eventId, "room:redacted-room-token", body);
    await interrupted.stop();

    const deliver = adoptedDelivery();
    const log = vi.fn();
    const disabled = startSpool(queue, deliver, { log, reactionNotifications: "off" });
    await disabled.waitForIdle();
    expect(log).toHaveBeenCalledWith(
      "nextcloud-talk: drop reaction on message 4243 (reactionNotifications=off)",
    );
    await disabled.stop();

    const reenabled = startSpool(queue, deliver, { reactionNotifications: "all" });
    await receive(reenabled, body);
    expect(deliver).not.toHaveBeenCalled();
    expect((await queue.enqueue(eventId, {} as NextcloudTalkIngressPayload)).kind).toBe(
      "completed",
    );
  });

  it("bounds malformed file metadata as an unavailable attachment", async () => {
    const body = activityBody({
      id: "4245",
      content: JSON.stringify({ message: "{file}", parameters: { file: { type: "file" } } }),
    });
    const { deliver, spool } = startDelivery(vi.fn<NextcloudTalkIngressDeliver>(async () => {}));
    await receive(spool, body);
    await receive(spool, body);
    expect(deliver).toHaveBeenCalledTimes(1);
    expectDelivered(deliver, {
      messageId: "4245",
      text: "",
      attachmentIssue: "media_missing_metadata",
    });
    expect(deliver.mock.calls[0]?.[0]).not.toHaveProperty("attachment");
  });

  it.each<[string, string, SpoolOptions["reactionNotifications"]?]>([
    ["malformed normal-message", activityBody({ id: "4246", content: "{not-json" })],
    ["participant_joined", activityBody({ id: "4243", name: "participant_joined", content: "{}" })],
    [
      "non-message document",
      JSON.stringify({ type: "Create", object: { type: "Document", id: "file-1" } }),
    ],
    ["reaction by default", createReactionAddedBody()],
    ["reaction with notifications off", createReactionAddedBody(), "off"],
    [
      "bot reaction",
      createReactionAddedBody({
        actor: {
          type: "Person",
          id: "bots/bot-0123456789abcdef0123456789abcdef01234567",
          name: "OpenClaw",
        },
      }),
      "all",
    ],
    ["reaction removal", createReactionRemovedBody(), "all"],
    ["reaction without a timestamp", createReactionAddedBody({ published: undefined }), "all"],
    ["reaction with an empty emoji", createReactionAddedBody({ content: "" }), "all"],
    [
      "reaction with an oversized emoji",
      createReactionAddedBody({ content: "a".repeat(33) }),
      "all",
    ],
    [
      "reaction on a non-numeric message id",
      createReactionAddedBody({ object: { ...reactedNote, id: "4243:reaction:1" } }),
      "all",
    ],
    [
      "reaction outside a conversation",
      createReactionAddedBody({
        target: { type: "Note", id: "redacted-room-token", name: "Receipts" },
      }),
      "all",
    ],
  ])("ignores %s without consuming its message id", async (_name, body, reactionNotifications) => {
    const deliver = vi.fn();
    const log = vi.fn();
    await expectIgnored(startSpool(queue, deliver, { log, reactionNotifications }), body, deliver);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe("Nextcloud webhook fixture cleanup", () => {
  const observeFixture = useIngressFixtureCleanup();

  async function exerciseFixture(fail: boolean) {
    const entry = observeFixture(stateDir);
    const { spool } = startDelivery();
    const stop = spool.stop;
    spool.stop = async () => {
      await stop();
      entry.stopped();
    };
    await receive(
      spool,
      createRawEvent({ messageId: fail ? "cleanup-failure" : "cleanup-success" }),
    );
    await entry.finish(fail ? new Error("expected fixture body failure") : undefined);
  }

  it("closes its database before removing a successful fixture", async () => {
    await exerciseFixture(false);
  });

  it.fails("closes its database before removing a failed fixture", async () => {
    await exerciseFixture(true);
  });
});
