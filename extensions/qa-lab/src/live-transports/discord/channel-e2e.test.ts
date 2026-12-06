import type { EventEmitter } from "node:events";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as credentialLease from "../shared/credential-lease.runtime.js";
import { createDiscordQaTransportAdapter } from "./adapter.runtime.js";
import { recoverDiscordChannelE2eCleanup } from "./channel-e2e-cleanup.js";
import type { DiscordE2eNativeMessage } from "./channel-e2e-recorder.js";
import * as channelE2e from "./channel-e2e.js";
import { createDiscordChannelE2eSession, type DiscordChannelE2eSession } from "./channel-e2e.js";
import { createFlowInput, runtimeEnv } from "./discord-flow.test-support.js";
import * as testing from "./discord-live.runtime.js";

const socketHarness = vi.hoisted(() => ({
  current: undefined as (EventEmitter & { terminate(): void }) | undefined,
}));
vi.mock("ws", async () => {
  // Vitest hoists this factory before static imports; the fake socket needs EventEmitter here.
  const { EventEmitter } = await import("node:events");
  return {
    default: class Socket extends EventEmitter {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        super();
        socketHarness.current = this;
        this.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
      }
      receive(packet: unknown) {
        queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify(packet))));
      }
      send(value: string) {
        const packet: unknown = JSON.parse(value);
        if (packet && typeof packet === "object" && "op" in packet && packet.op === 2) {
          this.receive({
            op: 0,
            s: 1,
            t: "READY",
            d: { user: { id: "423456789012345678", bot: true } },
          });
        }
      }
      terminate() {
        this.readyState = 3;
      }
    },
  };
});
const guildId = "123456789012345678";
const channelId = "223456789012345678";
const sutId = "323456789012345678";
const driverId = "423456789012345678";
function nativeMessage(
  id: string,
  content: string,
  overrides: Partial<DiscordE2eNativeMessage> = {},
) {
  return { id, content, channel_id: channelId, author: { id: sutId }, ...overrides };
}
function messageMutation(method: "POST" | "DELETE", id = "", actor: "driver" | "sut" = "driver") {
  return {
    method,
    route: `/channels/${channelId}/messages${id ? `/${id}` : ""}`,
    token: `Bot ${actor}-token`,
  };
}
function expectEvents(rows: Record<string, unknown>[], ...expected: Record<string, unknown>[]) {
  expect(rows).toEqual(expect.arrayContaining(expected.map((row) => expect.objectContaining(row))));
}
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sessions: DiscordChannelE2eSession[] = [];
afterEach(async () => {
  await Promise.all(
    sessions.splice(0).map(async (session) => {
      await session.stop();
      await session.cleanup().catch(() => {});
    }),
  );
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(options: { manageThreads?: boolean; missingPermissions?: boolean } = {}) {
  const outputDir = tempDirs.make("discord-e2e-");
  const controller = new AbortController();
  let leaseActive = true;
  let nextId = 523456789012345678n;
  let sequence = 1;
  const messages = new Map<string, DiscordE2eNativeMessage>();
  const threads = new Map<string, { archived: boolean }>();
  const mutations: Array<{ method: string; route: string; token: string | null }> = [];
  const permissions = [6, 10, 11, 15, 16, 35, 38, ...(options.manageThreads ? [34] : [])]
    .reduce((bits, bit) => bits | (1n << BigInt(bit)), 0n)
    .toString();
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const route = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    const token = new Headers(init?.headers).get("Authorization");
    if (method !== "GET") {
      mutations.push({ method, route, token });
    }
    if (route === "/users/@me") {
      return Response.json({ id: token === "Bot sut-token" ? sutId : driverId, bot: true });
    }
    if (route === `/guilds/${guildId}/roles`) {
      return Response.json([
        { id: guildId, permissions: options.missingPermissions ? "0" : permissions },
      ]);
    }
    if (route.startsWith(`/guilds/${guildId}/members/`)) {
      return Response.json({ roles: [] });
    }
    if (route === `/channels/${channelId}`) {
      return Response.json({ id: channelId, guild_id: guildId, type: 0 });
    }
    const thread = route.match(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/u);
    if (thread && method === "POST") {
      threads.set(thread[2]!, { archived: false });
      return Response.json({ id: thread[2], parent_id: channelId, guild_id: guildId, type: 11 });
    }
    const messageRoute = route.match(/^\/channels\/(\d+)\/messages(?:\/(\d+))?$/u);
    if (messageRoute) {
      const target = messageRoute[1]!;
      const id = messageRoute[2];
      if (method === "POST") {
        const body = z
          .object({
            content: z.string(),
            message_reference: z.object({ message_id: z.string() }).optional(),
          })
          .parse(JSON.parse(z.string().parse(init?.body)));
        const message = nativeMessage(String(nextId++), body.content, {
          channel_id: target,
          author: { id: driverId },
          message_reference: body.message_reference,
        });
        messages.set(message.id, message);
        return Response.json(message);
      }
      if (method === "DELETE" && id) {
        messages.delete(id);
        return new Response(null, { status: 204 });
      }
      if (method === "GET") {
        if (id) {
          return messages.has(id)
            ? Response.json(messages.get(id))
            : Response.json({ message: "Unknown message" }, { status: 404 });
        }
        return Response.json(
          [...messages.values()].filter((message) => message.channel_id === target),
        );
      }
    }
    if (/^\/channels\/\d+$/u.test(route)) {
      const id = route.split("/").at(-1)!;
      const metadata = threads.get(id);
      if (metadata && method === "GET") {
        return Response.json({
          id,
          parent_id: channelId,
          guild_id: guildId,
          type: 11,
          owner_id: driverId,
          thread_metadata: metadata,
        });
      }
      if (metadata && method === "PATCH") {
        metadata.archived = true;
      }
      if (method === "GET") {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fixture route ${method} ${route}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const assertLeaseActive = () => {
    if (!leaseActive) {
      throw new Error("lease expired");
    }
  };
  const session = createDiscordChannelE2eSession({
    runtimeEnv,
    driverId,
    sutId,
    outputDir,
    scenarioId: "discord-regression",
    signal: controller.signal,
    assertLeaseActive,
    assertActive: assertLeaseActive,
    waitForSutReady: async () => {},
  });
  sessions.push(session);
  return {
    session,
    driver: session.driver,
    controller,
    messages,
    mutations,
    fetcher,
    async receiptFile() {
      const [directory] = await readdir(outputDir);
      return path.join(outputDir, directory!, "cleanup-receipts.json");
    },
    loseLease: () => {
      leaseActive = false;
    },
    emit(kind: string, data: Record<string, unknown>) {
      const packet = {
        op: 0,
        s: ++sequence,
        t: kind,
        d: { channel_id: channelId, guild_id: guildId, ...data },
      };
      socketHarness.current!.emit("message", Buffer.from(JSON.stringify(packet)));
    },
    async evidence() {
      const [directory] = await readdir(outputDir);
      const file = path.join(outputDir, directory!, "events.ndjson");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
      return (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

describe("Discord agent E2E authority and evidence", () => {
  it("replays private receipts without the live session or claiming other bot traffic", async () => {
    const f = fixture();
    const starter = await f.driver.send({ text: "owned" });
    const { threadId } = await f.driver.thread({ name: "owned", messageId: starter.id });
    const trigger = await f.driver.send({ text: "trigger", threadId });
    const sutReply = nativeMessage("623456789012345679", "answer", {
      channel_id: threadId,
      message_reference: { message_id: trigger.id },
    });
    const unrelated = nativeMessage("623456789012345680", "unrelated", { channel_id: threadId });
    for (const message of [sutReply, unrelated]) {
      f.messages.set(message.id, message);
      f.emit("MESSAGE_CREATE", message);
    }
    await f.session.stop();
    const receiptFile = await f.receiptFile();
    expect((await stat(receiptFile)).mode & 0o777).toBe(0o600);
    const recover = () =>
      recoverDiscordChannelE2eCleanup({ receiptFile, env: runtimeEnv, assertActive() {} });
    // An author mismatch must fail before any cleanup writes, even with valid bot credentials.
    f.messages.set(sutReply.id, { ...sutReply, author: { id: driverId } });
    await expect(recover()).rejects.toThrow("different author or channel");
    expect([...f.messages.keys()]).toEqual([starter.id, trigger.id, sutReply.id, unrelated.id]);
    f.messages.set(sutReply.id, sutReply);
    const result = { messagesAbsent: 3, threadDispositions: ["archived"] };
    await expect(recover()).resolves.toEqual(result);
    expect([...f.messages.keys()]).toEqual([unrelated.id]);
    await expect(recover()).resolves.toEqual(result);
  });

  it("reading an unrelated message does not grant mutation or cleanup ownership", async () => {
    const f = fixture();
    const unrelated = "623456789012345678";
    const preexisting = nativeMessage(unrelated, "preexisting", { author: { id: driverId } });
    f.messages.set(unrelated, preexisting);
    await f.driver.doctor();
    await f.driver.read({ messageId: unrelated });
    await expect(f.driver.edit({ messageId: unrelated, text: "changed" })).rejects.toThrow(
      "unowned",
    );
    await expect(f.driver.delete({ messageId: unrelated })).rejects.toThrow("unowned");
    await expect(f.driver.react({ messageId: unrelated, emoji: "fixture" })).rejects.toThrow(
      "unowned",
    );
    await expect(f.driver.send({ threadId: unrelated, text: "foreign thread" })).rejects.toThrow(
      "not created",
    );
    const own = await f.driver.send({ text: "owned" });
    await f.session.stop();
    await f.session.cleanup();
    expect(f.messages.has(own.id)).toBe(false);
    expect(f.messages.get(unrelated)?.content).toBe("preexisting");
    expect(f.mutations).toEqual([messageMutation("POST"), messageMutation("DELETE", own.id)]);
  });

  it("reports missing native permissions as failures instead of skipping lifecycle operations", async () => {
    const f = fixture({ missingPermissions: true });
    expect(await f.driver.doctor()).toMatchObject({
      ok: false,
      capabilities: { unavailable: [{ reason: expect.stringContaining("missing ViewChannel") }] },
    });
    expect(f.mutations).toEqual([]);
  });

  it("retains an acknowledged write racing cancellation and cleans it with still-held lease authority", async () => {
    const f = fixture();
    await f.driver.doctor();
    const started = createDeferred<void>();
    const response = createDeferred<Response>();
    const id = "523456789012345679";
    f.fetcher.mockImplementationOnce(async () => {
      started.resolve();
      return await response.promise;
    });
    const sending = f.driver.send({ text: "racing abort" });
    const rejected = expect(sending).rejects.toThrow("scenario cancelled");
    await started.promise;
    f.controller.abort(new Error("scenario cancelled"));
    f.messages.set(id, nativeMessage(id, "racing abort", { author: { id: driverId } }));
    response.resolve(Response.json(f.messages.get(id)));
    await rejected;
    await expect(f.driver.send({ text: "after cancellation" })).rejects.toThrow(
      "scenario cancelled",
    );
    await f.session.stop();
    await f.session.cleanup();
    expect(f.messages.has(id)).toBe(false);
    expectEvents(await f.evidence(), { source: "cleanup", ok: true });
  });

  it("retains a correlated SUT reply delivered after fixture admission stops", async () => {
    const f = fixture();
    const trigger = await f.driver.send({ text: "owned trigger", mention: true });
    await f.session.stop();
    await expect(f.driver.send({ text: "too late" })).rejects.toThrow();
    const id = "623456789012345678";
    const lateReply = nativeMessage(id, "shutdown reply", {
      message_reference: { message_id: trigger.id },
    });
    f.messages.set(id, lateReply);
    f.emit("MESSAGE_CREATE", lateReply);
    await f.session.cleanup();
    expect(f.messages.has(id)).toBe(false);
    expect(f.mutations).toContainEqual(messageMutation("DELETE", id, "sut"));
  });

  it("cleans marker-correlated replies after a recorder failure without claiming unrelated messages", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const marker = "OWNED_REPLY_MARKER";
    const trigger = await f.driver.send({ text: `reply with ${marker}`, mention: true });
    const thread = await f.driver.thread({ name: "owned thread", messageId: trigger.id });
    const waiting = f.driver.waitForReply({ afterMessageId: trigger.id, textIncludes: marker });
    const rejected = expect(waiting).rejects.toThrow("closed (1006)");
    await vi.advanceTimersByTimeAsync(0);
    const reply = nativeMessage("623456789012345678", marker);
    const unrelated: DiscordE2eNativeMessage[] = [
      { ...reply, id: "523456789012345677" },
      { ...reply, id: "623456789012345679", content: "another conversation" },
      { ...reply, id: "623456789012345680", author: { id: driverId } },
      { ...reply, id: "623456789012345681", channel_id: thread.threadId },
      {
        ...reply,
        id: "623456789012345682",
        message_reference: { message_id: "923456789012345678" },
      },
    ];
    for (const message of [reply, ...unrelated]) {
      f.messages.set(message.id, message);
      f.emit("MESSAGE_CREATE", message);
    }
    socketHarness.current!.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    await f.session.stop();
    await expect(f.session.cleanup()).rejects.toThrow("closed (1006)");

    expect(f.messages.has(trigger.id)).toBe(false);
    expect(f.messages.has(reply.id)).toBe(false);
    expect(unrelated.every((message) => f.messages.has(message.id))).toBe(true);
    const deletions = f.mutations.filter((row) => row.method === "DELETE");
    expect(deletions).toEqual(
      expect.arrayContaining([
        messageMutation("DELETE", trigger.id),
        messageMutation("DELETE", reply.id, "sut"),
      ]),
    );
    expect(deletions).toHaveLength(2);
    expectEvents(
      await f.evidence(),
      { source: "correlation", messageId: reply.id, triggerMessageId: trigger.id },
      { source: "recorder", continuous: false },
    );
  });

  it("never retries an uncertain write or sweeps the channel to conceal its missing receipt", async () => {
    const f = fixture();
    await f.driver.doctor();
    f.fetcher.mockRejectedValueOnce(
      new Error("connection lost after Discord accepted the request"),
    );
    const before = f.fetcher.mock.calls.length;
    await expect(f.driver.send({ text: "uncertain" })).rejects.toThrow("connection lost");
    expect(f.fetcher.mock.calls.length - before).toBe(1);
    await f.session.stop();
    await expect(f.session.cleanup()).rejects.toThrow("cleanup incomplete");
    expect(f.mutations).toEqual([]);
    expect((await f.evidence()).find((row) => row.source === "cleanup")).toMatchObject({
      ok: false,
    });
  });

  it("preserves authorless revisions and reaction actors while excluding foreign channels", async () => {
    const f = fixture();
    const trigger = await f.driver.send({ text: "reply with UNIQUE_MARKER", mention: true });
    // Cursor, author and reference rejection are covered by recorder-failure cleanup above.
    f.emit(
      "MESSAGE_CREATE",
      nativeMessage("523456789012345680", "UNIQUE_MARKER", { channel_id: "923456789012345678" }),
    );
    const sutReplyId = "523456789012345682";
    f.emit(
      "MESSAGE_CREATE",
      nativeMessage(sutReplyId, "draft", { message_reference: { message_id: trigger.id } }),
    );
    f.emit("MESSAGE_UPDATE", { id: sutReplyId, content: "UNIQUE_MARKER" });
    const reply = await f.driver.waitForReply({
      afterMessageId: trigger.id,
      textIncludes: "UNIQUE_MARKER",
      timeoutMs: 100,
    });
    expect(reply.id).toBe(sutReplyId);
    f.emit("MESSAGE_REACTION_ADD", {
      message_id: trigger.id,
      user_id: sutId,
      emoji: { name: "fixture", id: "823456789012345678" },
    });
    f.emit("TYPING_START", { user_id: sutId });
    f.emit("MESSAGE_DELETE", { id: sutReplyId });
    socketHarness.current!.emit("close", 4004);
    expect(() => f.driver.assertActive()).toThrow("closed");
    await f.session.stop();
    await expect(f.session.cleanup()).rejects.toThrow("closed");
    const evidence = await f.evidence();
    expectEvents(
      evidence,
      {
        kind: "MESSAGE_UPDATE",
        actor: "sut",
        messageId: sutReplyId,
        triggerMessageId: trigger.id,
        text: "UNIQUE_MARKER",
      },
      { kind: "MESSAGE_DELETE", actor: "sut", messageId: sutReplyId, deletedText: "UNIQUE_MARKER" },
      { kind: "MESSAGE_REACTION_ADD", actor: "sut", isDrivenMessage: true, messageId: trigger.id },
      { kind: "TYPING_START", actor: "sut" },
      { source: "recorder", continuous: false },
    );
    expect(evidence.some((row) => row.messageId === "523456789012345680")).toBe(false);
    expect(f.mutations.filter((row) => row.method === "DELETE").map((row) => row.route)).toEqual([
      `/channels/${channelId}/messages/${trigger.id}`,
      `/channels/${channelId}/messages/${sutReplyId}`,
    ]);
  });

  it.each([false, true])(
    "reports thread archival versus deletion using existing permissions (manage threads: %s)",
    async (manageThreads) => {
      const f = fixture({ manageThreads });
      const root = await f.driver.send({ text: "thread root" });
      const thread = await f.driver.thread({ name: "qa-owned", messageId: root.id });
      const child = await f.driver.send({ text: "thread child", threadId: thread.threadId });
      await f.session.stop();
      await f.session.cleanup();
      const cleanup = (await f.evidence()).find((row) => row.source === "cleanup");
      const disposition = {
        threadId: thread.threadId,
        action: manageThreads ? "delete" : "archive",
        result: "removed",
      };
      expect(cleanup).toMatchObject({ ok: true, threadDispositions: [disposition] });
      expect(
        f.mutations
          .filter((row) => row.method === "DELETE")
          .slice(0, 2)
          .map((row) => row.route),
      ).toEqual([
        `/channels/${thread.threadId}/messages/${child.id}`,
        `/channels/${channelId}/messages/${root.id}`,
      ]);
    },
  );

  it("stops native effects and preserves owned cleanup failures after lease loss", async () => {
    const f = fixture();
    const message = await f.driver.send({ text: "owned but expired" });
    const writesBefore = f.mutations.length;
    f.loseLease();
    await expect(f.driver.edit({ messageId: message.id, text: "forbidden" })).rejects.toThrow(
      "lease expired",
    );
    await f.session.stop();
    await expect(f.session.cleanup()).rejects.toThrow("cleanup incomplete");
    expect(f.mutations).toHaveLength(writesBefore);
    expect(f.messages.has(message.id)).toBe(true);
  });
});

function mockAdapterIo(sutUserId = sutId) {
  const release = vi.fn(async () => {});
  const heartbeatStop = vi.fn(async () => {});
  vi.spyOn(credentialLease, "acquireQaCredentialLease").mockResolvedValue({
    kind: "discord",
    source: "convex",
    payload: runtimeEnv,
    assertHealthy() {},
    heartbeat: vi.fn(async () => {}),
    heartbeatIntervalMs: 30_000,
    leaseTtlMs: 120_000,
    release,
  });
  vi.spyOn(credentialLease, "startQaCredentialLeaseHeartbeat").mockReturnValue({
    getFailure: () => null,
    stop: heartbeatStop,
    throwIfFailed: vi.fn(),
    whenFailed: new Promise<Error>(() => {}),
  });
  vi.spyOn(testing, "getCurrentDiscordUser")
    .mockResolvedValueOnce({ id: driverId, bot: true })
    .mockResolvedValueOnce({ id: sutUserId, bot: true });
  const poll = vi.spyOn(testing, "pollChannelMessages");
  poll.mockRejectedValue(new Error("observer stopped"));
  const context = {
    channelId: "discord",
    driver: "live",
    outputDir: "/unused",
    credentials: {
      acquire: credentialLease.acquireQaCredentialLease,
      startHeartbeat: credentialLease.startQaCredentialLeaseHeartbeat,
    },
    messages: { addInboundMessage: vi.fn(), addOutboundMessage: vi.fn(), editMessage: vi.fn() },
  } satisfies Parameters<typeof createDiscordQaTransportAdapter>[0];
  return { context, heartbeatStop, poll, release };
}

it.each([false, true])("orders cleanup (heartbeat failure: %s)", async (heartbeatFails) => {
  const { context, heartbeatStop, poll, release } = mockAdapterIo();
  const pendingPoll = createDeferred<never>();
  poll.mockReturnValue(pendingPoll.promise);
  if (heartbeatFails) {
    heartbeatStop.mockRejectedValue(new Error("heartbeat shutdown failed"));
  }
  const adapter = await createDiscordQaTransportAdapter(context);
  expect(poll).toHaveBeenCalledOnce();

  const drained = vi.fn();
  const cleanup = adapter.cleanup?.().then(drained);
  await Promise.resolve();
  expect(drained).not.toHaveBeenCalled();
  pendingPoll.reject(new Error("observer stopped"));
  await cleanup;

  expect(drained).toHaveBeenCalledOnce();
  expect(heartbeatStop).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  const postStopCleanup = adapter.cleanupAfterGatewayStop?.();
  if (heartbeatFails) {
    await expect(postStopCleanup).rejects.toThrow("heartbeat shutdown failed");
  } else {
    await postStopCleanup;
  }
  expect(heartbeatStop).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(heartbeatStop).toHaveBeenCalledBefore(release);
});

it("defers native cleanup until Gateway stop and releases even when native cleanup fails", async () => {
  const { context, heartbeatStop, release } = mockAdapterIo();
  const outputDir = tempDirs.make("discord-adapter-cleanup-");
  const createSession = channelE2e.createDiscordChannelE2eSession;
  const nativeCleanup = vi.fn(async () => {
    throw new Error("native cleanup failed");
  });
  vi.spyOn(channelE2e, "createDiscordChannelE2eSession").mockImplementation((params) => {
    const session = createSession(params);
    vi.spyOn(session.driver, "doctor").mockResolvedValue({
      ok: true,
      checks: [],
      capabilities: { automated: [], observationOnly: [], manualClient: [], unavailable: [] },
    });
    vi.spyOn(session, "cleanup").mockImplementation(nativeCleanup);
    return session;
  });
  const adapter = await createDiscordQaTransportAdapter({
    ...context,
    adapterOptions: { agentE2e: true },
  });
  await adapter.prepareFlow?.(createFlowInput(outputDir));
  await adapter.cleanup?.();
  expect(nativeCleanup).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  await expect(adapter.cleanupAfterGatewayStop?.()).rejects.toThrow("native cleanup failed");
  expect(nativeCleanup).toHaveBeenCalledBefore(heartbeatStop);
  expect(heartbeatStop).toHaveBeenCalledBefore(release);
});

it.each([
  [driverId, "requires two distinct bots"],
  ["523456789012345678", "application id must match"],
])("immediately releases for invalid SUT %s (%s)", async (invalidSutId, error) => {
  const { context, heartbeatStop, poll, release } = mockAdapterIo(invalidSutId);

  await expect(createDiscordQaTransportAdapter(context)).rejects.toThrow(error);

  expect(poll).not.toHaveBeenCalled();
  expect(heartbeatStop).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});
