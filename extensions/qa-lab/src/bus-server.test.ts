import { Agent, createServer, request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { QaBusPollResult } from "openclaw/plugin-sdk/qa-channel-protocol";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createMockIncomingRequest, postRawWebhook } from "openclaw/plugin-sdk/test-env";
import * as webhookIngress from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { closeQaHttpServer, readQaJsonBody, startQaBusServer } from "./bus-server.js";
import { createQaBusState } from "./bus-state.js";

async function requestOnce(params: { port: number; agent: Agent }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: params.port,
        path: "/",
        agent: params.agent,
      },
      (res) => {
        res.resume();
        res.on("end", resolve);
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function pollQaBus({
  baseUrl,
  ...body
}: {
  baseUrl: string;
  accountId: string;
  cursor: number;
  completedEventCursors?: number[];
  adoptedEventCursors?: number[];
  timeoutMs: number;
}): Promise<QaBusPollResult> {
  const response = await postQaBusJson(baseUrl, "/v1/poll", body);
  if (!response.ok) {
    throw new Error(`qa-bus request failed: ${response.status}`);
  }
  return (await response.json()) as QaBusPollResult;
}

async function postQaBusJson(baseUrl: string, path: string, body: unknown) {
  return await postQaBusRawJson(baseUrl, path, JSON.stringify(body));
}

async function postQaBusRawJson(baseUrl: string, path: string, body: string) {
  return await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual(body);
}
async function expectSuccess(response: Response, body: object) {
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject(body);
}
const messageIds = (result: QaBusPollResult) =>
  result.events.flatMap((event) => ("message" in event ? [event.message.id] : []));

it("reloads the capped pre-auth deadline for QA JSON reads", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
  using read = vi.spyOn(webhookIngress, "readRequestBodyWithLimit");
  try {
    for (const [configured, expected] of [
      [undefined, 5_000],
      [350, 350],
      [12_000, 5_000],
    ] as const) {
      setRuntimeConfigSnapshot(
        configured ? { timeouts: { "webhook.body.pre-auth": configured } } : {},
      );
      const req = createMockIncomingRequest(["{}"]);
      await expect(readQaJsonBody(req)).resolves.toEqual({});
      expect(read.mock.lastCall?.[1].timeoutMs).toBe(expected);
    }
  } finally {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  }
});

describe("closeQaHttpServer", () => {
  it("closes idle keep-alive sockets so suite processes can exit", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        connection: "keep-alive",
      });
      res.end("ok");
    });
    const agent = new Agent({ keepAlive: true });
    const port = await listenOnLoopback(server);

    try {
      await requestOnce({ port, agent });
      const startedAt = Date.now();
      await closeQaHttpServer(server);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      agent.destroy();
      server.closeAllConnections?.();
    }
  });
});

describe("qa-bus server", () => {
  const stops: Array<() => Promise<void>> = [];
  async function fixture(state = createQaBusState()) {
    const bus = await startQaBusServer({ state });
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= bus.stop());
    stops.push(stop);
    return {
      ...bus,
      stop,
      state,
      post: (route: string, body: unknown) => postQaBusJson(bus.baseUrl, route, body),
      raw: (route: string, body: string) => postQaBusRawJson(bus.baseUrl, route, body),
      poll: (cursor = 0, completedEventCursors?: number[], adoptedEventCursors?: number[]) =>
        pollQaBus({
          baseUrl: bus.baseUrl,
          accountId: "acct-a",
          timeoutMs: 0,
          cursor,
          completedEventCursors,
          adoptedEventCursors,
        }),
      inbound: (text: string, id = "target") =>
        state.addInboundMessage({
          accountId: "acct-a",
          conversation: { id, kind: "direct" },
          senderId: "acct-a-user",
          text,
        }),
    };
  }

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });

  it("returns a 500 JSON response when request handling rejects", async () => {
    const state = createQaBusState();
    const requestError = new Error("snapshot unavailable");
    state.getSnapshot = () => {
      throw requestError;
    };
    const bus = await fixture(state);

    const response = await fetch(`${bus.baseUrl}/v1/state`, {
      signal: AbortSignal.timeout(1_000),
    });
    await expectJson(response, 500, { error: requestError.message });
  });

  it("normalizes direct-message aliases at HTTP ingress without accepting unknown kinds", async () => {
    const { state, post } = await fixture();

    for (const kind of ["direct", "dm"]) {
      const response = await post("/v1/inbound/message", {
        conversation: { id: "alice", kind },
        senderId: "alice",
        text: `hello from ${kind}`,
      });

      await expectSuccess(response, {
        message: { conversation: { id: "alice", kind: "direct" } },
      });
    }

    const rejected = await post("/v1/inbound/message", {
      conversation: { id: "alice", kind: "private" },
      senderId: "alice",
      text: "must not be accepted",
    });

    expect(rejected.status).toBe(400);
    expect(state.getSnapshot().messages).toHaveLength(2);
  });

  it("wakes matching polls and fences late polls and writes during shutdown", async () => {
    const bus = await fixture();
    const { state, inbound } = bus;

    const pending = pollQaBus({
      baseUrl: bus.baseUrl,
      accountId: "acct-a",
      cursor: 999,
      timeoutMs: 500,
    });

    inbound("fresh event");

    const result = await pending;
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      accountId: "acct-a",
      cursor: 1,
      kind: "inbound-message",
    });

    const waitForCursorAdvance = state.waitForCursorAdvance.bind(state);
    let pollWaitersStarted = 0;
    let pollWaitersSettled = 0;
    state.waitForCursorAdvance = async (...args) => {
      pollWaitersStarted += 1;
      try {
        return await waitForCursorAdvance(...args);
      } finally {
        pollWaitersSettled += 1;
      }
    };
    const activePoll = postQaBusJson(bus.baseUrl, "/v1/poll", {
      accountId: "active",
      cursor: 1,
      timeoutMs: 30_000,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(pollWaitersStarted).toBe(1));
    function pausedPost(route: string, input: unknown) {
      const body = JSON.stringify(input);
      const req = request({
        host: "127.0.0.1",
        port: bus.port,
        path: route,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      });
      req.on("response", (response) => response.resume());
      req.on("error", () => undefined);
      req.write(body.slice(0, 1));
      return () => {
        req.end(body.slice(1));
      };
    }
    const finishPoll = pausedPost("/v1/poll", {
      accountId: "late-body",
      cursor: 0,
      timeoutMs: 30_000,
    });
    const finishInbound = pausedPost("/v1/inbound/message", {
      conversation: { id: "late-room", kind: "direct" },
      senderId: "late-sender",
      text: "must not survive shutdown",
    });
    await sleep(10);

    const startedAt = Date.now();
    const stopping = bus.stop();
    setTimeout(() => {
      finishPoll();
      finishInbound();
    }, 50);
    await stopping;
    await activePoll;

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect([pollWaitersStarted, pollWaitersSettled]).toEqual([1, 1]);
    expect(state.getSnapshot()).toMatchObject({ events: [], messages: [] });
  });

  it.each([false, true])(
    "resumes adopted input without inferring completion (completed=%s)",
    async (completed) => {
      const { state, poll, inbound } = await fixture();
      const consumed = inbound("consumed before restart", "first");
      const firstPoll = await poll();
      expect(firstPoll.events.map((event) => event.cursor)).toEqual([1]);

      await poll(firstPoll.cursor);
      expect(state.hasCompletedInboundEvent("acct-a", firstPoll.cursor)).toBe(false);
      const unacknowledgedRestart = await poll();
      expect(messageIds(unacknowledgedRestart)).toEqual([consumed.id]);

      await poll(firstPoll.cursor, completed ? [firstPoll.cursor] : undefined, [firstPoll.cursor]);
      expect(state.hasCompletedInboundEvent("acct-a", firstPoll.cursor)).toBe(completed);
      const queuedDuringRestart = inbound("queued during restart", "second");
      await poll(firstPoll.cursor, [], []);
      const restartedPoll = await poll();
      expect(messageIds(restartedPoll)).toEqual([queuedDuringRestart.id]);

      state.reset();
      const queuedAfterReset = inbound("queued after bus reset", "third");
      const resetPoll = await poll();
      expect(messageIds(resetPoll)).toEqual([queuedAfterReset.id]);
    },
  );

  it("filters adopted holes before pagination without losing unfinished inputs", async () => {
    const { poll, inbound } = await fixture();

    for (let index = 1; index <= 205; index += 1) {
      inbound(`burst event ${index}`, "burst");
    }

    await poll(
      205,
      undefined,
      Array.from({ length: 102 }, (_, index) => 2 * (index + 1)),
    );
    const firstPage = await poll();
    expect(firstPage.events.map((event) => event.cursor)).toEqual(
      Array.from({ length: 100 }, (_, index) => 2 * index + 1),
    );
    expect(firstPage.cursor).toBe(199);

    const secondPage = await poll(firstPage.cursor);
    expect(secondPage.events.map((event) => event.cursor)).toEqual([201, 203, 205]);
    expect(secondPage.cursor).toBe(205);
  });

  it("accepts only retained account-owned inbound completion receipts", async () => {
    const { state, poll, inbound } = await fixture();
    inbound("unfinished");
    inbound("finished");
    state.addInboundMessage({
      accountId: "other",
      conversation: { id: "target", kind: "direct" },
      senderId: "other",
      text: "foreign",
    });
    state.addOutboundMessage({ accountId: "acct-a", to: "dm:target", text: "preview" });
    await poll(4, [2, 2, 3, 4]);
    expect([1, 2, 3, 4].map((cursor) => state.hasCompletedInboundEvent("acct-a", cursor))).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(state.hasCompletedInboundEvent("other", 3)).toBe(false);
    expect((await poll()).events.map((event) => event.cursor)).toEqual([1, 4]);
    state.reset();
    inbound("after reset");
    await poll(5, [2]);
    expect(state.hasCompletedInboundEvent("acct-a", 2)).toBe(false);
    expect(state.hasCompletedInboundEvent("acct-a", 5)).toBe(false);
  });

  it("keeps all-adopted long polls waiting for eligible account traffic", async () => {
    const { state, baseUrl, poll, inbound } = await fixture();
    inbound("already adopted");
    await poll(1, undefined, [1]);
    const waitForCursorAdvance = vi.spyOn(state, "waitForCursorAdvance");
    const pending = pollQaBus({ baseUrl, accountId: "acct-a", cursor: 0, timeoutMs: 500 });
    await vi.waitFor(() => expect(waitForCursorAdvance).toHaveBeenCalled());
    expect(waitForCursorAdvance.mock.calls[0]?.slice(0, 2)).toEqual([1, 500]);
    state.addInboundMessage({
      accountId: "other",
      conversation: { id: "target", kind: "direct" },
      senderId: "other",
      text: "unrelated",
    });
    expect(await Promise.race([pending.then(() => "resolved"), sleep(20, "waiting")])).toBe(
      "waiting",
    );
    const fresh = inbound("fresh input");
    expect(messageIds(await pending)).toEqual([fresh.id]);
    expect(state.getSnapshot().events).toHaveLength(3);
  });

  it("rejects adoption removed by reset before recording any completion", async () => {
    const { state, post, poll, inbound } = await fixture();
    inbound("adopted before reset");
    await poll(1, undefined, [1, 1]);
    state.reset();
    inbound("new input");
    await expectJson(
      await post("/v1/poll", {
        accountId: "acct-a",
        cursor: 2,
        adoptedEventCursors: [1],
        completedEventCursors: [2],
        timeoutMs: 0,
      }),
      400,
      { error: "adopted event must be a retained inbound input for the selected account" },
    );
    expect(state.hasCompletedInboundEvent("acct-a", 2)).toBe(false);
    expect((await poll()).events.map((event) => event.cursor)).toEqual([2]);
  });

  it.each([
    [
      "/v1/poll",
      { accountId: "acct-a", cursor: "999", timeoutMs: 500 },
      "poll cursor must be an integer at least 0.",
      300,
    ],
    [
      "/v1/poll",
      { accountId: "acct-a", cursor: 1, completedEventCursors: [2], timeoutMs: 0 },
      "completed event cursors must be positive integers within the requested poll cursor.",
      undefined,
    ],
    [
      "/v1/poll",
      { accountId: "acct-a", cursor: 1, adoptedEventCursors: [2], timeoutMs: 0 },
      "adopted event cursors must be positive integers within the requested poll cursor.",
      undefined,
    ],
    [
      "/v1/poll",
      { accountId: "acct-a", cursor: 1, adoptedEventCursors: [0.5], timeoutMs: 0 },
      "adopted event cursors must be positive integers within the requested poll cursor.",
      undefined,
    ],
    [
      "/v1/actions/search",
      { limit: "all", query: "anything" },
      "search limit must be an integer at least 1.",
      undefined,
    ],
  ] as const)("rejects %s input: %s", async (route, body, error, deadline) => {
    const { post } = await fixture();
    const startedAt = Date.now();
    const response = await post(route, body);
    if (deadline) {
      expect(Date.now() - startedAt).toBeLessThan(deadline);
    }
    await expectJson(response, 400, { error });
  });

  it.each([null, 1, "1", [0], [-1], [0.5], ["1"], [Number.MAX_SAFE_INTEGER + 1]])(
    "rejects malformed completion receipts: %j",
    async (completedEventCursors) => {
      const { post } = await fixture();
      await expectJson(
        await post("/v1/poll", { cursor: 1, completedEventCursors, timeoutMs: 0 }),
        400,
        {
          error:
            "completed event cursors must be positive integers within the requested poll cursor.",
        },
      );
    },
  );

  it.each(["inbound", "outbound"] as const)(
    "accepts a generated-media payload larger than 1 MiB on the %s message route",
    async (direction) => {
      const { state, post } = await fixture();

      const generatedImage = Buffer.alloc(1_600_000, 0x71);
      const attachment = {
        id: "qa-lighthouse-image",
        kind: "image",
        mimeType: "image/png",
        fileName: "qa-lighthouse.png",
        contentBase64: generatedImage.toString("base64"),
      };
      const response = await post(`/v1/${direction}/message`, {
        accountId: "acct-a",
        text: "QA lighthouse",
        attachments: [attachment],
        ...(direction === "inbound"
          ? {
              conversation: { id: "qa-operator", kind: "direct" },
              senderId: "qa-operator",
            }
          : { to: "dm:qa-operator" }),
      });

      await expectSuccess(response, {
        message: { direction, attachments: [attachment] },
      });

      const snapshot = state.getSnapshot();
      expect(snapshot.messages).toHaveLength(1);
      expect(snapshot.events).toHaveLength(1);
      const storedAttachment = snapshot.messages[0]?.attachments?.[0];
      expect(storedAttachment).toEqual(attachment);
    },
  );

  it("returns a controlled error when a v1 POST body contains malformed JSON", async () => {
    const { raw } = await fixture();
    const response = await raw("/v1/reset", "{");

    await expectJson(response, 400, { error: "Malformed JSON body" });
  });

  it("keeps oversized numeric poll and search fields bounded", async () => {
    const { state, post, raw, inbound } = await fixture();
    const messages = Array.from({ length: 501 }, (_, index) =>
      inbound(`bounded numeric fields ${index}`),
    );

    const pollResponse = await post("/v1/poll", {
      accountId: "acct-a",
      cursor: 0,
      limit: 10_000,
      timeoutMs: 60_000,
    });
    expect(pollResponse.status).toBe(200);
    const pollResult = (await pollResponse.json()) as QaBusPollResult;
    expect(messageIds(pollResult)).toEqual(messages.slice(0, 500).map((message) => message.id));
    expect(pollResult.cursor).toBe(500);

    const extremeSearchResponse = await raw(
      "/v1/actions/search",
      `{"accountId":"acct-a","limit":1e309,"query":"bounded"}`,
    );
    expect(extremeSearchResponse.status).toBe(200);
    const searchResult = (await extremeSearchResponse.json()) as {
      messages: Array<{ id: string }>;
    };
    expect(searchResult.messages.map((message) => message.id)).toEqual(
      messages.slice(-100).map((message) => message.id),
    );

    const cursor = state.getSnapshot().cursor;
    const wait = vi.spyOn(state, "waitForCursorAdvance").mockResolvedValue(undefined);
    try {
      await expectJson(
        await post("/v1/poll", { accountId: "acct-a", cursor, timeoutMs: 60_000 }),
        200,
        { cursor, events: [] },
      );
      expect(wait).toHaveBeenCalledExactlyOnceWith(cursor, 30_000, expect.any(Function));
    } finally {
      wait.mockRestore();
    }
  });
  it.each([
    { pathname: "/v1/inbound/message", limit: 16 * 1024 * 1024 },
    { pathname: "/v1/outbound/message", limit: 16 * 1024 * 1024 },
    { pathname: "/v1/reset", limit: 1024 * 1024 },
  ])(
    "delivers 413 over the wire and closes when the $pathname body exceeds its limit",
    async ({ pathname, limit }) => {
      const bus = await fixture();
      const result = await postRawWebhook({
        url: `${bus.baseUrl}${pathname}`,
        body: "{}",
        contentLength: limit + 1,
        headers: { "content-type": "application/json" },
      });

      expect(result.statusLine).toBe("HTTP/1.1 413 Payload Too Large");
      expect(JSON.parse(result.body)).toEqual({ error: "Payload too large" });
      expect(result.closedByServer).toBe(true);
    },
  );
});
