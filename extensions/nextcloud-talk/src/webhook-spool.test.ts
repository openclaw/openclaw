import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupIngressFixture, throwFixtureErrors } from "./ingress.test-support.js";
import {
  createFileSharedActivityBody,
  createSignedCreateMessageRequest,
  createVoiceMessageActivityBody,
} from "./monitor.test-fixtures.js";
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
  }: {
    log?: SpoolOptions["runtime"]["log"];
    legacyReplayStore?: SpoolOptions["legacyReplayStore"];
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
  ])(
    "durably admits and recovers $kind in its original lane exactly once",
    async ({ body, lane, message }) => {
      const deferred = deferredDelivery();
      const interrupted = startSpool(queue, deferred);
      await receive(interrupted, body);
      await expectClaim(message.messageId, lane, body);
      expectDelivered(deferred, message);
      await interrupted.stop();
      const deliver = adoptedDelivery();
      const recovered = startSpool(queue, deliver);
      await recovered.waitForIdle();
      await receive(recovered, body);
      expect(deliver).toHaveBeenCalledTimes(1);
      expectDelivered(deliver, message);
    },
  );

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

  it.each([
    ["malformed normal-message", activityBody({ id: "4246", content: "{not-json" })],
    ["participant_joined", activityBody({ id: "4243", name: "participant_joined", content: "{}" })],
    [
      "non-message document",
      JSON.stringify({ type: "Create", object: { type: "Document", id: "file-1" } }),
    ],
  ])("ignores %s without consuming its message id", async (_name, body) => {
    const deliver = vi.fn();
    const log = vi.fn();
    await expectIgnored(startSpool(queue, deliver, { log }), body, deliver);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe("Nextcloud webhook fixture cleanup", () => {
  type Observation = {
    root: string;
    databasePath: string;
    bodyReached: boolean;
    deliberateFailureReached: boolean;
    databaseCreated: boolean;
    spoolStopped: boolean;
    closedDatabasePaths: string[];
    removalsAfterClose: boolean[];
  };
  const observations: Observation[] = [];
  const originalClose = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const originalRemove = fs.rm;

  function observeFixture(root: string): Observation {
    const entry: Observation = {
      root,
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      bodyReached: false,
      deliberateFailureReached: false,
      databaseCreated: false,
      spoolStopped: false,
      closedDatabasePaths: [],
      removalsAfterClose: [],
    };
    observations.push(entry);
    return entry;
  }

  beforeEach(() => {
    vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
      async (...args) => {
        const closed = await originalClose(...args);
        const entry = observations.find((observed) => observed.databasePath === args[0]);
        entry?.closedDatabasePaths.push(args[0]);
        return closed;
      },
    );
    vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
      const entry = observations.find((observed) => observed.root === args[0]);
      const databaseClosed = entry?.closedDatabasePaths.includes(entry.databasePath) ?? false;
      const result = await originalRemove(...args);
      entry?.removalsAfterClose.push(databaseClosed);
      return result;
    });
  });

  async function exerciseFixture(fail: boolean) {
    const entry = observeFixture(stateDir);
    const { spool } = startDelivery();
    const stop = spool.stop;
    spool.stop = async () => {
      await stop();
      entry.spoolStopped = true;
    };
    await receive(
      spool,
      createRawEvent({ messageId: fail ? "cleanup-failure" : "cleanup-success" }),
    );
    entry.databaseCreated = (await fs.stat(entry.databasePath)).isFile();
    entry.bodyReached = true;
    if (fail) {
      entry.deliberateFailureReached = true;
      throw new Error("expected fixture body failure");
    }
  }

  it("closes its database before removing a successful fixture", async () => {
    await exerciseFixture(false);
  });

  it.fails("closes its database before removing a failed fixture", async () => {
    await exerciseFixture(true);
  });

  afterAll(async () => {
    const errors: unknown[] = [];
    try {
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map((entry) => entry.root)).size).toBe(2);
      expect(observations.filter((entry) => entry.deliberateFailureReached)).toHaveLength(1);
      for (const entry of observations) {
        expect(entry.bodyReached).toBe(true);
        expect(entry.databaseCreated).toBe(true);
        expect(entry.spoolStopped).toBe(true);
      }
      for (const entry of observations) {
        expect(entry.removalsAfterClose).toEqual([true]);
        expect(entry.closedDatabasePaths).toEqual([entry.databasePath]);
        await expect(fs.stat(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      vi.restoreAllMocks();
    } catch (error) {
      errors.push(error);
    }
    const cleanup = await Promise.allSettled(
      observations.map(async (entry) => {
        await originalClose(entry.databasePath);
        await originalRemove(entry.root, { recursive: true, force: true });
      }),
    );
    errors.push(
      ...cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Nextcloud webhook fixture verification failed");
    }
  });
});
