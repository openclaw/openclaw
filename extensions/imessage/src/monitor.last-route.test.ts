import path from "node:path";
import { setImmediate } from "node:timers/promises";
import * as channelInbound from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import {
  recordInboundSession,
  type ensureConfiguredBindingRouteReady,
} from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { dispatchReplyWithBufferedBlockDispatcher } from "openclaw/plugin-sdk/reply-runtime";
import * as sessionStore from "openclaw/plugin-sdk/session-store-runtime";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import type { waitForTransportReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createIMessageRpcClient } from "./client.js";
import {
  createAnchorlessDirectPair,
  createChatDb,
  createChatDbMessage,
  createInboundMessage,
  DEFAULT_SENDER,
  EMPTY_DISPATCH_RESULT,
  insertChatDbMessage,
  readChatDbMessagesAfter,
  setAvailablePrivateApiMethods,
  withChatDb,
  createIMessageTestRequest,
  type MonitorRunParams,
  type WatchClientParams,
} from "./monitor.last-route.test-support.js";
import { createIMessageDurableIngress } from "./monitor/ingress.js";
import * as iMessageMediaStaging from "./monitor/media-staging.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import {
  advanceIMessageRecoveryCursor,
  loadIMessageRecoveryCursor,
  resolveIMessageRecoveryCursorDbIdentity,
} from "./monitor/recovery-cursor.js";
import type { IMessagePayload } from "./monitor/types.js";
import {
  getCachedIMessagePrivateApiStatus,
  setCachedIMessagePrivateApiStatus,
} from "./private-api-status.js";
import type { probeIMessagePrivateApi } from "./probe.js";
import { getIMessageRuntime } from "./runtime.js";
import { installIMessageConfiguredBindingRegistryForTest } from "./test-support/configured-binding.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

const WATCH_SUBSCRIBE_PARAMS = { attachments: false, include_reactions: true } as const;
const WATCH_SUBSCRIBE_OPTIONS = { timeoutMs: 10_000 } as const;
type ReplyDispatchParams = Parameters<typeof dispatchReplyWithBufferedBlockDispatcher>[0];

function expireCachedPrivateApiStatus(): void {
  setCachedIMessagePrivateApiStatus(
    "imsg",
    { available: false, v2Ready: false, selectors: {}, rpcMethods: [] },
    1,
  );
  getCachedIMessagePrivateApiStatus("imsg");
}

const waitForTransportReadyMock = vi.hoisted(() =>
  vi.fn<typeof waitForTransportReady>(async () => {}),
);
const createIMessageRpcClientMock = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const probeIMessagePrivateApiMock = vi.hoisted(() => vi.fn<typeof probeIMessagePrivateApi>());
const readChannelAllowFromStoreMock = vi.hoisted(() => vi.fn(async () => [] as string[]));
const ensureConfiguredBindingRouteReadyMock = vi.hoisted(() =>
  vi.fn<typeof ensureConfiguredBindingRouteReady>(async () => ({ ok: true })),
);
const dispatchReplyWithBufferedBlockDispatcherMock = vi.hoisted(() =>
  vi.fn<typeof dispatchReplyWithBufferedBlockDispatcher>(async () => ({
    queuedFinal: false,
    counts: { tool: 0, block: 0, final: 0 },
  })),
);

vi.mock("openclaw/plugin-sdk/transport-ready-runtime", () => ({
  waitForTransportReady: waitForTransportReadyMock,
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>();
  return {
    ...actual,
    ensureConfiguredBindingRouteReady: ensureConfiguredBindingRouteReadyMock,
    readChannelAllowFromStore: readChannelAllowFromStoreMock,
    upsertChannelPairingRequest: vi.fn(),
  };
});

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
}));

vi.mock("./client.js", () => ({
  createIMessageRpcClient: createIMessageRpcClientMock,
}));

vi.mock("./probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./probe.js")>();
  return {
    ...actual,
    probeIMessagePrivateApi: probeIMessagePrivateApiMock,
  };
});

vi.mock("./monitor/ingress.js", { spy: true });

vi.mock("./monitor/abort-handler.js", () => ({
  attachIMessageMonitorAbortHandler: vi.fn(() => () => {}),
}));

type RunChannelInboundEventParams = Parameters<typeof channelInbound.runChannelInboundEvent>[0];
const runChannelInboundEventActual = channelInbound.runChannelInboundEvent;

async function runChannelInboundEventForLastRouteTest(params: RunChannelInboundEventParams) {
  return await runChannelInboundEventActual({
    ...params,
    adapter: {
      ...params.adapter,
      resolveTurn: async (input, eventClass, preflight) => {
        const turn = await params.adapter.resolveTurn(input, eventClass, preflight);
        if (!("route" in turn) || !("delivery" in turn)) {
          throw new Error("expected assembled iMessage channel turn plan");
        }
        const { route, ...resolvedTurn } = turn;
        return {
          ...resolvedTurn,
          agentId: route.agentId,
          routeSessionKey: route.sessionKey,
          storePath: sessionStore.resolveStorePath(turn.cfg.session?.store, {
            agentId: route.agentId,
          }),
          recordInboundSession,
          dispatchReplyWithBufferedBlockDispatcher: dispatchReplyWithBufferedBlockDispatcherMock,
        };
      },
    },
  });
}

describe("iMessage monitor last-route updates", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterAll(async () => {
      await closeOpenClawAgentDatabasesAsync(sessionRoot);
      cleanup();
    });
  });
  const sessionRoot = tempDirs.make("openclaw-imessage-last-route-");
  const openClawStates: OpenClawTestState[] = [];

  beforeEach(() => {
    vi.spyOn(channelInbound, "runChannelInboundEvent").mockImplementation(
      runChannelInboundEventForLastRouteTest as typeof channelInbound.runChannelInboundEvent,
    );
    installIMessageStateRuntimeForTest();
    waitForTransportReadyMock.mockReset().mockResolvedValue(undefined);
    createIMessageRpcClientMock.mockReset();
    vi.mocked(createIMessageDurableIngress).mockClear();
    probeIMessagePrivateApiMock.mockReset().mockImplementation(
      async (cliPath) =>
        getCachedIMessagePrivateApiStatus(cliPath) ?? {
          available: false,
          v2Ready: false,
          selectors: {},
          rpcMethods: [],
        },
    );
    readChannelAllowFromStoreMock.mockReset().mockResolvedValue([]);
    ensureConfiguredBindingRouteReadyMock.mockReset().mockResolvedValue({ ok: true });
    dispatchReplyWithBufferedBlockDispatcherMock.mockClear();
    expireCachedPrivateApiStatus();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPluginRuntimeStateForTest();
    vi.useRealTimers();
    await Promise.all(openClawStates.splice(0).map((state) => state.cleanup()));
    vi.unstubAllEnvs();
  });

  it("preserves an inbound SMS route through early typing, exact-chat delivery, and last-route", async () => {
    const { label, configuredService, chatGuid, expectedService } = {
      label: "SMS chat with service unset",
      configuredService: undefined,
      chatGuid: "SMS;-;+15550001111",
      expectedService: "sms",
    } as const;
    setAvailablePrivateApiMethods(["watch.subscribe", "send", "typing", "read"]);
    const stateDir = createTestStateDir(
      `openclaw-imsg-direct-route-${label.replaceAll(" ", "-")}-`,
    );
    const configuredStore = path.join(stateDir, "sessions.json");
    const storePath = sessionStore.resolveStorePath(configuredStore, { agentId: "main" });
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
      await params.dispatcherOptions.deliver(
        { text: "reply over the originating service" },
        {
          kind: "final",
        },
      );
      return EMPTY_DISPATCH_RESULT;
    });
    const client = await runMessageCase({
      auxiliaryRequests: {
        read: { ok: true },
        send: { guid: "sms-reply-guid" },
        typing: { ok: true },
      },
      message: createInboundMessage({
        id: 101,
        guid: `direct-route-${expectedService}-${label}`,
        chat_guid: chatGuid,
        chat_identifier: "+15550001111",
        text: "reply to this direct chat",
      }),
      monitor: {
        imessage: configuredService ? { service: configuredService } : {},
        session: { dmScope: "per-channel-peer", store: configuredStore },
      },
    });
    const auxiliaryClient = client.auxiliaryClient!;

    await vi.waitFor(() => {
      expect(auxiliaryClient.request).toHaveBeenCalledWith(
        "typing",
        expect.objectContaining({ service: expectedService, to: DEFAULT_SENDER, typing: true }),
      );
    });
    const expectedReadTarget = chatGuid ? { chat_guid: chatGuid } : { chat_id: 123 };
    expect(auxiliaryClient.request).toHaveBeenCalledWith(
      "read",
      expect.objectContaining(expectedReadTarget),
    );
    expect(auxiliaryClient.request).toHaveBeenCalledWith(
      "send",
      expect.objectContaining({
        chat_id: 123,
        text: "reply over the originating service",
      }),
      expect.any(Object),
    );
    const dispatchParams = dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(0)?.[0];
    expect(dispatchParams?.ctx).toMatchObject({
      From: `${expectedService}:${DEFAULT_SENDER}`,
      To: "chat_id:123",
    });
    await vi.waitFor(() => {
      expect(
        sessionStore.getSessionEntry({
          storePath,
          sessionKey: `agent:main:imessage:direct:${DEFAULT_SENDER}`,
        }),
      ).toMatchObject({
        delivery: {
          context: { channel: "imessage", to: `${expectedService}:${DEFAULT_SENDER}` },
          route: { target: { to: `${expectedService}:${DEFAULT_SENDER}` } },
        },
      });
    });
  });

  it("keeps group chat_id routing unchanged through final delivery", async () => {
    setAvailablePrivateApiMethods(["watch.subscribe", "send", "typing", "read"]);
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
      await params.dispatcherOptions.deliver({ text: "group reply" }, { kind: "final" });
      return EMPTY_DISPATCH_RESULT;
    });
    const client = await runMessageCase({
      auxiliaryRequests: {
        read: { ok: true },
        send: { guid: "group-reply-guid" },
        typing: { ok: true },
      },
      message: createInboundMessage({
        id: 103,
        guid: "group-route-guid",
        chat_id: 456,
        chat_guid: "iMessage;+;chat456",
        is_group: true,
        text: "reply to this group",
      }),
      monitor: { allowlist: false, imessage: { groupPolicy: "open" } },
    });
    const auxiliaryClient = client.auxiliaryClient!;

    expect(auxiliaryClient.request).toHaveBeenCalledWith(
      "send",
      expect.objectContaining({ chat_id: 456, service: "auto", text: "group reply" }),
      expect.any(Object),
    );
    const dispatchParams = dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(0)?.[0];
    expect(dispatchParams?.ctx).toMatchObject({
      ChatType: "group",
      From: "imessage:group:456",
      To: "chat_id:456",
    });
  });

  function currentIngress() {
    const ingress = vi.mocked(createIMessageDurableIngress).mock.results.at(-1);
    if (ingress?.type !== "return") {
      throw new Error("Expected the iMessage ingress owner");
    }
    return ingress.value;
  }

  function createIMessageWatchClient(
    params: WatchClientParams & { closeDuringDispatch?: boolean } = {},
  ) {
    let onNotification:
      | NonNullable<NonNullable<Parameters<typeof createIMessageRpcClient>[0]>["onNotification"]>
      | undefined;
    const notify = (message: IMessagePayload) => {
      onNotification?.({ method: "message", params: { message } });
    };
    const messages = params.messages ?? (params.message ? [params.message] : undefined);
    const auxiliaryClient = params.auxiliaryRequests
      ? {
          request: vi.fn(createIMessageTestRequest(params.auxiliaryRequests)),
          stop: vi.fn(async () => {}),
        }
      : undefined;
    const client = {
      request: vi.fn(
        createIMessageTestRequest(params.requests ?? { "watch.subscribe": { subscription: 1 } }),
      ),
      waitForClose: vi.fn(async () => {
        if (params.onClose) {
          await params.onClose(notify);
        } else {
          for (const message of messages ?? []) {
            notify(message);
          }
        }
        if (params.closeDuringDispatch) {
          return;
        }
        // Close only after admission and dispatch have settled. Suppressed and
        // held messages can be idle without producing a reply.
        await currentIngress().waitForIdle();
        params.afterNotify?.();
      }),
      stop: vi.fn(async () => {}),
      auxiliaryClient,
    };
    createIMessageRpcClientMock.mockImplementation(async (clientParams) => {
      if (clientParams?.onNotification) {
        onNotification = clientParams.onNotification;
        return client as never;
      }
      if (auxiliaryClient) {
        return auxiliaryClient as never;
      }
      throw new Error("expected iMessage notification handler");
    });
    return client;
  }

  async function runIMessageMonitor(params: MonitorRunParams = {}): Promise<void> {
    await monitorIMessageProvider({
      channelRuntime: createPluginRuntimeMock({
        channel: { inbound: { buildContext: channelInbound.buildChannelInboundEventContext } },
      }).channel,
      scheduler: createTestPluginServiceScheduler(),
      ...(params.accountId ? { accountId: params.accountId } : {}),
      config: {
        channels: {
          imessage: {
            ...(params.allowlist === false
              ? {}
              : { dmPolicy: "allowlist", allowFrom: [DEFAULT_SENDER] }),
            ...params.imessage,
          },
        },
        messages: { inbound: { debounceMs: 0 }, ...params.messages },
        ...(params.agents ? { agents: params.agents } : {}),
        ...(params.bindings ? { bindings: params.bindings } : {}),
        session: { mainKey: "main", ...params.session },
      } as never,
      runtime: params.runtime ?? { error: vi.fn(), exit: vi.fn(), log: vi.fn() },
    });
  }

  function signalWatchFailure() {
    createIMessageRpcClientMock.mock.calls
      .findLast(([opts]) => opts?.onNotification)?.[0]
      ?.onClose?.();
  }

  it.for(["dispatch", "dispatchPriority"] as const)(
    "keeps an unanchored message pending if the watch closes during %s lookup",
    async (lane, { signal }) => {
      const text = lane === "dispatchPriority" ? "/approve" : "hello";
      const { notification, history } = createAnchorlessDirectPair(102, text, false);
      const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
      const entered = createDeferred<void>();
      const lookup = createDeferred<void>();
      createIMessageWatchClient({
        requests: {
          "watch.subscribe": { subscription: 1 },
          "chats.list": async () => {
            entered.resolve();
            await lookup.promise;
            throw new Error("imsg rpc closed");
          },
        },
        onClose: async (notify) => {
          const owner = vi.mocked(createIMessageDurableIngress).mock.calls.at(-1)?.[0];
          if (!owner) {
            throw new Error("Expected the iMessage ingress callbacks");
          }
          const dispatch = vi.spyOn(owner, lane);
          notify(notification);
          try {
            await withinTest(entered.promise, signal);
            const claim = dispatch.mock.calls.at(-1)?.[1];
            expect(claim?.abortSignal.aborted).toBe(false);
            // The bridge fails the lookup and announces closure together.
            // The child has not exited and stop() cannot have run yet.
            lookup.resolve();
            signalWatchFailure();
            expect(claim?.abortSignal.aborted).toBe(true);
            await withinTest(currentIngress().waitForIdle(), signal);
            expect(await queue.listPending({ limit: "all" })).toMatchObject([
              { id: notification.guid, attempts: 0 },
            ]);
          } finally {
            lookup.resolve();
          }
        },
      });
      await runIMessageMonitor();
      expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
      expect(await queue.listClaims()).toEqual([]);
      expect((await queue.listPending({ limit: "all" }))[0]?.lastError).toBeUndefined();
      await runMessageCase({
        requests: {
          "watch.subscribe": { subscription: 1 },
          "chats.list": { chats: [{ id: 42 }] },
          "messages.history": { messages: [history] },
        },
        monitor: { imessage: { allowFrom: [history.sender] } },
      });
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(await queue.listClaims()).toEqual([]);
    },
  );

  it("records a failed session read even when the watch closes first", async () => {
    const message = createInboundMessage({ id: 103, guid: "watch-read-failure", text: "hello" });
    const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
    const runtime = { error: vi.fn(), exit: vi.fn(), log: vi.fn() };
    const failure = new Error("session read failed");
    vi.spyOn(sessionStore, "getSessionEntryAsync").mockImplementationOnce(async () => {
      signalWatchFailure();
      throw failure;
    });

    await runMessageCase({ message, monitor: { runtime } });

    expect(runtime.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(failure.message));
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toMatchObject([
      { id: message.guid, attempts: 1, lastError: expect.stringContaining(failure.message) },
    ]);
  });

  it.for(["returns", "throws", "refuses", "abandons", "defers"] as const)(
    "replays an unadopted GUID once when cancelled dispatch %s",
    async (outcome, { signal }) => {
      const message = createInboundMessage({ id: 101, guid: "watch-loss", text: "hello" });
      const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
      const started = createDeferred<AbortSignal>();
      const release = createDeferred<void>();
      dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
        const turn = params.replyOptions?.turnAdoptionLifecycle;
        const aborted = turn?.abortSignal;
        if (!turn || !aborted) {
          throw new Error("Expected a durable iMessage dispatch");
        }
        aborted.addEventListener("abort", () => release.resolve(), { once: true });
        started.resolve(aborted);
        if (outcome === "defers") {
          turn.onDeferred?.();
          return EMPTY_DISPATCH_RESULT;
        }
        await release.promise;
        if (outcome === "abandons") {
          await turn.onAbandoned?.();
        }
        if (outcome === "throws") {
          aborted.throwIfAborted();
        }
        if (outcome === "refuses") {
          turn.assertDispatchable?.();
        }
        return EMPTY_DISPATCH_RESULT;
      });
      createIMessageWatchClient({
        closeDuringDispatch: true,
        onClose: async (notify) => {
          notify(message);
          await withinTest(started.promise, signal);
          if (outcome === "defers") {
            // Finish dispatch before the watch closes. Only the mailbox owns the claim now.
            await withinTest(currentIngress().waitForIdle(), signal);
          }
          expect(await queue.listClaims()).toMatchObject([{ id: message.guid }]);
        },
      });
      let returned = false;
      const watching = runIMessageMonitor().finally(() => {
        returned = true;
      });
      try {
        if (outcome === "defers") {
          await withinTest(Promise.race([release.promise, watching]), signal);
          await setImmediate();
          expect(returned).toBe(false);
          const turn =
            dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(-1)?.[0].replyOptions
              ?.turnAdoptionLifecycle;
          expect(() => turn?.assertDispatchable?.()).toThrow();
          expect(await queue.listClaims()).toMatchObject([{ id: message.guid }]);
        } else {
          await withinTest(watching, signal);
        }
      } finally {
        release.resolve();
        if (outcome === "defers" || signal.aborted) {
          // Retire the queued source independently of the already returned dispatcher.
          const turn =
            dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(-1)?.[0].replyOptions
              ?.turnAdoptionLifecycle;
          await withinTest(
            Promise.all([turn?.onAbandoned?.(), watching]),
            signal.aborted ? AbortSignal.timeout(1_000) : signal,
          );
        }
      }
      expect((await started.promise).aborted).toBe(true);
      expect(await queue.listClaims()).toEqual([]);
      const pending = await queue.listPending({ limit: "all" });
      expect(pending).toMatchObject([{ id: message.guid, attempts: 0 }]);
      expect(pending[0]?.lastError).toBeUndefined();

      // A new watch on the same state must replay before any fresh notification.
      const replayed: string[] = [];
      dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
        replayed.push(...(await queue.listClaims()).map(({ id }) => id));
        await params.replyOptions?.turnAdoptionLifecycle?.onAdopted();
        return EMPTY_DISPATCH_RESULT;
      });
      await runMessageCase({
        onClose: async (notify) => {
          await withinTest(currentIngress().waitForIdle(), signal);
          expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(2);
          notify(message);
        },
      });
      expect(replayed).toEqual([message.guid]);
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(2);
      expect(await queue.listClaims()).toEqual([]);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
    },
  );

  function createTestStateDir(prefix: string): string {
    const stateDir = tempDirs.make(prefix, sessionRoot);
    return stateDir;
  }

  function seedChatDb(dbPath: string, label = "boundary"): void {
    withChatDb(dbPath, (database) => {
      database.exec("CREATE TABLE message (text TEXT);");
      database.prepare("INSERT INTO message(rowid, text) VALUES (?, ?)").run(5000, label);
    });
  }

  function recoveryCursorIdentity(dbPath: string): string {
    return resolveIMessageRecoveryCursorDbIdentity({ dbPath });
  }

  async function createRecoveryChatDb(
    prefix: string,
    cursor?: number,
    label = "boundary",
  ): Promise<string> {
    const dbPath = path.join(createTestStateDir(prefix), "chat.db");
    if (cursor !== undefined) {
      await advanceIMessageRecoveryCursor("default", recoveryCursorIdentity(dbPath), cursor);
    }
    seedChatDb(dbPath, label);
    return dbPath;
  }

  async function loadRecoveryCursor(dbPath: string): Promise<number | null> {
    return await loadIMessageRecoveryCursor("default", recoveryCursorIdentity(dbPath));
  }

  async function runMessageCase(
    params: WatchClientParams & { monitor?: MonitorRunParams },
  ): Promise<ReturnType<typeof createIMessageWatchClient>> {
    const { monitor, ...clientParams } = params;
    const client = createIMessageWatchClient(clientParams);
    await runIMessageMonitor(monitor);
    return client;
  }

  function createConfiguredBindingMonitor(
    overrides: Omit<MonitorRunParams, "bindings"> = {},
  ): MonitorRunParams {
    installIMessageConfiguredBindingRegistryForTest();
    return {
      ...overrides,
      agents: { entries: { main: {}, codex: {} } },
      bindings: [
        { agentId: "main", match: { channel: "imessage", accountId: "default" } },
        {
          type: "acp",
          agentId: "codex",
          match: {
            channel: "imessage",
            accountId: "default",
            peer: { kind: "direct", id: DEFAULT_SENDER },
          },
        },
      ],
    };
  }

  it("delivers eight self-chat turns without counting their paired rows as echo loops", async () => {
    const runtime = { error: vi.fn(), exit: vi.fn(), log: vi.fn() };
    const texts = Array.from({ length: 8 }, (_, index) => `self-chat message ${index + 1}`);
    const createdAt = new Date().toISOString();
    await runMessageCase({
      messages: texts.flatMap((text, index) =>
        [true, false].map((isFromMe) =>
          createInboundMessage({
            id: index * 2 + (isFromMe ? 1 : 2),
            guid: `self-chat-${index}-${isFromMe}`,
            text,
            chat_identifier: DEFAULT_SENDER,
            is_from_me: isFromMe,
            created_at: createdAt,
            destination_caller_id: DEFAULT_SENDER,
          }),
        ),
      ),
      monitor: { runtime },
    });
    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(texts.length);
    expect(
      dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.map(
        ([params]) => params.ctx.BodyForAgent,
      ),
    ).toEqual(texts);
    expect(runtime.error).not.toHaveBeenCalled();
    expect(
      runtime.log.mock.calls.some(([message]) => String(message).includes("rate limiter tripped")),
    ).toBe(false);
  });

  it("waits for configured ACP target readiness before dispatching an authorized message", async ({
    signal,
  }) => {
    const readiness = createDeferred<{ ok: true }>();
    const readinessEntered = createDeferred<void>();
    const dispatchEntered = createDeferred<void>();
    ensureConfiguredBindingRouteReadyMock.mockImplementationOnce(() => {
      readinessEntered.resolve();
      return readiness.promise;
    });
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async () => {
      dispatchEntered.resolve();
      return EMPTY_DISPATCH_RESULT;
    });
    createIMessageWatchClient({
      onClose: async (notify) => {
        notify(createInboundMessage({ id: 81, guid: "acp-ready-81", text: "start the agent" }));
        try {
          await withinTest(readinessEntered.promise, signal);
          expect(ensureConfiguredBindingRouteReadyMock).toHaveBeenCalledTimes(1);
          expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
          readiness.resolve({ ok: true });
          await withinTest(dispatchEntered.promise, signal);
          expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
        } finally {
          readiness.resolve({ ok: true });
        }
      },
    });

    await runIMessageMonitor(createConfiguredBindingMonitor());

    expect(ensureConfiguredBindingRouteReadyMock).toHaveBeenCalledWith({
      cfg: expect.any(Object),
      bindingResolution: expect.objectContaining({
        record: expect.objectContaining({
          conversation: expect.objectContaining({
            channel: "imessage",
            accountId: "default",
            conversationId: DEFAULT_SENDER,
          }),
        }),
      }),
    });
    expect(ensureConfiguredBindingRouteReadyMock.mock.invocationCallOrder[0]).toBeLessThan(
      dispatchReplyWithBufferedBlockDispatcherMock.mock.invocationCallOrder[0]!,
    );
  });

  it("wakes a stalled debounce on watch loss before its quiet timer expires", async ({
    signal,
  }) => {
    const message = createInboundMessage({ id: 90, guid: "stalled-watch", text: "queued" });
    const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
    const quietMs = 10 * 60_000;
    createIMessageWatchClient({
      closeDuringDispatch: true,
      onClose: async (notify) => {
        const owner = vi.mocked(createIMessageDurableIngress).mock.calls.at(-1)?.[0];
        if (!owner) {
          throw new Error("Expected the iMessage ingress callbacks");
        }
        const dispatch = vi.spyOn(owner, "dispatch");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          notify(message);
          await withinTest(currentIngress().waitForIdle(), signal);
          const claim = dispatch.mock.calls.at(-1)?.[1];
          expect(claim?.abortSignal.aborted).toBe(false);
          // Let only the adoption watchdog fire, leaving the debounce buffered.
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          expect(claim?.abortSignal.aborted).toBe(true);
          signalWatchFailure();
          await withinTest(currentIngress().stop(), signal);
        } finally {
          signalWatchFailure();
          await vi.advanceTimersByTimeAsync(quietMs);
          vi.useRealTimers();
        }
      },
    });
    await runIMessageMonitor({ messages: { inbound: { debounceMs: quietMs } } });
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toMatchObject([
      { id: message.guid, attempts: 1 },
    ]);
  });

  it("joins a running debounce batch even if stopping the watch fails", async ({ signal }) => {
    const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const reaping = createDeferred<void>();
    const cleanupFailure = new Error("watch cleanup failed");
    const message = createInboundMessage({
      id: 83,
      guid: "acp-debounced",
      text: "start the agent",
    });
    ensureConfiguredBindingRouteReadyMock.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { ok: false, error: "ACP backend unavailable" };
    });
    const client = createIMessageWatchClient({
      closeDuringDispatch: true,
      onClose: async (notify) => {
        notify(message);
        await withinTest(entered.promise, signal);
        signalWatchFailure();
      },
    });
    client.stop.mockImplementationOnce(async () => {
      reaping.resolve();
      throw cleanupFailure;
    });
    let finished = false;
    const watching = runIMessageMonitor(
      createConfiguredBindingMonitor({ messages: { inbound: { debounceMs: 1 } } }),
    )
      .catch((err: unknown) => err)
      .finally(() => {
        finished = true;
      });
    try {
      await withinTest(reaping.promise, signal);
      await setImmediate();
      expect(finished).toBe(false);
      expect(await queue.listClaims()).toMatchObject([{ id: message.guid }]);
    } finally {
      release.resolve();
      await withinTest(watching, signal);
    }
    expect(await watching).toBe(cleanupFailure);
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
  });

  it("drops unavailable configured ACP messages before typing, reads, media, history, or dispatch", async () => {
    setAvailablePrivateApiMethods(["watch.subscribe", "typing", "read"]);
    const stageAttachments = vi.spyOn(iMessageMediaStaging, "stageIMessageAttachments");
    ensureConfiguredBindingRouteReadyMock.mockResolvedValueOnce({
      ok: false,
      error: "ACP backend unavailable",
    });
    const runtime = { error: vi.fn(), exit: vi.fn(), log: vi.fn() };
    const stateDir = createTestStateDir("openclaw-imsg-acp-readiness-effects-");

    const client = await runMessageCase({
      requests: {
        "watch.subscribe": { subscription: 1 },
        "messages.history": { messages: [] },
      },
      auxiliaryRequests: { typing: { ok: true }, read: { ok: true } },
      message: {
        ...createInboundMessage({ id: 82, guid: "acp-failed-82", text: "start the agent" }),
        attachments: [{ mime_type: "image/png", missing: true }],
      },
      monitor: createConfiguredBindingMonitor({
        runtime,
        imessage: { includeAttachments: true, dmHistoryLimit: 3 },
        session: { dmScope: "per-channel-peer", store: path.join(stateDir, "sessions.json") },
      }),
    });

    expect(ensureConfiguredBindingRouteReadyMock).toHaveBeenCalledTimes(1);
    expect({
      nativeEffects: client.auxiliaryClient!.request.mock.calls.map(([method]) => method),
      historyLoads: client.request.mock.calls.filter(([method]) => method === "messages.history")
        .length,
      mediaLoads: stageAttachments.mock.calls.length,
      dispatches: dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.length,
    }).toEqual({ nativeEffects: [], historyLoads: 0, mediaLoads: 0, dispatches: 0 });
    expect([...runtime.error.mock.calls, ...runtime.log.mock.calls].flat()).toContainEqual(
      expect.stringContaining("ACP backend unavailable"),
    );
  });

  it("does not provision configured ACP targets for unauthorized or reflected messages", async () => {
    await runMessageCase({
      messages: [
        createInboundMessage({
          id: 83,
          guid: "acp-unauthorized-83",
          sender: "+15550009999",
          text: "unauthorized sender",
        }),
        createInboundMessage({
          id: 84,
          guid: "acp-reflected-84",
          text: "<thinking>echoed internal content</thinking>",
        }),
      ],
      monitor: createConfiguredBindingMonitor(),
    });

    expect(ensureConfiguredBindingRouteReadyMock).not.toHaveBeenCalled();
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
  });

  function expectWatchSubscription(
    client: ReturnType<typeof createIMessageWatchClient>,
    sinceRowid?: number,
  ): void {
    const params =
      sinceRowid === undefined
        ? WATCH_SUBSCRIBE_PARAMS
        : { ...WATCH_SUBSCRIBE_PARAMS, since_rowid: sinceRowid };
    expect(client.request).toHaveBeenCalledWith("watch.subscribe", params, WATCH_SUBSCRIBE_OPTIONS);
  }

  async function runBlockStreamingCase(
    message: Pick<IMessagePayload, "id" | "guid">,
    monitorParams: MonitorRunParams,
  ): Promise<ReplyDispatchParams> {
    let dispatchParams: ReplyDispatchParams | undefined;
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
      dispatchParams = params;
      return EMPTY_DISPATCH_RESULT;
    });
    createIMessageWatchClient({
      message: createInboundMessage({ ...message, text: "stream blocks before the final" }),
    });
    await runIMessageMonitor(monitorParams);
    return dispatchParams as ReplyDispatchParams;
  }

  it("keeps native typing alive when tool activity arrives before reply text", async () => {
    setAvailablePrivateApiMethods(["watch.subscribe", "send", "typing"]);
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
      expect(params.replyOptions?.suppressDefaultToolProgressMessages).toBe(true);
      expect(params.replyOptions?.allowToolLifecycleWhenProgressHidden).toBe(true);
      expect(params.replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed).toBe(true);
      const onReplyStart =
        params.dispatcherOptions.onReplyStart ??
        params.dispatcherOptions.typingCallbacks?.onReplyStart;
      const onTypingCleanup =
        params.dispatcherOptions.onCleanup ?? params.dispatcherOptions.typingCallbacks?.onCleanup;
      let active = false;
      let runComplete = false;
      let dispatchIdle = false;
      const stopIfSettled = () => {
        if (active && runComplete && dispatchIdle) {
          active = false;
          onTypingCleanup?.();
        }
      };
      const typingController = {
        onReplyStart: async () => {
          await onReplyStart?.();
        },
        startTypingLoop: async () => {
          active = true;
          await onReplyStart?.();
        },
        startTypingOnText: async () => {},
        refreshTypingTtl: () => {},
        isActive: () => active,
        markRunComplete: () => {
          runComplete = true;
          stopIfSettled();
        },
        markDispatchIdle: () => {
          dispatchIdle = true;
          stopIfSettled();
        },
        cleanup: () => {
          active = false;
          onTypingCleanup?.();
        },
      };
      params.replyOptions?.onTypingController?.(typingController);
      await params.replyOptions?.onToolStart?.({ name: "exec", phase: "start" });
      const onToolResult = params.replyOptions?.onToolResult;
      expect(onToolResult).toBeTypeOf("function");
      await onToolResult?.({
        text: "💨Fast: auto-off(75s>=60s)",
        channelData: { openclawProgressKind: "fast-mode-auto" },
      });
      typingController.markRunComplete();
      typingController.markDispatchIdle();
      return EMPTY_DISPATCH_RESULT;
    });

    const client = await runMessageCase({
      requests: {
        "watch.subscribe": { subscription: 1 },
        typing: { ok: true },
      },
      message: createInboundMessage({
        id: 7,
        guid: "typing-keepalive-guid-7",
        text: "run a long script",
      }),
      monitor: { imessage: { sendReadReceipts: false } },
    });

    await vi.waitFor(() => {
      expect(client.request).toHaveBeenCalledWith(
        "typing",
        expect.objectContaining({ typing: true }),
      );
    });
    await vi.waitFor(() => {
      expect(client.request).toHaveBeenCalledWith(
        "typing",
        expect.objectContaining({ typing: false }),
      );
    });
  });

  it("starts direct typing before dispatching the inbound turn", async () => {
    setAvailablePrivateApiMethods(["watch.subscribe", "send", "typing"]);
    const watchClient = await runMessageCase({
      requests: {
        "watch.subscribe": { subscription: 1 },
        typing: { ok: true },
      },
      auxiliaryRequests: { typing: { ok: true } },
      message: createInboundMessage({
        id: 12,
        guid: "typing-early-guid-12",
        text: "respond after a slow context build",
      }),
      monitor: { imessage: { sendReadReceipts: false } },
    });
    const typing = watchClient.auxiliaryClient!.request;

    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    expect(typing).toHaveBeenNthCalledWith(
      1,
      "typing",
      expect.objectContaining({ typing: true, to: DEFAULT_SENDER }),
    );
    expect(typing).toHaveBeenCalledBefore(dispatchReplyWithBufferedBlockDispatcherMock);
    expect(watchClient.request).not.toHaveBeenCalledWith(
      "typing",
      expect.objectContaining({ typing: true }),
    );
    await vi.waitFor(() => {
      expect(typing).toHaveBeenCalledWith(
        "typing",
        expect.objectContaining({ typing: false, to: DEFAULT_SENDER }),
      );
    });
  });

  it("re-probes missing private API capabilities before typing and read receipts", async () => {
    probeIMessagePrivateApiMock.mockResolvedValue({
      available: true,
      v2Ready: true,
      selectors: {},
      rpcMethods: ["watch.subscribe", "typing", "read"],
    });
    const client = await runMessageCase({
      auxiliaryRequests: {
        typing: { ok: true },
        read: { ok: true },
      },
      message: createInboundMessage({
        id: 14,
        guid: "private-api-refresh-guid-14",
        text: "restore native feedback after bridge recovery",
      }),
    });
    const auxiliaryClient = client.auxiliaryClient!;

    expect(probeIMessagePrivateApiMock).toHaveBeenCalledWith("imsg", 10_000);
    expect(auxiliaryClient.request).toHaveBeenCalledWith(
      "read",
      expect.objectContaining({ chat_id: 123 }),
    );
    expect(auxiliaryClient.request).toHaveBeenCalledWith(
      "typing",
      expect.objectContaining({ typing: true }),
    );
  });

  for (const { name, id, guid, monitor } of [
    ...(["thinking"] as const).map((typingMode) => ({
      name: `does not start direct tool typing when typingMode is ${typingMode}`,
      id: 8,
      guid: `typing-mode-${typingMode}-guid-8`,
      monitor: {
        imessage: { sendReadReceipts: false },
        agents: { defaults: { typingMode } },
      },
    })),
    {
      name: "does not start direct tool typing when sendPolicy denies source delivery",
      id: 9,
      guid: "send-policy-guid-9",
      monitor: {
        imessage: { sendReadReceipts: false },
        session: { sendPolicy: { default: "deny" } },
      },
    },
  ]) {
    it(name, async () => {
      setAvailablePrivateApiMethods(["watch.subscribe", "send", "typing"]);
      dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
        expect(params.replyOptions?.suppressDefaultToolProgressMessages).toBeUndefined();
        expect(
          params.replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed,
        ).toBeUndefined();
        expect(params.replyOptions?.onToolStart).toBeUndefined();
        return EMPTY_DISPATCH_RESULT;
      });

      const client = await runMessageCase({
        requests: { "watch.subscribe": { subscription: 1 } },
        message: createInboundMessage({ id, guid, text: "run a long script" }),
        monitor,
      });

      await vi.waitFor(() => {
        expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
      });
      expect(client.request).not.toHaveBeenCalledWith(
        "typing",
        expect.objectContaining({ typing: true }),
      );
    });
  }

  it("does not wait for read receipts before dispatching the inbound turn", async () => {
    setAvailablePrivateApiMethods(["watch.subscribe", "read"]);
    const watchClient = await runMessageCase({
      auxiliaryRequests: { read: () => new Promise(() => {}) },
      message: createInboundMessage({
        id: 11,
        guid: "read-receipt-guid-11",
        text: "respond without waiting for read receipt",
      }),
      afterNotify: () => {
        expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
      },
    });
    const readClient = watchClient.auxiliaryClient!;

    expect(readClient.request).toHaveBeenCalledWith(
      "read",
      expect.objectContaining({ chat_id: 123 }),
    );
    expect(watchClient.request).not.toHaveBeenCalledWith("read", expect.anything());
    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
  });

  it("preserves the account block-streaming override", async () => {
    const { label, channelBlockEnabled, accountBlockEnabled, expectedDisable } = {
      label: "account nested true overrides channel nested false",
      channelBlockEnabled: false,
      accountBlockEnabled: true,
      expectedDisable: false,
    } as const;
    const params = await runBlockStreamingCase(
      { id: 11, guid: `account-block-streaming-${label}-guid-11` },
      {
        accountId: "personal",
        imessage: {
          sendReadReceipts: false,
          streaming: { block: { enabled: channelBlockEnabled } },
          accounts: {
            personal: { streaming: { block: { enabled: accountBlockEnabled } } },
          },
        },
      },
    );
    expect(params.replyOptions?.disableBlockStreaming).toBe(expectedDisable);
    await vi.waitFor(() => {
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves channel block streaming when an account overrides coalescing", async () => {
    const { label, accountStreaming } = {
      label: "block coalesce",
      accountStreaming: { block: { coalesce: { idleMs: 1 } } },
    } as const;
    const params = await runBlockStreamingCase(
      { id: 11, guid: `account-streaming-${label}-guid-11` },
      {
        accountId: "personal",
        imessage: {
          sendReadReceipts: false,
          streaming: { block: { enabled: true } },
          accounts: {
            personal: { streaming: accountStreaming },
          },
        },
      },
    );
    expect(params.replyOptions?.disableBlockStreaming).toBe(false);
    await vi.waitFor(() => {
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    });
  });

  it("recovers over a remote cliPath: replays from the cursor even without a local chat.db boundary", async () => {
    await advanceIMessageRecoveryCursor(
      "default",
      resolveIMessageRecoveryCursorDbIdentity({ remoteHost: "user@gateway-host" }),
      4990,
    );
    const client = await runMessageCase({
      monitor: {
        imessage: {
          remoteHost: "user@gateway-host",
        },
      },
    });

    expectWatchSubscription(client, 4990);
  });

  it("routes legacy catchup through durable ingress and rejects a live GUID overlap", async () => {
    const dbPath = await createRecoveryChatDb("openclaw-imsg-catchup-window-");
    const createdAt = new Date().toISOString();
    const historyMessage = createInboundMessage({
      id: 4995,
      guid: "CATCHUP-LIVE-OVERLAP-GUID",
      text: "caught up exactly once",
      created_at: createdAt,
    });
    const client = await runMessageCase({
      requests: {
        "watch.subscribe": { subscription: 1 },
        "chats.list": { chats: [{ id: 123, last_message_at: createdAt }] },
        "messages.history": { messages: [historyMessage] },
      },
      message: { ...historyMessage, id: 5001 },
      monitor: {
        imessage: { dbPath, catchup: { enabled: true, perRunLimit: 25, maxAgeMinutes: 60 } },
      },
    });

    expectWatchSubscription(client);
    expect(client.request).toHaveBeenCalledWith(
      "chats.list",
      { limit: 200 },
      { timeoutMs: 30_000 },
    );
    await vi.waitFor(() => {
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not treat startup-boundary rows as recovery replay without a prior cursor", async () => {
    const dbPath = await createRecoveryChatDb("openclaw-imsg-first-run-boundary-");
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();

    const client = await runMessageCase({
      message: createInboundMessage({
        id: 4995,
        guid: "FIRST-RUN-HISTORY-GUID-4995",
        text: "already existed before first monitor start",
        created_at: thirtyMinAgo,
      }),
      monitor: { imessage: { dbPath } },
    });

    expectWatchSubscription(client, 5000);
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
  });

  it("records a suppressed live row so a later replay of the same row is deduped, not delivered", async () => {
    const dbPath = await createRecoveryChatDb("openclaw-imsg-suppress-record-");
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();

    await runMessageCase({
      messages: [
        createInboundMessage({
          id: 5001,
          guid: "SUPPRESSED-GUID",
          text: "stale live backlog",
          created_at: thirtyMinAgo,
        }),
        createInboundMessage({
          id: 5001,
          guid: "SUPPRESSED-GUID",
          text: "stale live backlog",
        }),
      ],
      monitor: { imessage: { dbPath } },
    });

    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
  });

  it("persists the last frame after a stream error before the watch returns", async ({
    signal,
  }) => {
    const dbPath = path.join(createTestStateDir("openclaw-imsg-reap-"), "chat.db");
    createChatDb(dbPath, [createChatDbMessage(1, "before-close", "earlier")]);
    const last = createChatDbMessage(2, "after-error", "last message");
    const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
    const monitor = { imessage: { dbPath } };
    const persisted = createDeferred<void>();
    const resume = createDeferred<void>();
    const failure = new Error("watch stream failed");
    const client = createIMessageWatchClient({
      closeDuringDispatch: true,
      onClose: async (notify) => {
        const owner = vi.mocked(createIMessageDurableIngress).mock.calls.at(-1)?.[0];
        const advance = owner?.onDurableEnqueue;
        if (!owner || !advance) {
          throw new Error("Expected durable cursor advancement");
        }
        vi.spyOn(owner, "onDurableEnqueue").mockImplementationOnce(async (facts) => {
          persisted.resolve();
          await resume.promise;
          await advance(facts);
        });
        client.stop.mockImplementationOnce(async () => {
          // The child can flush a frame while being reaped, after dispatch has stopped.
          await currentIngress().stop();
          insertChatDbMessage(dbPath, last);
          notify({ ...last, chat_id: 123 });
        });
        signalWatchFailure();
        throw failure;
      },
    });
    let returned = false;
    const watching = runIMessageMonitor(monitor)
      .catch((error: unknown) => error)
      .finally(() => {
        returned = true;
      });
    try {
      await withinTest(Promise.race([persisted.promise, watching]), signal);
      await setImmediate();
      expect(returned).toBe(false);
    } finally {
      resume.resolve();
      await withinTest(watching, signal);
    }
    expect(await watching).toBe(failure);
    expectWatchSubscription(client, 1);
    expect(await loadRecoveryCursor(dbPath)).toBe(last.id);
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
    expect(await queue.listPending({ limit: "all" })).toMatchObject([
      { id: last.guid, attempts: 0 },
    ]);
    const replacement = await runMessageCase({ monitor });
    expectWatchSubscription(replacement, last.id);
    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledOnce();
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
  });

  it("advances the recovery cursor after durable enqueue before dispatch", async () => {
    const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
    const dbPath = await createRecoveryChatDb("openclaw-imsg-recovery-failed-", 4990);
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();

    const client = await runMessageCase({
      messages: [4995, 4996].map((id) =>
        createInboundMessage({
          id,
          guid: `FAILED-REPLAY-GUID-${id}`,
          text: `missed during downtime ${id}`,
          created_at: thirtyMinAgo,
        }),
      ),
      monitor: { imessage: { dbPath }, messages: { inbound: { debounceMs: 60_000 } } },
    });

    expectWatchSubscription(client, 4990);
    expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toMatchObject([
      { id: "FAILED-REPLAY-GUID-4995", attempts: 0 },
      { id: "FAILED-REPLAY-GUID-4996", attempts: 0 },
    ]);
    expect(await loadRecoveryCursor(dbPath)).toBe(4996);
  });

  it("does not self-fence past the first row inserted while an empty rebuilt chat.db starts", async () => {
    const stateDir = createTestStateDir("openclaw-imsg-db-rebuilt-startup-race-");
    const dbPath = path.join(stateDir, "chat.db");
    await advanceIMessageRecoveryCursor(
      "default",
      resolveIMessageRecoveryCursorDbIdentity({ dbPath }),
      9000,
    );
    createChatDb(dbPath);

    let effectiveWatcherCursor: number | undefined;
    const client = createIMessageWatchClient({
      requests: {
        "watch.subscribe": async (params) => {
          insertChatDbMessage(
            dbPath,
            createChatDbMessage(1, "REBUILT-STARTUP-GUID-1", "sent while the watcher starts"),
          );
          const requestedCursor = params?.since_rowid;
          const maxRowid = withChatDb(
            dbPath,
            (database) =>
              (
                database.prepare("SELECT MAX(ROWID) AS maxRowid FROM message").get() as {
                  maxRowid: number;
                }
              ).maxRowid,
          );
          effectiveWatcherCursor =
            requestedCursor === 0
              ? maxRowid
              : typeof requestedCursor === "number"
                ? requestedCursor
                : maxRowid;
          return { subscription: 1 };
        },
      },
      onClose: (notify) => {
        for (const message of readChatDbMessagesAfter(dbPath, effectiveWatcherCursor ?? 0)) {
          notify(message);
        }
      },
    });

    await runIMessageMonitor({ imessage: { dbPath } });

    expectWatchSubscription(client, -1);
    await vi.waitFor(() => {
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    });
    expect(
      await loadIMessageRecoveryCursor(
        "default",
        resolveIMessageRecoveryCursorDbIdentity({ dbPath }),
      ),
    ).toBe(1);
  });

  it("repairs anchorless group watch payloads before routing or cursor updates", async () => {
    openClawStates.push(
      await createOpenClawTestState({
        layout: "state-only",
        prefix: "openclaw-imsg-anchor-repair-",
      }),
    );

    createIMessageWatchClient({
      requests: {
        "watch.subscribe": { subscription: 1 },
        "chats.list": { chats: [{ id: 349 }] },
        "messages.history": (params) => {
          expect(params?.chat_id).toBe(349);
          return {
            messages: [
              {
                id: 9500,
                guid: "ANCHORLESS-GROUP-GUID",
                chat_id: 349,
                chat_guid: "iMessage;+;chat349",
                chat_identifier: "chat349",
                chat_name: "Project group",
                participants: ["+15550001111", "+15550002222"],
                sender: "+15550001111",
                destination_caller_id: "+15550001111",
                is_from_me: false,
                is_group: true,
              },
            ],
          };
        },
      },
      message: {
        id: 9500,
        guid: "ANCHORLESS-GROUP-GUID",
        chat_id: 0,
        sender: "+15550001111",
        is_from_me: false,
        text: "@openclaw check this https://example.com",
        is_group: false,
        chat_guid: "",
        chat_identifier: "",
        chat_name: "",
        participants: null,
        created_at: new Date().toISOString(),
      },
    });

    await runIMessageMonitor({
      imessage: { groupPolicy: "open", groups: { "*": { requireMention: true } } },
      messages: { groupChat: { mentionPatterns: ["@openclaw"] } },
      allowlist: false,
    });

    await vi.waitFor(() => {
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    });
    const dispatchParams = dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(0)?.[0];
    expect(dispatchParams?.ctx.To).toBe("chat_id:349");
    expect(dispatchParams?.ctx.From).toBe("imessage:group:349");
    expect(dispatchParams?.ctx.ChatType).toBe("group");
    expect(dispatchParams?.ctx.SessionKey).toBe("agent:main:imessage:group:349");
    expect(dispatchParams?.ctx.To).not.toBe("imessage:+15550001111");
  });

  for (const { name, id, text, isFromMe } of [
    {
      name: "suppresses anchorless watch payloads when authoritative history is from-me (#104136)",
      id: 9501,
      text: "outgoing row with broken direction",
      isFromMe: true,
    },
  ]) {
    it(name, async () => {
      const runtime = { error: vi.fn(), exit: vi.fn(), log: vi.fn() };
      const { notification, history } = createAnchorlessDirectPair(id, text, isFromMe);

      await runMessageCase({
        requests: {
          "watch.subscribe": { subscription: 1 },
          "chats.list": { chats: [{ id: 42 }] },
          "messages.history": (params) => {
            expect(params?.chat_id).toBe(42);
            return { messages: [history] };
          },
        },
        message: notification,
        monitor: {
          imessage: { allowFrom: ["+15550000002"] },
          ...(isFromMe ? { runtime } : {}),
        },
      });

      if (isFromMe) {
        await vi.waitFor(() => {
          expect(runtime.error).toHaveBeenCalled();
        });
        expect(dispatchReplyWithBufferedBlockDispatcherMock).not.toHaveBeenCalled();
        expect(runtime.error.mock.calls.at(-1)?.[0]).toContain(
          "recovered authoritative row is from-me",
        );
      } else {
        await vi.waitFor(() => {
          expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
        });
        const dispatchParams = dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.at(0)?.[0];
        expect(dispatchParams?.ctx.To).toBe("chat_id:42");
        expect(dispatchParams?.ctx.To).not.toBe("imessage:+15550000001");
      }
    });
  }
  it.each([
    { name: "open DM", dmPolicy: "open", isGroup: false },
    { name: "configured-allowlist DM", dmPolicy: "allowlist", isGroup: false },
    { name: "group", dmPolicy: "pairing", isGroup: true },
  ])("does not read pairing state for a $name", async ({ dmPolicy, isGroup }) => {
    await runMessageCase({
      message: createInboundMessage({
        id: 9600,
        guid: `no-pairing-read-${dmPolicy}-${isGroup}`,
        text: "hello",
        is_group: isGroup,
      }),
      monitor: {
        imessage: {
          dmPolicy,
          allowFrom: [DEFAULT_SENDER],
          groupPolicy: "open",
          groups: { "*": { requireMention: false } },
        },
      },
    });
    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
    expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
  });

  it("reads current pairing state once per DM and observes the next owner write", async ({
    signal,
  }) => {
    const state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-imsg-pairing-freshness-",
    });
    openClawStates.push(state);
    const { addChannelAllowFromStoreEntry } =
      await import("openclaw/plugin-sdk/plugin-state-test-runtime");
    const { readChannelAllowFromStore } = await vi.importActual<
      typeof import("openclaw/plugin-sdk/conversation-runtime")
    >("openclaw/plugin-sdk/conversation-runtime");
    const addSender = (entry: string) =>
      addChannelAllowFromStoreEntry({
        channel: "imessage",
        accountId: "default",
        env: state.env,
        entry,
      });
    await addSender(DEFAULT_SENDER);
    readChannelAllowFromStoreMock.mockImplementation(() =>
      readChannelAllowFromStore("imessage", state.env, "default"),
    );
    const firstDispatch = createDeferred<void>();
    const secondDispatch = createDeferred<void>();
    for (const dispatched of [firstDispatch, secondDispatch]) {
      dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async () => {
        dispatched.resolve();
        return EMPTY_DISPATCH_RESULT;
      });
    }
    const nextSender = "+15550002222";
    await runMessageCase({
      onClose: async (notify) => {
        notify(createInboundMessage({ id: 9601, guid: "paired-first", text: "first" }));
        await withinTest(firstDispatch.promise, signal);
        await addSender(nextSender);
        notify(
          createInboundMessage({
            id: 9602,
            guid: "paired-after-write",
            sender: nextSender,
            text: "second",
          }),
        );
        await withinTest(secondDispatch.promise, signal);
      },
      monitor: { allowlist: false, imessage: { dmPolicy: "pairing", allowFrom: [] } },
    });
    expect(readChannelAllowFromStoreMock).toHaveBeenCalledTimes(2);
    expect(
      dispatchReplyWithBufferedBlockDispatcherMock.mock.calls.map(
        ([params]) => params.ctx.SenderId,
      ),
    ).toEqual([DEFAULT_SENDER, nextSender]);
  });

  it("updates only the matching quiet group row while a question waits", async ({ signal }) => {
    const row = createInboundMessage({ id: 11, guid: "quiet", text: "Thursday", is_group: false });
    const queued = createDeferred<ReplyDispatchParams>();
    dispatchReplyWithBufferedBlockDispatcherMock.mockImplementationOnce(async (params) => {
      queued.resolve(params);
      return EMPTY_DISPATCH_RESULT;
    });
    await runMessageCase({
      monitor: {
        imessage: { groupPolicy: "open", groups: { "123": { requireMention: true } } },
        messages: { groupChat: { mentionPatterns: ["@openclaw"] } },
      },
      onClose: async (notify) => {
        notify({ ...row, text: "Wednesday" });
        const early = { ...row, type: "edited", text: "Thursday" };
        notify(early);
        notify({ ...row, id: 12, guid: "question", text: "@openclaw when?" });
        const { ctx, replyOptions } = await withinTest(queued.promise, signal);
        const entries = ctx.InboundHistory ?? [];
        const read = replyOptions?.pendingGroupHistory?.retainQueuedRows?.(() => entries, signal);
        const edit = { ...row, type: "edited", text: "Friday" };
        notify({ ...edit, sender: "+15550002222" });
        expect(entries.map((entry) => read?.(entry) ?? entry.body)).toEqual(["Thursday"]);
        notify(edit);
        expect(entries.map((entry) => read?.(entry) ?? entry.body)).toEqual(["Friday"]);
      },
    });
    expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
  });

  it("does not stage local attachments for messages dropped by inbound policy", async () => {
    const stage = vi
      .spyOn(iMessageMediaStaging, "stageIMessageAttachments")
      .mockResolvedValue({ attachments: [], unavailableCount: 0 });
    await runMessageCase({
      message: {
        ...createInboundMessage({
          id: 1,
          guid: "dropped-media-policy-guid-1",
          chat_id: 123,
          is_group: true,
          text: "no mention here",
        }),
        attachments: [
          {
            original_path: "/Users/openclaw/Library/Messages/Attachments/AA/BB/photo.heic",
            mime_type: "image/heic",
            missing: false,
          },
        ],
      },
      monitor: {
        allowlist: false,
        imessage: {
          includeAttachments: true,
          attachmentRoots: ["/Users/*/Library/Messages/Attachments"],
          dmPolicy: "open",
          groupPolicy: "open",
          groups: { "*": { requireMention: true } },
        },
        messages: { groupChat: { mentionPatterns: ["@openclaw"] } },
      },
    });
    expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "admits an attachment-only message when the image is unavailable",
      attachments: [
        {
          original_path: "/Users/openclaw/Library/Messages/Attachments/missing.heic",
          mime_type: "image/heic",
          missing: true,
        },
      ],
      staged: {
        attachments: [{ contentType: "image/heic", kind: "image" as const }],
        unavailableCount: 1,
      },
      expectedBody: "[imessage attachment unavailable]",
      expectedMediaTypes: ["image/heic"],
      expectedMediaUrls: undefined,
    },
    {
      name: "uses the first materialized attachment type when earlier media is unavailable",
      attachments: [
        {
          original_path: "/Users/openclaw/Library/Messages/Attachments/missing.heic",
          mime_type: "image/heic",
          missing: true,
        },
        {
          original_path: "/Users/openclaw/Library/Messages/Attachments/report.pdf",
          mime_type: "application/pdf",
          missing: false,
        },
      ],
      staged: {
        attachments: [
          { contentType: "image/heic", kind: "image" as const },
          {
            path: "/Users/openclaw/Library/Messages/Attachments/report.pdf",
            contentType: "application/pdf",
            kind: "document" as const,
          },
        ],
        unavailableCount: 1,
      },
      expectedBody: "[imessage attachment unavailable]",
      expectedMediaTypes: ["image/heic", "application/pdf"],
      expectedMediaUrls: ["", "/Users/openclaw/Library/Messages/Attachments/report.pdf"],
    },
  ])(
    "$name",
    async ({ name, attachments, staged, expectedBody, expectedMediaTypes, expectedMediaUrls }) => {
      const stage = vi
        .spyOn(iMessageMediaStaging, "stageIMessageAttachments")
        .mockResolvedValue(staged);
      const runtime = { error: vi.fn(), exit: vi.fn(), log: vi.fn() };
      await runMessageCase({
        message: {
          ...createInboundMessage({
            id: 1,
            guid: name,
            chat_identifier: DEFAULT_SENDER,
            text: "",
          }),
          attachments,
        },
        monitor: {
          runtime,
          imessage: {
            includeAttachments: true,
            attachmentRoots: ["/Users/openclaw/Library/Messages/Attachments"],
            groupPolicy: "open",
          },
        },
      });
      expect(runtime.error).not.toHaveBeenCalled();
      expect(stage).toHaveBeenCalledTimes(1);
      expect(dispatchReplyWithBufferedBlockDispatcherMock).toHaveBeenCalledTimes(1);
      const ctx = dispatchReplyWithBufferedBlockDispatcherMock.mock.calls[0]?.[0].ctx;
      expect(ctx?.BodyForAgent).toBe(expectedBody);
      const media = ctx?.media;
      expect(media?.map((fact) => fact.contentType ?? fact.kind)).toEqual(expectedMediaTypes);
      expect(media?.map((fact) => fact.url)).toEqual(
        expectedMediaUrls?.map((url) => url || undefined) ?? media?.map(() => undefined),
      );
    },
  );
});
