/** @vitest-environment node */
import { PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readInlineToolExpansion } from "../pages/chat/chat-activity-segments.ts";
import { getChatHistoryLoadState } from "../pages/chat/chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "../pages/chat/chat-history-subscription.ts";
import { makeChatHost } from "../pages/chat/chat-host.test-support.ts";
import {
  gatewayErrorFrame,
  gatewaySuccessFrame,
} from "../test-helpers/gateway-frames.test-support.ts";
import { EarlyGateway, takeEarlyGatewaySubscription } from "./gateway-boot.ts";
import { challengeConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { wsInstances } from "./gateway-socket.test-support.ts";
import type { GatewayHelloOk } from "./gateway.ts";

let nextRequestId = 0;
useHandshakeHarness({ randomUUID: () => `boot-request-${++nextRequestId}` });
const href = "http://127.0.0.1:18789/chat/main/test";
const key = "agent:main:test";
const options = { url: "ws://127.0.0.1:18789", token: "synthetic-token" };
const initialHistory = { limit: 80, knownState: {}, maxBytes: 262144, toolResultMaxChars: 2000 };
let boot: EarlyGateway;

beforeEach(() => {
  vi.stubGlobal("location", { href });
  boot = new EarlyGateway(options, key, initialHistory, href);
});
afterEach(() => boot.client.stop());

async function handshake() {
  const { ws: socket, connectFrame: connect } = await challengeConnect(boot.client, "test-nonce");
  expect(socket.sent.map((value) => JSON.parse(value).method)).toEqual(["connect"]);
  return { socket, connect };
}

async function acceptHello(
  { socket, connect }: Awaited<ReturnType<typeof handshake>>,
  auth?: GatewayHelloOk["auth"],
  features?: GatewayHelloOk["features"],
) {
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, {
      type: "hello-ok",
      protocol: PROTOCOL_VERSION,
      ...(auth ? { auth } : {}),
      ...(features ? { features } : {}),
    }),
  );
  await vi.dynamicImportSettled();
  await vi.waitFor(() => expect(socket.sent.join("\n")).toContain('"sessions.messages.subscribe"'));
  const subscription = socket.sent
    .map((value) => JSON.parse(value))
    .find((frame) => frame.method === "sessions.messages.subscribe");
  expect(subscription).toBeDefined();
  return subscription;
}

it("hands off one connection, initial history, and ordered events without loss or duplication", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const subscription = await acceptHello(connection);
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 1, seq: 1 });
  socket.emitMessage(
    gatewaySuccessFrame(subscription.id, {
      key,
      initialHistory: { ok: true, payload: { messages: ["snapshot"] } },
    }),
  );
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 2, seq: 2 });
  await vi.advanceTimersByTimeAsync(0);

  const delivery: unknown[] = [];
  const client = boot.adopt({
    ...options,
    onHello: () => delivery.push("hello"),
    onEvent: (event) => delivery.push(event.payload),
  });
  expect(client).toBe(boot.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(delivery).toEqual(["hello"]);
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 3, seq: 3 });
  const acquired = await takeEarlyGatewaySubscription(boot.client, key, { initialHistory });
  expect(acquired?.initialHistory).toEqual({ ok: true, payload: { messages: ["snapshot"] } });
  await vi.advanceTimersByTimeAsync(0);
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 4, seq: 4 });
  expect(delivery).toEqual(["hello", 1, 2, 3, 4]);
  expect(wsInstances).toHaveLength(1);
  expect(
    socket.sent
      .map((value) => JSON.parse(value).method)
      .filter((method) => method === "sessions.messages.subscribe"),
  ).toHaveLength(1);
  expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
});

it("releases the early buffer without restarting an adopted handshake", async () => {
  const { socket, connect } = await handshake();
  const onHello = vi.fn();
  expect(boot.adopt({ ...options, clientName: "openclaw-control-ui", onHello })).toBe(boot.client);
  await vi.advanceTimersByTimeAsync(32_000);
  expect(socket.lastClose).toBeNull();
  expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(onHello).toHaveBeenCalledOnce();
  expect(wsInstances).toHaveLength(1);
  expect(socket.sent).toHaveLength(1);
});

it("retires the early socket when the adopting client is not the Control UI", () => {
  expect(boot.adopt({ ...options, clientName: "openclaw-ios" })).toBeNull();
  expect(wsInstances[0]?.readyState).toBe(3);
});

it("delivers hello once when it arrives during adoption", async () => {
  const connection = await handshake();
  const onHello = vi.fn();
  expect(boot.adopt({ ...options, onHello })).toBe(boot.client);
  await acceptHello(connection);
  expect(onHello).toHaveBeenCalledTimes(1);
});

it("keeps live delivery when the pane needs a different initial history request", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const subscribe = await acceptHello(connection);
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 1, seq: 1 });
  const onEvent = vi.fn();
  expect(boot.adopt({ ...options, onEvent })).toBe(boot.client);
  const pending = takeEarlyGatewaySubscription(boot.client, key, {
    initialHistory: { ...initialHistory, inputRunIds: ["pending-input"] },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(onEvent.mock.calls.map(([event]) => event.payload)).toEqual([1]);
  socket.emitMessage(
    gatewaySuccessFrame(subscribe.id, {
      key,
      initialHistory: { ok: true, payload: { messages: ["old snapshot"] } },
    }),
  );
  const subscription = await pending;
  expect(subscription).not.toHaveProperty("initialHistory");
  await vi.advanceTimersByTimeAsync(0);
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 2, seq: 2 });
  expect(onEvent.mock.calls.map(([event]) => event.payload)).toEqual([1, 2]);
  expect(socket.readyState).toBe(1);
  expect(wsInstances).toHaveLength(1);
});

it.each([false, true])(
  "admits inline output and retires the early snapshot (approvals: %s)",
  async (approvals) => {
    const connection = await handshake();
    const { socket } = connection;
    const initial = await acceptHello(
      connection,
      approvals ? { role: "operator", scopes: ["operator.approvals"] } : undefined,
    );
    socket.emitMessage(
      gatewaySuccessFrame(initial.id, {
        key,
        initialHistory: { ok: true, payload: { messages: ["early snapshot"] } },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(boot.adopt(options)).toBe(boot.client);
    const pending = takeEarlyGatewaySubscription(boot.client, key, {
      initialHistory,
      includeLiveToolOutput: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    const upgrade = socket.sent
      .map((value) => JSON.parse(value))
      .filter((frame) => frame.method === "sessions.messages.subscribe")[1];
    expect(upgrade.params).toEqual({
      key,
      subscriptionId: initial.params.subscriptionId,
      includeLiveToolOutput: true,
      ...(approvals ? { includeApprovals: true } : {}),
    });
    socket.emitMessage(
      gatewaySuccessFrame(upgrade.id, {
        key,
        ...(approvals ? { approvalReplay: { exec: ["current-approval"] } } : {}),
      }),
    );
    const subscription = await pending;
    expect(subscription?.includeLiveToolOutput).toBe(true);
    if (approvals) {
      expect(subscription?.includeApprovals).toBe(true);
      expect(subscription?.approvalReplay).toEqual({ exec: ["current-approval"] });
    }
    expect(subscription).not.toHaveProperty("initialHistory");
    expect(wsInstances).toHaveLength(1);
  },
);

const emptyHistory = { ok: true, payload: { messages: [] } };
const replyWithEmptyHistory = (socket: (typeof wsInstances)[number], id: string) =>
  socket.emitMessage(gatewaySuccessFrame(id, { key, initialHistory: emptyHistory }));

function expectLastRequest(
  socket: (typeof wsInstances)[number],
  method: string,
  subscriptionId: string,
) {
  const frame = JSON.parse(socket.sent.at(-1)!);
  expect(frame).toMatchObject({ method, params: { subscriptionId } });
  return frame;
}

async function beginDelayedOpening(inline: boolean, approvals = false, dispose = false) {
  const connection = await handshake();
  const { socket: ws } = connection;
  const start = Date.now();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() - start);
  const send = ws.send.bind(ws);
  let sentAt = 0;
  vi.spyOn(ws, "send").mockImplementationOnce((frame) => {
    sentAt = Date.now();
    send(frame);
  });
  const first = await acceptHello(
    connection,
    approvals ? { role: "operator", scopes: ["operator.approvals"] } : undefined,
  );
  const advanceTo = (ms: number) => vi.advanceTimersByTimeAsync(sentAt + ms - Date.now());
  const events: string[] = [];
  ws.emitMessage({ type: "event", event: "first" });
  expect(boot.adopt({ ...options, onEvent: (frame) => events.push(frame.event) })).toBe(
    boot.client,
  );
  await advanceTo(5_000);
  const state = makeChatHost({
    client: boot.client,
    sessionKey: key,
    chatMessage: "draft",
    settings: { chatInlineCommands: inline },
  });
  state.inlineCommandPresentation = { readInlineToolExpansion };
  const request = vi.spyOn(boot.client, "request");
  const pending = dispose
    ? state.sessions.subscribeMessages(key, { initialHistory }).catch((error: unknown) => error)
    : syncSelectedSessionMessageSubscription(state, { initialHistory: true });
  if (dispose) {
    state.sessions.dispose();
  }
  for (const ms of [15_000, 30_000, 43_000]) {
    await advanceTo(ms);
    ws.emitMessage({ type: "event", event: "tick" });
  }
  if (inline) {
    await advanceTo(44_000);
    replyWithEmptyHistory(ws, first.id);
    await vi.advanceTimersByTimeAsync(0);
    const upgrade = JSON.parse(ws.sent[2]!);
    expect(upgrade.params).toMatchObject({
      subscriptionId: first.params.subscriptionId,
      includeLiveToolOutput: true,
    });
  }
  return { ws, first, events, advanceTo, pending, request, state };
}

it.each(["late reply", "no reply", "held release"])(
  "includes the observer release wait in the opening deadline: %s",
  async (scenario) => {
    const { ws, advanceTo, pending, request, state } = await beginDelayedOpening(true);
    const last = () => JSON.parse(ws.sent.at(-1)!);
    ws.emitMessage(
      gatewayErrorFrame(last().id, { code: "UNAVAILABLE", message: "busy", retryable: true }),
    );
    await advanceTo(44_501);
    const release = last();
    expect(release.method).toBe("sessions.messages.unsubscribe");
    await advanceTo(48_000);
    ws.emitMessage({ type: "event", event: "tick" });
    if (scenario !== "held release") {
      await advanceTo(52_000);
      ws.emitMessage(gatewaySuccessFrame(release.id, {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(last().params.initialHistory).toBeDefined();
      expect.soft(request.mock.lastCall?.[2]?.timeoutMs).toBe(8_000);
    }
    await advanceTo(56_000);
    ws.emitMessage({ type: "event", event: "tick" });
    if (scenario === "late reply") {
      await advanceTo(59_100);
      replyWithEmptyHistory(ws, last().id);
      await expect(pending).resolves.toBe(true);
      return expect(ws.lastClose).toBeNull();
    }
    await advanceTo(59_999);
    expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
    await advanceTo(60_000);
    expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
    await expect(pending).resolves.toBe(false);
    if (scenario === "held release") {
      await advanceTo(61_000);
      ws.emitMessage(gatewaySuccessFrame(release.id, {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(ws.sent.slice(4).map((frame) => JSON.parse(frame).method)).toEqual([]);
      expect(last().id).toBe(release.id);
    }
    expect(ws.lastClose).toBeNull();
  },
);

it.each([
  "inline",
  "inline with approvals",
  "retry succeeds",
  "cleanup lost",
  "disposed cleanup",
  "both replies lost",
  "inline-only",
])(
  "keeps the original history deadline when the pane attaches five seconds later: %s",
  async (scenario) => {
    const inlineOnly = scenario === "inline-only";
    const inline = scenario.startsWith("inline") && !inlineOnly;
    const succeeds = scenario === "retry succeeds" || scenario === "cleanup lost" || inlineOnly;
    let inlineResult: Promise<unknown> | undefined;
    const inlineSettled = vi.fn((result: unknown) => result);
    const { ws, first, events, advanceTo, pending, request, state } = await beginDelayedOpening(
      inline,
      scenario === "inline with approvals",
      scenario === "disposed cleanup",
    );
    let activeId = first.params.subscriptionId;
    if (!inline) {
      await advanceTo(45_000);
      const cleanup = expectLastRequest(
        ws,
        "sessions.messages.unsubscribe",
        first.params.subscriptionId,
      );
      if (scenario === "disposed cleanup") {
        expect(await pending).toMatchObject({ code: "CLIENT_TIMEOUT" });
        ws.emitMessage(
          gatewayErrorFrame(cleanup.id, { code: "UNAVAILABLE", message: "busy", retryable: true }),
        );
        await vi.advanceTimersByTimeAsync(0);
        const retry = expectLastRequest(ws, cleanup.method, first.params.subscriptionId);
        expect(retry.id).not.toBe(cleanup.id);
        expect(retry.params).toEqual(cleanup.params);
        ws.emitMessage(gatewaySuccessFrame(retry.id, {}));
        return;
      }
      if (scenario !== "cleanup lost") {
        ws.emitMessage(gatewaySuccessFrame(cleanup.id, {}));
      }
      await advanceTo(45_501);
      const retry = JSON.parse(ws.sent.at(-1)!);
      expect(retry.method).toBe("sessions.messages.subscribe");
      expect(retry.params.initialHistory).toBeDefined();
      expect(retry.id).not.toBe(first.id);
      activeId = retry.params.subscriptionId;
      expect.soft(request.mock.lastCall?.[2]?.timeoutMs).toBe(14_500);
      if (succeeds) {
        replyWithEmptyHistory(ws, retry.id);
        await expect(pending).resolves.toBe(true);
        if (inlineOnly) {
          inlineResult = state.sessions
            .subscribeMessages(
              key,
              { includeLiveToolOutput: true },
              { deadline: performance.now() + 14_499 },
            )
            .catch((error: unknown) => error)
            .then(inlineSettled);
          await vi.advanceTimersByTimeAsync(0);
          expect(request.mock.lastCall?.[2]).toMatchObject({ timeoutMs: 14_499, background: true });
        }
      }
    }
    ws.emitMessage({ type: "event", event: "second" });
    expect(events).toEqual(["first", "tick", "tick", "tick", "second"]);
    await advanceTo(59_999);
    expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
    expect(inlineSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toBeNull();
    if (inlineOnly) {
      expect(await inlineResult).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
      const restore = expectLastRequest(ws, "sessions.messages.subscribe", activeId);
      expect(restore.params.includeLiveToolOutput).toBeUndefined();
      expect(request.mock.lastCall?.[2]).toMatchObject({ background: true });
      ws.emitMessage(gatewaySuccessFrame(restore.id, { key }));
    }
    if (!succeeds) {
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
      await expect(pending).resolves.toBe(false);
      const release = expectLastRequest(ws, "sessions.messages.unsubscribe", activeId);
      ws.emitMessage(
        inline
          ? gatewayErrorFrame(release.id, { code: "UNAVAILABLE", message: "busy", retryable: true })
          : gatewaySuccessFrame(release.id, {}),
      );
    }
    for (const ms of [61_000, 76_000, 91_000, 107_000]) {
      await advanceTo(ms);
      ws.emitMessage({ type: "event", event: "tick" });
    }
    expect(
      ws.sent
        .map((data) => JSON.parse(data))
        .filter((frame) => frame.method === "sessions.messages.subscribe"),
    ).toHaveLength(inlineOnly ? 4 : 2);
    expect(wsInstances).toHaveLength(1);
    if (inline) {
      const reopened = state.sessions.subscribeMessages(key, {
        includeLiveToolOutput: true,
        includeApprovals: scenario === "inline with approvals",
      });
      await vi.advanceTimersByTimeAsync(0);
      const next = expectLastRequest(ws, "sessions.messages.subscribe", activeId);
      ws.emitMessage(gatewaySuccessFrame(next.id, { key }));
      const leave = state.sessions.unsubscribeMessages(await reopened);
      await vi.advanceTimersByTimeAsync(0);
      const last = expectLastRequest(ws, "sessions.messages.unsubscribe", activeId);
      ws.emitMessage(gatewaySuccessFrame(last.id, {}));
      await leave;
    }
    expect(state.chatMessage).toBe("draft");
    expect(ws.lastClose).toBeNull();
  },
);

it("prepares authorized approval replay on the same observer before the pane attaches", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const request = (method: string) =>
    socket.sent.map((value) => JSON.parse(value)).filter((frame) => frame.method === method);
  const initial = await acceptHello(connection, {
    role: "operator",
    scopes: ["operator.approvals"],
  });
  expect(initial.params.includeApprovals).toBe(true);
  socket.emitMessage(
    gatewaySuccessFrame(initial.id, {
      key,
      initialHistory: { ok: true, payload: { messages: ["snapshot"] } },
      approvalReplay: { exec: ["pending-approval"] },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(boot.adopt(options)).toBe(boot.client);
  const result = await takeEarlyGatewaySubscription(boot.client, key, {
    initialHistory,
    includeApprovals: true,
  });
  expect(result).toMatchObject({
    initialHistory: { ok: true, payload: { messages: ["snapshot"] } },
    includeApprovals: true,
    approvalReplay: { exec: ["pending-approval"] },
  });
  expect(request("sessions.messages.subscribe")).toHaveLength(1);
  expect(request("sessions.messages.unsubscribe")).toHaveLength(0);
});

it("leaves the foreground handoff available to unrelated narration consumers", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const initial = await acceptHello(connection);
  expect(boot.adopt(options)).toBe(boot.client);
  expect(
    await takeEarlyGatewaySubscription(boot.client, "agent:main:other", { mode: "narration" }),
  ).toBeNull();
  expect(await takeEarlyGatewaySubscription(boot.client, key, { mode: "narration" })).toBeNull();
  socket.emitMessage(
    gatewaySuccessFrame(initial.id, {
      key,
      initialHistory: { ok: true, payload: { messages: ["snapshot"] } },
    }),
  );
  const result = await takeEarlyGatewaySubscription(boot.client, key, { initialHistory });
  expect(result?.initialHistory).toEqual({ ok: true, payload: { messages: ["snapshot"] } });
  expect(wsInstances).toHaveLength(1);
});

it("counts approval replay against the retained byte bound", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const request = () =>
    socket.sent
      .map((value) => JSON.parse(value))
      .findLast((frame) => frame.method === "sessions.messages.subscribe");
  await acceptHello(connection, {
    role: "operator",
    scopes: ["operator.approvals"],
  });
  socket.emitMessage(
    gatewaySuccessFrame(request().id, {
      key,
      initialHistory: { ok: true, payload: { messages: [] } },
      approvalReplay: { oversized: "x".repeat(1024 * 1024) },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(boot.adopt(options)).toBeNull();
  expect(socket.readyState).toBe(3);
});

it.each(["late", "lost", "overflow", "closed", "closed after drain"])(
  "hands an in-flight history request to its owner without losing buffered events: %s",
  async (outcome) => {
    const connection = await handshake();
    const { socket } = connection;
    const send = socket.send.bind(socket);
    let sentAt = 0;
    vi.spyOn(socket, "send").mockImplementationOnce((frame) => {
      sentAt = Date.now();
      send(frame);
    });
    const request = await acceptHello(connection);
    const events: unknown[] = [];
    const emit = (seq: number) =>
      socket.emitMessage({ type: "event", event: "boot-proof", payload: seq, seq });
    emit(1);
    expect(boot.adopt({ ...options, onEvent: (event) => events.push(event.payload) })).toBe(
      boot.client,
    );
    const pending = takeEarlyGatewaySubscription(boot.client, key, { initialHistory });
    expect(pending).toBeDefined();
    void pending?.catch(() => undefined);
    emit(2);
    expect(events).toEqual([]);
    if (outcome === "overflow" || outcome === "closed") {
      if (outcome === "overflow") {
        for (let seq = 3; seq <= 257; seq++) {
          emit(seq);
        }
        expect(socket.lastClose).not.toBeNull();
      }
      socket.emitClose(1006, "retired");
      await expect(pending).rejects.toBeDefined();
      expect(events).toEqual([]);
    } else {
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual([1, 2]);
      for (let seq = 3; seq <= 6; seq++) {
        await vi.advanceTimersByTimeAsync(8_000);
        emit(seq);
      }
      socket.emitMessage({ type: "event", event: "exec.approval.requested", payload: 7, seq: 7 });
      expect(events).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(socket.lastClose).toBeNull();
      expect(socket.sent.map((frame) => JSON.parse(frame).method)).toEqual([
        "connect",
        "sessions.messages.subscribe",
      ]);
      if (outcome === "closed after drain") {
        socket.emitClose(1006, "retired");
        await expect(pending).rejects.toBeDefined();
        expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
        return;
      }
      const history = { ok: true, payload: { messages: ["late snapshot"] } };
      await vi.advanceTimersByTimeAsync(sentAt + 44_999 - Date.now());
      expect(events).toEqual([1, 2, 3, 4, 5, 6, 7]);
      if (outcome === "lost") {
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).rejects.toMatchObject({ code: "CLIENT_TIMEOUT", timeoutMs: 45_000 });
      }
      socket.emitMessage(gatewaySuccessFrame(request.id, { key, initialHistory: history }));
      if (outcome === "late") {
        expect((await pending)?.initialHistory).toEqual(history);
      }
      await vi.advanceTimersByTimeAsync(0);
      emit(8);
      expect(events).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(socket.lastClose).toBeNull();
      expect(wsInstances).toHaveLength(1);
    }
    expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
  },
);

it.each(["route", "timeout", "unclaimed history", "overflow"])(
  "retires the early socket on %s before normal startup adopts it",
  async (reason) => {
    const { socket, connect } = await handshake();
    if (reason === "route") {
      vi.stubGlobal("location", { href: `${href}-other` });
    } else if (reason === "timeout" || reason === "unclaimed history") {
      if (reason === "unclaimed history") {
        await acceptHello({ socket, connect });
      }
      await vi.advanceTimersByTimeAsync(10_000);
    } else {
      socket.emitMessage(
        gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
      );
      for (let index = 1; index <= 257; index++) {
        socket.emitMessage({ type: "event", event: "boot-proof", payload: index, seq: index });
      }
    }
    expect(boot.adopt(options)).toBeNull();
    expect(socket.readyState).toBe(3);
  },
);

it("hands rejected authentication to the login owner without repeating connect", async () => {
  const { socket, connect } = await handshake();
  socket.emitMessage(
    gatewayErrorFrame(connect.id, {
      code: "UNAUTHORIZED",
      message: "rejected",
      details: { code: "AUTH_TOKEN_MISMATCH" },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const onHello = vi.fn();
  const onClose = vi.fn();
  expect(boot.adopt({ ...options, onHello, onClose })).toBe(boot.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(onHello).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.objectContaining({ code: "UNAUTHORIZED" }) }),
  );
  expect(wsInstances).toHaveLength(1);
  expect(socket.readyState).toBe(3);
});

it.each([false, true])(
  "preserves retryable admission before attachment (retry first: %s)",
  async (retryFirst) => {
    const { socket, connect } = await handshake();
    socket.emitMessage(
      gatewayErrorFrame(connect.id, {
        code: "UNAVAILABLE",
        message: "temporarily unavailable",
        retryable: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const onHello = vi.fn();
    const onClose = vi.fn();
    const onEvent = vi.fn();
    const attach = async () => {
      expect(boot.adopt({ ...options, onHello, onClose, onEvent })).toBe(boot.client);
      await vi.advanceTimersByTimeAsync(0);
    };
    if (!retryFirst) {
      await attach();
      expect(onClose).toHaveBeenCalledWith(
        expect.objectContaining({
          willRetry: true,
          error: expect.objectContaining({ code: "UNAVAILABLE" }),
        }),
      );
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wsInstances).toHaveLength(2);
    const retry = await handshake();
    retry.socket.emitMessage(
      gatewaySuccessFrame(retry.connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
    );
    retry.socket.emitMessage({ type: "event", event: "boot-proof", payload: "retry", seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    if (retryFirst) {
      await attach();
      expect(onClose).not.toHaveBeenCalled();
    }
    expect(onHello).toHaveBeenCalledOnce();
    expect(await takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ payload: "retry" }));
  },
);

it("drops buffered events on reconnect and leaves recovery with the protocol owner", async () => {
  const { socket, connect } = await handshake();
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
  );
  socket.emitMessage({ type: "event", event: "boot-proof", payload: "retired", seq: 1 });
  const onEvent = vi.fn();
  const onClose = vi.fn();
  expect(boot.adopt({ ...options, onEvent, onClose })).toBe(boot.client);
  socket.emitClose(1006, "restart");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onEvent).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
  expect(wsInstances).toHaveLength(2);
  expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
});

it("abandons a transient pre-attach disconnect for normal startup", async () => {
  const { socket } = await handshake();
  socket.emitClose(1006, "restart");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(boot.adopt(options)).toBeNull();
  expect(wsInstances).toHaveLength(1);
});

it("delivers a rejected early subscription to the existing read-retry owner", async () => {
  const connection = await handshake();
  const { socket } = connection;
  const subscribe = await acceptHello(connection);
  const error = {
    code: "INVALID_REQUEST",
    message: "session changed",
    details: { code: "SESSION_MUTATION_AUTHORIZATION_CHANGED" },
  };
  socket.emitMessage({ type: "res", id: subscribe.id, ok: false, error });
  socket.emitMessage({ type: "event", event: "boot-proof", payload: 1, seq: 1 });
  await vi.advanceTimersByTimeAsync(0);
  const onEvent = vi.fn();
  expect(boot.adopt({ ...options, onEvent })).toBe(boot.client);
  await expect(
    takeEarlyGatewaySubscription(boot.client, key, { initialHistory }),
  ).rejects.toMatchObject({ gatewayCode: error.code, details: error.details });
  await vi.advanceTimersByTimeAsync(0);
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ payload: 1 }));
  expect(wsInstances).toHaveLength(1);
  expect(takeEarlyGatewaySubscription(boot.client, key, { initialHistory })).toBeUndefined();
});

it("does not admit history after retirement while its runtime is loading", async () => {
  const loading = Promise.withResolvers<void>();
  vi.resetModules();
  vi.doMock("../lib/sessions/session-message-subscriptions.runtime.ts", async (importOriginal) => {
    await loading.promise;
    return importOriginal();
  });
  try {
    window.dispatchEvent = () => true;
    const deferred = await import("./gateway-boot.ts");
    boot.client.stop();
    boot = new deferred.EarlyGateway(options, key, initialHistory, href);
    const { socket, connect } = await handshake();
    socket.emitMessage(
      gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
    );
    await vi.advanceTimersByTimeAsync(0);
    vi.stubGlobal("location", { href: `${href}-other` });
    expect(boot.adopt(options)).toBeNull();
    loading.resolve();
    await vi.dynamicImportSettled();
    expect(socket.sent.map((value) => JSON.parse(value).method)).toEqual(["connect"]);
    expect(socket.readyState).toBe(3);
  } finally {
    loading.resolve();
    vi.doUnmock("../lib/sessions/session-message-subscriptions.runtime.ts");
  }
});

it.each([false, true])(
  "gates identity-only early approval replay on the advertised recipient capability: %s",
  async (advertised) => {
    const connection = await handshake();
    const subscription = await acceptHello(
      connection,
      {
        role: "operator",
        scopes: ["operator.sessions.read"],
        profileActivityViewerId: "creator",
      },
      { capabilities: advertised ? ["session-approval-recipients-v1"] : [] },
    );
    expect(subscription.params.includeApprovals === true).toBe(advertised);
  },
);

it("requests approval replay only for an authenticated profile, not a bare principal", async () => {
  const { canSubscribeSessionApprovals } = await import("../app/session-approval-access.ts");
  const hello: GatewayHelloOk = {
    type: "hello-ok",
    protocol: PROTOCOL_VERSION,
    auth: { role: "operator", scopes: ["operator.sessions.read"] },
    features: { capabilities: ["session-approval-recipients-v1"] },
  };
  expect(canSubscribeSessionApprovals(hello, undefined, { id: "principal" })).toBe(false);
  const profile = { id: "creator", identity: { type: "profile" as const, id: "creator" } };
  expect(canSubscribeSessionApprovals(hello, undefined, profile)).toBe(true);
});

it("keeps the offered catalog receipt through the adopted transport's reconnect hello", async () => {
  const { socket, connect } = await handshake();
  const hello = { type: "hello-ok", protocol: PROTOCOL_VERSION };
  socket.emitMessage({ type: "res", id: connect.id, ok: true, payload: hello });
  await vi.dynamicImportSettled();
  const revision = "a".repeat(43);
  const target = { sessionKey: key };
  let offered: string | undefined;
  const receive = vi.fn();
  boot.adopt({
    ...options,
    get modelCatalog() {
      offered = undefined;
      return target;
    },
    get knownModelCatalogRevision() {
      return (offered = revision);
    },
    onEvent(event) {
      if (offered === (event.payload as { revision?: string }).revision) {
        receive(event);
      }
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  socket.emitClose(1006, "reconnect");
  await vi.advanceTimersByTimeAsync(1_000);
  const next = wsInstances.at(-1)!;
  next.emitOpen();
  next.emitConnectChallenge({
    nonce: "reconnect-nonce",
    ts: 1_800_000_000_000,
    capabilities: ["model-catalog-snapshot", "model-catalog-revision"],
  });
  await boot.client.connectSent;
  const request = JSON.parse(next.sent.at(-1)!);
  expect(request.params.knownModelCatalogRevision).toBe(revision);
  next.emitMessage({ type: "res", id: request.id, ok: true, payload: hello });
  await vi.dynamicImportSettled();
  const payload = { target, scope: target, revision, unchanged: true };
  next.emitMessage({ type: "event", event: "models.snapshot", payload });
  expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payload }));
});

it.each([false, true])(
  "adopts only the catalog target actually negotiated before hello: %s",
  async (supported) => {
    boot.client.stop();
    const target = { sessionKey: key };
    boot = new EarlyGateway({ ...options, modelCatalog: target }, key, undefined, href);
    const socket = wsInstances.at(-1)!;
    socket.emitOpen();
    socket.emitConnectChallenge({
      nonce: "early-catalog",
      ts: 1_800_000_000_000,
      capabilities: supported ? ["model-catalog-snapshot"] : [],
    });
    await boot.client.connectSent;
    const frame = JSON.parse(socket.sent.at(-1)!);
    expect(frame.params.modelCatalog).toEqual(supported ? target : undefined);
    const hello = { type: "hello-ok", protocol: PROTOCOL_VERSION };
    socket.emitMessage({ type: "res", id: frame.id, ok: true, payload: hello });
    await vi.dynamicImportSettled();
    const select = vi.fn(() => ({ sessionKey: "agent:main:different" }));
    const onHello = vi.fn();
    expect(
      boot.adopt({
        ...options,
        get modelCatalog() {
          return select();
        },
        onHello,
      }),
    ).toBe(boot.client);
    await vi.advanceTimersByTimeAsync(0);
    expect(select).not.toHaveBeenCalled();
    expect(onHello).toHaveBeenCalledExactlyOnceWith(hello, frame.params.modelCatalog);
  },
);

it("drops the provisional early catalog when a socket closes before hello", async () => {
  boot.client.stop();
  const target = { sessionKey: key };
  boot = new EarlyGateway({ ...options, modelCatalog: target }, key, undefined, href);
  const first = wsInstances.at(-1)!;
  first.emitOpen();
  first.emitConnectChallenge({
    nonce: "before-close",
    ts: 1_800_000_000_000,
    capabilities: ["model-catalog-snapshot"],
  });
  await boot.client.connectSent;
  expect(JSON.parse(first.sent.at(-1)!).params.modelCatalog).toEqual(target);
  const onHello = vi.fn();
  const replacement = { sessionKey: "agent:main:replacement" };
  expect(boot.adopt({ ...options, modelCatalog: replacement, onHello })).toBe(boot.client);
  first.emitClose(1006, "connection lost before hello");
  await vi.advanceTimersByTimeAsync(2_000);
  const ws = wsInstances.at(-1)!;
  expect(ws).not.toBe(first);
  ws.emitOpen();
  ws.emitConnectChallenge({
    nonce: "replacement",
    ts: 1_800_000_000_000,
    capabilities: ["model-catalog-snapshot"],
  });
  await boot.client.connectSent;
  const connectFrame = JSON.parse(ws.sent.at(-1)!);
  expect(connectFrame.params.modelCatalog).toEqual(replacement);
  const hello = { type: "hello-ok", protocol: PROTOCOL_VERSION };
  ws.emitMessage({ type: "res", id: connectFrame.id, ok: true, payload: hello });
  await vi.advanceTimersByTimeAsync(0);
  expect(onHello).toHaveBeenCalledExactlyOnceWith(hello, undefined);
});
