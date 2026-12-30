import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  buildChannelInboundEventContext,
  buildMentionRegexes,
  matchesMentionPatterns,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import {
  createPluginRuntimeMock,
  createTestInboundDebounceFlush,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createRuntimeEnv as testRuntime } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { useIngressFixtureCleanup } from "../../../test-support/ingress-fixture-cleanup.test-support.js";
import { resolveMattermostAccount } from "./accounts.js";
import type { MattermostPost } from "./client.js";
import type { MattermostEventPayload } from "./monitor-websocket.js";
import { FakeWebSocket, mattermostPostEvent } from "./monitor-websocket.test-support.js";
import { registerMattermostIngressDebounceTests } from "./monitor.ingress-debounce.test-support.js";
import { monitorMattermostProvider } from "./monitor.js";
import { registerMattermostPreviewDeliveryTests } from "./monitor.preview-delivery.test-support.js";
import { registerMattermostPreviewPolicyTests } from "./monitor.preview-policy.test-support.js";
import type { HistoryEntry, OpenClawConfig, ReplyPayload } from "./runtime-api.js";

const mockState = vi.hoisted(() => ({
  abortController: undefined as AbortController | undefined,
  createReplyDispatcherWithTyping: vi.fn(),
  createMattermostClient: vi.fn(),
  createWebSocket: vi.fn(),
  createMattermostDraftStream: vi.fn(),
  deliveryPlanObserver: vi.fn(),
  dispatchInboundMessage: vi.fn(),
  enqueueSystemEvent: vi.fn(),
  fetchMattermostMe: vi.fn(),
  getGlobalHookRunner: vi.fn(),
  ingressQueue: undefined as unknown,
  progressDrafts: [] as Array<{ getSnapshot: () => { lines: readonly unknown[] } }>,
  registerMattermostMonitorSlashCommands: vi.fn(),
  registerPluginHttpRoute: vi.fn(),
  receiveMattermostEvent: vi.fn<(rawEvent: string) => Promise<void>>(),
  recordMattermostThreadParticipation: vi.fn(),
  resolveChannelInfo: vi.fn(),
  resolveMattermostMedia: vi.fn(),
  resolveUserInfo: vi.fn(),
  runtimeCore: undefined as unknown,
  sendMessageMattermost: vi.fn(),
  updateMattermostPost: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...actual,
    WebSocket: Object.assign(
      vi.fn(function (...args: ConstructorParameters<typeof actual.WebSocket>) {
        return mockState.createWebSocket(...args) ?? new actual.WebSocket(...args);
      }),
      actual.WebSocket,
    ),
  };
});

vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/plugin-runtime")>()),
  getGlobalHookRunner: mockState.getGlobalHookRunner,
}));

vi.mock("openclaw/plugin-sdk/channel-outbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-outbound")>();
  return {
    ...actual,
    createChannelProgressDraftCompositor: (
      ...args: Parameters<typeof actual.createChannelProgressDraftCompositor>
    ) => {
      const draft = actual.createChannelProgressDraftCompositor(...args);
      mockState.progressDrafts.push(draft);
      return draft;
    },
  };
});

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createMattermostClient: mockState.createMattermostClient,
  fetchMattermostMe: mockState.fetchMattermostMe,
  normalizeMattermostBaseUrl: (value: string | undefined) => value?.trim() ?? "",
  updateMattermostPost: mockState.updateMattermostPost,
}));

vi.mock("./draft-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./draft-stream.js")>()),
  createMattermostDraftStream: mockState.createMattermostDraftStream,
}));

vi.mock("./monitor-resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-resources.js")>()),
  createMattermostMonitorResources: () => ({
    resolveMattermostMedia: mockState.resolveMattermostMedia,
    sendTypingIndicator: vi.fn(async () => {}),
    resolveChannelInfo: mockState.resolveChannelInfo,
    resolveUserInfo: mockState.resolveUserInfo,
    updateModelPickerPost: vi.fn(async () => {}),
  }),
}));

vi.mock("./monitor-ingress.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./monitor-ingress.js")>();
  return {
    ...actual,
    createMattermostIngressMonitor: (
      options: Parameters<typeof actual.createMattermostIngressMonitor>[0],
    ) => {
      const monitor = mockState.ingressQueue
        ? actual.createMattermostIngressMonitor({
            ...options,
            queue: mockState.ingressQueue as NonNullable<typeof options.queue>,
            pollIntervalMs: 60_000,
          })
        : {
            receive: async (rawEvent: string) => {
              const payload = JSON.parse(rawEvent) as MattermostEventPayload;
              const post =
                typeof payload.data?.post === "string"
                  ? (JSON.parse(payload.data.post) as MattermostPost)
                  : (payload.data?.post as MattermostPost | undefined);
              if (payload.event !== "posted" || !post) {
                return;
              }
              const senderId = post.user_id?.trim();
              if (!senderId) {
                throw new Error("Mattermost posted event is missing post.user_id");
              }
              await options.dispatch({ ...post, user_id: senderId }, payload, {
                abortSignal: new AbortController().signal,
                onAdopted: async () => {},
                onDeferred: () => {},
                onAdoptionFinalizing: () => {},
                onAbandoned: async () => {},
              });
            },
            stop: async () => {},
            waitForIdle: async () => {},
          };
      return {
        ...monitor,
        receive: mockState.receiveMattermostEvent.mockImplementation(monitor.receive),
      };
    },
  };
});

vi.mock("./monitor-slash.js", () => ({
  registerMattermostMonitorSlashCommands: mockState.registerMattermostMonitorSlashCommands,
}));

vi.mock("./thread-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./thread-participation.js")>()),
  recordMattermostThreadParticipation: mockState.recordMattermostThreadParticipation,
}));

vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  createChannelPairingController: vi.fn(() => ({
    readStoreForDmPolicy: vi.fn(async () => []),
    upsertPairingRequest: vi.fn(async () => ({ code: "123456", created: true })),
  })),
  createChannelMessageReplyPipeline: vi.fn((params: { cfg: OpenClawConfig }) => ({
    onModelSelected: vi.fn(),
    typingCallbacks: {},
    resolveResponsePrefix: () => params.cfg.channels?.mattermost?.responsePrefix,
  })),
  registerPluginHttpRoute: mockState.registerPluginHttpRoute,
  resolveChannelMediaMaxBytes: vi.fn(() => 8 * 1024 * 1024),
  warnMissingProviderGroupPolicyFallbackOnce: vi.fn(),
}));

vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  sendMessageMattermost: mockState.sendMessageMattermost,
}));

function installRuntime(
  cfg: OpenClawConfig,
  routeOverride?: {
    accountId?: string;
    agentId?: string;
    lastRoutePolicy?: "main" | "session";
    mainSessionKey?: string;
    sessionKey?: string;
  },
  overrides: {
    inboundDebounceMs?: number;
    resolveInboundDebounceMs?: typeof resolveInboundDebounceMs;
    isControlCommandMessage?: (text?: string) => boolean;
    shouldHandleTextCommands?: () => boolean;
    createInboundDebouncer?: typeof createInboundDebouncer;
    verboseDebug?: (message: string) => void;
    chunkMarkdownTextWithMode?: PluginRuntime["channel"]["text"]["chunkMarkdownTextWithMode"];
    chunkMode?: "length" | "newline";
    textChunkLimit?: number;
  } = {},
) {
  type ReplyDispatcherOptions = {
    deliver: (payload: ReplyPayload, info: { kind: "tool" | "block" | "final" }) => Promise<void>;
  };
  mockState.createReplyDispatcherWithTyping.mockImplementation(
    (options: ReplyDispatcherOptions) => ({
      dispatcher: {},
      replyOptions: {},
      markDispatchIdle: vi.fn(),
      markRunComplete: vi.fn(),
      options,
    }),
  );
  type RecordInboundSessionInput = Parameters<
    PluginRuntime["channel"]["session"]["recordInboundSession"]
  >[0];
  const recordInboundSession = vi.fn(async (_params: RecordInboundSessionInput) => {});
  const run = vi.fn(
    async (params: {
      raw: unknown;
      adapter: {
        ingest: (raw: unknown) => unknown;
        resolveTurn: (
          input: unknown,
          eventClass: { kind: "message"; canStartAgentTurn: true },
          preflight: Record<string, never>,
        ) => ChannelInboundTurnPlan;
      };
    }) => {
      const input = params.adapter.ingest(params.raw);
      const turn = params.adapter.resolveTurn(
        input,
        { kind: "message", canStartAgentTurn: true },
        {},
      );
      mockState.deliveryPlanObserver(turn.delivery.observeMessageSent);
      await recordInboundSession({
        storePath: "/tmp/openclaw-test-sessions.json",
        sessionKey: turn.ctxPayload.SessionKey ?? turn.route.sessionKey,
        ctx: turn.ctxPayload,
        groupResolution: turn.record?.groupResolution,
        createIfMissing: turn.record?.createIfMissing,
        updateLastRoute: turn.record?.updateLastRoute,
        onRecordError: turn.record?.onRecordError ?? (() => undefined),
      });
      const prepared = mockState.createReplyDispatcherWithTyping({
        ...turn.dispatcherOptions,
        deliver: turn.delivery.deliver,
        onError: turn.delivery.onError,
      });
      const dispatchResult = await mockState.dispatchInboundMessage({
        ctx: turn.ctxPayload,
        cfg: turn.cfg,
        dispatcher: prepared.dispatcher,
        replyOptions: { ...prepared.replyOptions, ...turn.replyOptions },
        onSettled: turn.dispatcherOptions?.onSettled,
      });
      return {
        admission: { kind: "dispatch" as const },
        dispatched: true,
        ctxPayload: turn.ctxPayload,
        routeSessionKey: turn.route.sessionKey,
        dispatchResult,
      };
    },
  );
  return (mockState.runtimeCore = {
    config: { current: () => cfg },
    logging: {
      shouldLogVerbose: () => Boolean(overrides.verboseDebug),
      getChildLogger: () => ({
        debug: overrides.verboseDebug ?? vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    },
    system: { enqueueSystemEvent: mockState.enqueueSystemEvent },
    channel: {
      activity: { record: vi.fn() },
      commands: {
        isControlCommandMessage: overrides.isControlCommandMessage ?? (() => false),
        shouldHandleTextCommands: overrides.shouldHandleTextCommands ?? (() => false),
      },
      debounce: {
        resolveInboundDebounceMs:
          overrides.resolveInboundDebounceMs ?? (() => overrides.inboundDebounceMs ?? 0),
        createInboundDebouncer:
          overrides.createInboundDebouncer ??
          (<T>(params: {
            onFlush: (
              entries: T[],
              createFlush: typeof createTestInboundDebounceFlush,
            ) => { completion: Promise<void> };
          }) => ({
            enqueue: async (entry: T) => {
              await params.onFlush([entry], createTestInboundDebounceFlush).completion;
            },
            flushKey: async () => {},
            cancelKey: () => false,
            drain: async () => {},
          })),
      },
      groups: {
        resolveRequireMention: (params: { requireMentionOverride?: boolean }) =>
          params.requireMentionOverride ?? false,
      },
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
      },
      pairing: { buildPairingReply: () => "pairing required" },
      reply: { settleReplyDispatcher: vi.fn(async ({ onSettled }) => onSettled?.()) },
      routing: {
        resolveAgentRoute: () => ({
          accountId: routeOverride?.accountId ?? "default",
          agentId: routeOverride?.agentId ?? "main",
          lastRoutePolicy: routeOverride?.lastRoutePolicy ?? "main",
          mainSessionKey: routeOverride?.mainSessionKey ?? "mattermost:default:channel:chan-1",
          sessionKey: routeOverride?.sessionKey ?? "mattermost:default:channel:chan-1",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-test-sessions.json",
        recordInboundSession,
      },
      inbound: {
        buildContext: buildChannelInboundEventContext,
        ingress: createPluginRuntimeMock().channel.inbound.ingress,
        run,
      },
      text: {
        chunkMarkdownTextWithMode:
          overrides.chunkMarkdownTextWithMode ?? ((text: string) => [text]),
        convertMarkdownTables: (text: string) => text,
        resolveChunkMode: () => overrides.chunkMode ?? "length",
        resolveMarkdownTableMode: () => "off",
        resolveTextChunkLimit: () => overrides.textChunkLimit ?? 4000,
      },
    },
  });
}

const testConfig: OpenClawConfig = {
  channels: {
    mattermost: {
      enabled: true,
      baseUrl: "https://mattermost.example.com",
      botToken: "bot-token",
      chatmode: "onmessage",
      dmPolicy: "open",
      groupPolicy: "open",
    },
  },
};
const botUser = { id: "bot-user", username: "openclaw", update_at: 1 };
const publicChannel = {
  id: "chan-1",
  name: "town-square",
  display_name: "Town Square",
  team_id: "team-1",
  type: "O",
};

function mattermostConfig(
  mattermost: Partial<NonNullable<NonNullable<OpenClawConfig["channels"]>["mattermost"]>>,
  config: OpenClawConfig = {},
): OpenClawConfig {
  return {
    ...config,
    channels: {
      ...config.channels,
      mattermost: { ...testConfig.channels?.mattermost, ...mattermost },
    },
  };
}

vi.mock("../runtime.js", () => ({
  getMattermostRuntime: () => mockState.runtimeCore,
  getOptionalMattermostRuntime: () => mockState.runtimeCore,
}));

function startTestMonitor(config: OpenClawConfig = testConfig) {
  const socket = new FakeWebSocket();
  const abortController = new AbortController();
  mockState.createWebSocket.mockReturnValue(socket);
  const monitor = monitorMattermostProvider({
    config,
    runtime: testRuntime(),
    abortSignal: abortController.signal,
  });
  let stopped = false;
  return {
    socket,
    abortController,
    monitor,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      abortController.abort();
      socket.emit("close", 1000, Buffer.alloc(0));
      await monitor;
    },
  };
}

type IngressFixturePayload = { version: 1; receivedAt: number; rawEvent: string };

async function withIngressQueue(
  run: (fixture: {
    stateDir: string;
    queue: ReturnType<typeof createChannelIngressQueueForTests<IngressFixturePayload>>;
    startProvider: () => Promise<ReturnType<typeof startTestMonitor>>;
  }) => Promise<void>,
) {
  const stateDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mattermost-abandon-")),
  );
  const activeProviders: Array<ReturnType<typeof startTestMonitor>> = [];
  const errors: unknown[] = [];
  vi.useFakeTimers();
  try {
    const queue = createChannelIngressQueueForTests<IngressFixturePayload>({
      channelId: "mattermost",
      accountId: "default",
      stateDir,
    });
    mockState.ingressQueue = queue;
    installRuntime(testConfig, undefined, {
      inboundDebounceMs: 0,
      createInboundDebouncer,
    });
    const startProvider = async () => {
      const provider = startTestMonitor();
      activeProviders.push(provider);
      void provider.monitor.catch(() => {});
      const { socket } = provider;
      for (let tick = 0; tick < 20 && socket.listenerCount("open") === 0; tick += 1) {
        await Promise.resolve();
      }
      expect(socket.listenerCount("open")).toBeGreaterThan(0);
      socket.emit("open");
      return provider;
    };
    await run({ stateDir, queue, startProvider });
  } catch (error) {
    errors.push(error);
  }
  const stopped = await Promise.allSettled(activeProviders.map((provider) => provider.stop()));
  errors.push(
    ...stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
  );
  mockState.ingressQueue = undefined;
  try {
    // Provider shutdown does not join the database resources that own this directory.
    await sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
      path.join(stateDir, "state", "openclaw.sqlite"),
    );
    await fs.rm(stateDir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  } finally {
    vi.useRealTimers();
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Mattermost retry fixture cleanup failed.");
  }
}

async function openMonitor(config: OpenClawConfig = testConfig) {
  const provider = startTestMonitor(config);
  await vi.waitFor(() => expect(provider.socket.listenerCount("open")).toBeGreaterThan(0));
  provider.socket.emit("open");
  return provider;
}

async function emitMattermostChannelPost(
  socket: FakeWebSocket,
  post: Parameters<typeof mattermostPostEvent>[0],
) {
  await socket.emitMessage(mattermostPostEvent(post));
  await mockState.receiveMattermostEvent.mock.results.at(-1)?.value;
}

async function receivePost(
  post: Parameters<typeof emitMattermostChannelPost>[1],
  config: OpenClawConfig = testConfig,
): Promise<ChannelInboundTurnPlan["ctxPayload"] | undefined> {
  const { socket, abortController, stop } = await openMonitor(config);
  mockState.abortController = abortController;
  try {
    await emitMattermostChannelPost(socket, post);
  } finally {
    await stop();
  }
  return mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
}

describe("mattermost inbound user posts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.createWebSocket.mockReset();
    mockState.abortController = undefined;
    mockState.ingressQueue = undefined;
    mockState.progressDrafts.length = 0;
    mockState.getGlobalHookRunner.mockReturnValue(null);
    installRuntime(testConfig);
    mockState.createMattermostClient.mockImplementation(
      ({ baseUrl, botToken }: { baseUrl: string; botToken: string }) => ({
        baseUrl,
        token: botToken,
      }),
    );
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    });
    mockState.fetchMattermostMe.mockResolvedValue(botUser);
    mockState.registerMattermostMonitorSlashCommands.mockResolvedValue(undefined);
    mockState.registerPluginHttpRoute.mockReturnValue(vi.fn());
    mockState.resolveChannelInfo.mockResolvedValue(publicChannel);
    mockState.resolveMattermostMedia.mockResolvedValue([]);
    mockState.resolveUserInfo.mockResolvedValue({ id: "user-1", username: "alice" });
    mockState.sendMessageMattermost.mockResolvedValue({});
    mockState.dispatchInboundMessage.mockImplementation(async () => {
      mockState.abortController?.abort();
    });
  });

  it("applies DM isolation and agent bindings without reconnecting", async () => {
    onTestFinished(clearRuntimeConfigSnapshot);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("MATTERMOST_URL", undefined);
    vi.stubEnv("MATTERMOST_BOT_TOKEN", undefined);
    const config = mattermostConfig(
      {
        allowFrom: ["*"],
        chatmode: undefined,
        requireMention: true,
        groupPolicy: "allowlist",
        groupAllowFrom: ["bob"],
        streaming: { mode: "off" },
        network: { dangerouslyAllowPrivateNetwork: true },
        baseUrl: undefined,
        botToken: undefined,
        accounts: {
          Default: { baseUrl: "https://configured.example.test", botToken: "configured-token" },
        },
      },
      {
        agents: { ownership: "explicit", entries: { main: {} } },
        bindings: [{ agentId: "main", match: { channel: "mattermost" } }],
      },
    );
    const core = installRuntime(config);
    Object.assign(core.channel.routing, { resolveAgentRoute });
    Object.assign(core.channel.mentions, { buildMentionRegexes, matchesMentionPatterns });
    mockState.resolveChannelInfo.mockResolvedValue({ id: "chan-1", type: "D" });
    const receivingClient = { baseUrl: "https://receiving.example.test", token: "receiving-token" };
    mockState.createMattermostClient.mockReturnValue(receivingClient);
    setRuntimeConfigSnapshot(config, config);
    const authStarted = createDeferred<void>();
    const authenticated = createDeferred<typeof botUser>();
    mockState.fetchMattermostMe.mockImplementationOnce(() => {
      authStarted.resolve();
      return authenticated.promise;
    });
    const starting = openMonitor(config);
    await authStarted.promise;
    const duringStartup: OpenClawConfig = { ...config, session: { dmScope: "main" } };
    setRuntimeConfigSnapshot(duringStartup, duringStartup);
    authenticated.resolve(botUser);
    const provider = await starting;
    let sequence = 0;
    const send = (senderId: string, message = "hello") =>
      emitMattermostChannelPost(provider.socket, {
        id: `post-${++sequence}`,
        senderId,
        message,
      });
    try {
      await send("alice");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledOnce();
      const isolated: OpenClawConfig = {
        ...config,
        session: { dmScope: "per-channel-peer" },
      };
      setRuntimeConfigSnapshot(isolated, isolated);
      await send("alice");
      await send("bob");
      const rebound: OpenClawConfig = {
        ...isolated,
        agents: {
          ownership: "explicit",
          entries: {
            main: {},
            helper: { groupChat: { mentionPatterns: ["@helper"] } },
          },
        },
        bindings: [{ agentId: "helper", match: { channel: "mattermost" } }],
        channels: {
          mattermost: {
            ...isolated.channels?.mattermost,
            requireMention: false,
            groupPolicy: "open",
            groupAllowFrom: ["*"],
          },
        },
      };
      const lookupStarted = createDeferred<void>();
      const lookup = createDeferred<{ id: string; type: string }>();
      mockState.resolveChannelInfo.mockImplementationOnce(() => {
        lookupStarted.resolve();
        return lookup.promise;
      });
      const inFlight = send("bob");
      await lookupStarted.promise;
      setRuntimeConfigSnapshot(rebound, rebound);
      lookup.resolve({ id: "chan-1", type: "D" });
      await inFlight;
      await send("bob");
      expect(
        mockState.dispatchInboundMessage.mock.calls.map(([{ ctx }]) => ctx.SessionKey),
      ).toEqual([
        "agent:main:main",
        "agent:main:mattermost:direct:alice",
        "agent:main:mattermost:direct:bob",
        "agent:main:mattermost:direct:bob",
        "agent:helper:mattermost:direct:bob",
      ]);
      mockState.resolveChannelInfo.mockResolvedValue(publicChannel);
      await send("bob", "status");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(5);
      await send("bob", "@helper status");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(6);
      expect(mockState.dispatchInboundMessage.mock.calls.at(-1)![0].ctx).toMatchObject({
        SessionKey: "agent:helper:mattermost:channel:chan-1",
        ChatType: "channel",
        SenderId: "bob",
        BodyForAgent: "@helper status",
        WasMentioned: true,
      });
      await send("mallory", "@helper status");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(6);
      mockState.resolveChannelInfo.mockResolvedValue({ id: "chan-1", type: "D" });
      const replacement: OpenClawConfig = {
        ...rebound,
        channels: {
          mattermost: {
            ...rebound.channels?.mattermost,
            defaultAccount: "other",
            textChunkLimit: 3210,
            network: { dangerouslyAllowPrivateNetwork: false },
            accounts: {
              Default: {
                baseUrl: "https://replacement.example.test",
                botToken: "replacement-token",
              },
              other: { baseUrl: "https://other.example.test", botToken: "other-token" },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(replacement, replacement);
      mockState.dispatchInboundMessage.mockImplementationOnce(async () => {
        const { options } = mockState.createReplyDispatcherWithTyping.mock.results.at(-1)!.value;
        await options.deliver({ text: "Account-bound reply" }, { kind: "final" });
      });
      await send("bob");
      const eventCfg = mockState.dispatchInboundMessage.mock.calls.at(-1)![0].cfg;
      expect(eventCfg.session).toBe(replacement.session);
      expect(eventCfg.bindings).toBe(replacement.bindings);
      expect(eventCfg.channels.mattermost.defaultAccount).toBe("other");
      expect(Object.keys(eventCfg.channels.mattermost.accounts).toSorted()).toEqual([
        "Default",
        "other",
      ]);
      expect(eventCfg.channels.mattermost.accounts.other).toBe(
        replacement.channels?.mattermost?.accounts?.other,
      );
      expect(resolveMattermostAccount({ cfg: eventCfg, accountId: "default" })).toMatchObject({
        baseUrl: "https://receiving.example.test",
        botToken: "receiving-token",
        config: {
          textChunkLimit: 3210,
          network: { dangerouslyAllowPrivateNetwork: true },
        },
      });
      expect(mockState.sendMessageMattermost).toHaveBeenLastCalledWith(
        "channel:chan-1",
        "Account-bound reply",
        expect.objectContaining({ cfg: eventCfg }),
      );
      expect(replacement.channels?.mattermost?.accounts?.Default?.baseUrl).toBe(
        "https://replacement.example.test",
      );
      const beforeEnv = mockState.dispatchInboundMessage.mock.calls.length;
      const envOnly: OpenClawConfig = { ...replacement, channels: undefined };
      vi.stubEnv("MATTERMOST_URL", "https://environment.example.test");
      vi.stubEnv("MATTERMOST_BOT_TOKEN", "environment-token");
      setRuntimeConfigSnapshot(envOnly, envOnly);
      await send("bob");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(beforeEnv + 1);
      expect(
        resolveMattermostAccount({
          cfg: mockState.dispatchInboundMessage.mock.calls.at(-1)![0].cfg,
          accountId: "default",
        }),
      ).toMatchObject({
        baseUrl: "https://receiving.example.test",
        botToken: "receiving-token",
        config: { network: { dangerouslyAllowPrivateNetwork: true } },
      });
      const dispatchCount = mockState.dispatchInboundMessage.mock.calls.length;
      const disabledEnv = { ...envOnly, channels: { mattermost: { enabled: false } } };
      setRuntimeConfigSnapshot(disabledEnv, disabledEnv);
      await send("bob");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(dispatchCount);
      vi.stubEnv("MATTERMOST_URL", undefined);
      vi.stubEnv("MATTERMOST_BOT_TOKEN", undefined);
      setRuntimeConfigSnapshot(envOnly, envOnly);
      await send("bob");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(dispatchCount);
      for (const mattermost of [
        { ...replacement.channels?.mattermost, accounts: { Default: { enabled: false } } },
        { accounts: {} },
        { accounts: { other: { baseUrl: "https://other.example.test", botToken: "other-token" } } },
      ] as const) {
        const unavailable = { ...replacement, channels: { mattermost } };
        setRuntimeConfigSnapshot(unavailable, unavailable);
        await send("bob");
        expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(dispatchCount);
      }
      expect(mockState.createWebSocket).toHaveBeenCalledTimes(1);
    } finally {
      await provider.stop();
      clearRuntimeConfigSnapshot();
    }
  });

  registerMattermostIngressDebounceTests({
    testConfig,
    createRuntimeCore: installRuntime,
    mockState,
    startTransport: (config, abort, ready) => {
      const socket = new FakeWebSocket();
      const socketFactory = vi.fn(() => {
        ready();
        return socket;
      });
      mockState.createWebSocket.mockImplementation(socketFactory);
      const monitor = monitorMattermostProvider({
        config,
        runtime: testRuntime(),
        abortSignal: abort.signal,
      });
      return {
        monitor,
        open: () => {
          socket.emit("open");
        },
        close: () => {
          socket.emit("close", 1000, Buffer.alloc(0));
        },
        connectionCount: () => socketFactory.mock.calls.length,
        post: (post) => emitMattermostChannelPost(socket, post),
      };
    },
  });

  it("accounts for abandoned dispatches and honors retry backoff after restart", async () => {
    await withIngressQueue(async ({ queue, startProvider }) => {
      const now = Date.UTC(2026, 0, 2);
      vi.setSystemTime(now);
      mockState.dispatchInboundMessage.mockRejectedValue(
        new Error("Mattermost dispatch failed before adoption"),
      );
      const pendingAttempt = async (attempts: number) => {
        let observed: Awaited<ReturnType<typeof queue.listPending>>[number] | undefined;
        await vi.waitFor(async () => {
          const pending = await queue.listPending({ limit: "all" });
          expect(pending).toEqual([
            expect.objectContaining({
              id: "post-abandon-retry",
              attempts,
              lastAttemptAt: expect.any(Number),
              lastError: "Mattermost dispatch failed before adoption",
            }),
          ]);
          observed = pending[0];
        });
        const lastAttemptAt = observed?.lastAttemptAt;
        if (lastAttemptAt === undefined) {
          throw new Error(`Missing Mattermost retry timestamp for attempt ${attempts}`);
        }
        return { ...observed, lastAttemptAt };
      };

      const attemptAfterRestart = async (dispatches: number, attempts?: number) => {
        const provider = await startProvider();
        await emitMattermostChannelPost(provider.socket, {
          id: "post-abandon-retry",
          message: "retry me",
        });
        const pending = attempts === undefined ? undefined : await pendingAttempt(attempts);
        if (attempts === undefined) {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(dispatches);
        await provider.stop();
        return pending?.lastAttemptAt;
      };
      const firstAttempt = await attemptAfterRestart(1, 1);
      if (firstAttempt === undefined) {
        throw new Error("Expected first attempt timestamp");
      }
      vi.setSystemTime(firstAttempt + 999);
      await attemptAfterRestart(1);
      vi.setSystemTime(firstAttempt + 1_001);
      await attemptAfterRestart(2, 2);
    });
  });

  it("publishes recovering while API authentication retries, including 401", async () => {
    const abortController = new AbortController();
    const statusSink = vi.fn();
    mockState.fetchMattermostMe.mockRejectedValue(new Error("HTTP 401 Unauthorized"));

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      statusSink,
    });

    await vi.waitFor(() => {
      expect(statusSink).toHaveBeenCalledWith({
        connected: false,
        lifecycle: "recovering",
        lastError: "Error: HTTP 401 Unauthorized",
      });
    });
    abortController.abort();
    await monitor;
  });

  it("does not open a websocket after slash startup fails", async () => {
    const unregisterInteractions = vi.fn();
    const statusSink = vi.fn();
    const webSocketFactory = mockState.createWebSocket.mockImplementation(
      () => new FakeWebSocket(),
    );
    const failure = new Error("Mattermost slash setup failed");
    mockState.registerPluginHttpRoute.mockReturnValueOnce(unregisterInteractions);
    mockState.registerMattermostMonitorSlashCommands.mockRejectedValueOnce(failure);
    await expect(
      monitorMattermostProvider({
        config: testConfig,
        runtime: testRuntime(),
        abortSignal: new AbortController().signal,
        statusSink,
      }),
    ).rejects.toThrow(failure.message);
    expect(unregisterInteractions).toHaveBeenCalledOnce();
    expect(webSocketFactory).not.toHaveBeenCalled();
    expect(statusSink).not.toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" }));
  });

  it("dispatches ordered attachments without logging inbound content", async () => {
    const verboseDebug = vi.fn();
    installRuntime(testConfig, undefined, { verboseDebug });
    const message = `${"a".repeat(199)}😀tail`;
    const expectedBody = `${message}\n\n[mattermost attachment unavailable] "quarterly report.pdf"`;
    const media = [
      { contentType: "application/pdf", fileName: "quarterly report.pdf", kind: "document" },
      { path: "/tmp/mattermost-attachment.png", contentType: "image/png", kind: "image" },
    ];
    mockState.resolveMattermostMedia.mockResolvedValueOnce(media);
    const ctx = await receivePost({
      id: "post-regular",
      message,
      fileIds: ["file-1", "image-1"],
    });
    expect(mockState.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(mockState.deliveryPlanObserver).toHaveBeenCalledExactlyOnceWith(true);
    expect(ctx).toMatchObject({
      BodyForAgent: expectedBody,
      ConversationLabel: "Town Square id:chan-1",
      MessageSid: "post-regular",
      ConversationRouteContextObserved: true,
      ConversationRoutePeerId: "chan-1",
      GroupSpace: "team-1",
      GroupSubject: "Town Square",
      NativeChannelId: "chan-1",
      InboundAccessAuthorized: true,
      OriginatingChannel: "mattermost",
      Provider: "mattermost",
    });
    expect(ctx?.GroupChannel).toBeUndefined();
    expect(ctx?.media).toEqual(media.map((attachment) => expect.objectContaining(attachment)));
    expect(ctx?.media?.[0]?.path).toBeUndefined();
    expect(ctx?.media?.[0]?.url).toBeUndefined();
    const diagnostics = verboseDebug.mock.calls.flat().join("\n");
    expect(diagnostics).not.toContain("a".repeat(199));
    expect(diagnostics).toContain(`id=post-regular len=${expectedBody.length}`);
  });

  it("uses the channel name for the session title when the display name is empty", async () => {
    mockState.resolveChannelInfo.mockResolvedValue({ ...publicChannel, display_name: "" });
    const ctx = await receivePost({
      id: "post-without-display-name",
      message: "hello",
      includeChannelLabels: false,
    });

    expect(ctx).toMatchObject({ GroupSubject: "town-square", ConversationRoutePeerId: "chan-1" });
  });

  it.each([
    { name: "default visibility", contextVisibility: undefined, expectedHistory: true },
    { name: "allowlist visibility", contextVisibility: "allowlist", expectedHistory: false },
  ] as const)(
    "preserves denied history policy over authenticated Mattermost HTTP and WebSocket with $name",
    async ({ contextVisibility, expectedHistory }) => {
      onTestFinished(clearRuntimeConfigSnapshot);
      const token = "mattermost-loopback-proof-token";
      const requests: Array<{ path: string; authorization?: string }> = [];
      const server = createServer((request, response) => {
        requests.push({
          path: request.url ?? "",
          authorization: request.headers.authorization,
        });
        response.setHeader("content-type", "application/json");
        if (request.headers.authorization !== `Bearer ${token}`) {
          response.writeHead(401);
          response.end(JSON.stringify({ message: "unauthorized" }));
          return;
        }
        if (request.url === "/api/v4/users/me") {
          response.end(JSON.stringify(botUser));
          return;
        }
        if (request.url === "/api/v4/channels/chan-1") {
          response.end(JSON.stringify(publicChannel));
          return;
        }
        response.writeHead(404);
        response.end(JSON.stringify({ message: "unknown loopback endpoint" }));
      });
      const websocket = new WebSocketServer({ server, path: "/api/v4/websocket" });
      const port = await listenOnLoopback(server);

      const abortController = new AbortController();
      mockState.abortController = abortController;
      const verboseDebug = vi.fn();
      const baseUrl = `http://127.0.0.1:${port}`;
      const config = mattermostConfig(
        {
          baseUrl,
          botToken: token,
          groupPolicy: "allowlist",
          groupAllowFrom: ["accessGroup:operators"],
          network: { dangerouslyAllowPrivateNetwork: true },
        },
        {
          agents: { defaults: { userTimezone: "Asia/Jakarta" } },
          accessGroups: {
            operators: { type: "message.senders", members: { mattermost: ["allowed-user"] } },
          },
          messages: { groupChat: { historyLimit: 2 } },
          channels: contextVisibility ? { defaults: { contextVisibility } } : {},
        },
      );
      const isControlCommandMessage = vi.fn((text?: string) => text?.trim() === "/reset");
      const runtimeCore = installRuntime(config, undefined, {
        verboseDebug,
        isControlCommandMessage,
        shouldHandleTextCommands: () => true,
      });
      const actualClient = await vi.importActual<typeof import("./client.js")>("./client.js");
      mockState.createMattermostClient.mockImplementation(actualClient.createMattermostClient);
      mockState.fetchMattermostMe.mockImplementation(actualClient.fetchMattermostMe);
      mockState.resolveChannelInfo.mockImplementation(async (channelId: string) => {
        const client = mockState.createMattermostClient.mock.results.at(-1)?.value;
        if (!client) {
          throw new Error("expected the production Mattermost HTTP client");
        }
        return await actualClient.fetchMattermostChannel(client, channelId);
      });

      setRuntimeConfigSnapshot(config, config);
      const connection = once(websocket, "connection");
      let monitor: Promise<void> | undefined;
      try {
        monitor = monitorMattermostProvider({
          config,
          runtime: testRuntime(),
          abortSignal: abortController.signal,
        });
        const [socket] = await connection;
        const [rawAuthentication] = await once(socket, "message");
        expect(JSON.parse(String(rawAuthentication))).toMatchObject({
          action: "authentication_challenge",
          data: { token },
        });

        const sendPost = (post: Parameters<typeof mattermostPostEvent>[0]) => {
          socket.send(JSON.stringify(mattermostPostEvent(post)));
        };

        for (const [index, message] of [
          "/reset",
          "@openclaw denied second",
          "@openclaw denied third",
        ].entries()) {
          if (index === 1) {
            const current: OpenClawConfig = {
              ...config,
              accessGroups: {
                operators: { type: "message.senders", members: { mattermost: ["denied-user"] } },
              },
              channels: {
                ...config.channels,
                mattermost: {
                  ...config.channels?.mattermost,
                  groupPolicy: "disabled",
                  contextVisibility: expectedHistory ? "allowlist" : "all",
                },
              },
            };
            setRuntimeConfigSnapshot(current, current);
          }
          sendPost({
            id: `loopback-denied-${index}`,
            message,
            senderId: "denied-user",
          });
          await vi.waitFor(() => {
            const drops = verboseDebug.mock.calls.filter(([line]) =>
              String(line).includes("drop group sender=denied-user"),
            );
            expect(drops.length + mockState.dispatchInboundMessage.mock.calls.length).toBe(
              index + 1,
            );
          });
          expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
          expect(
            verboseDebug.mock.calls.filter(([line]) =>
              String(line).includes("drop group sender=denied-user"),
            ),
          ).toHaveLength(index + 1);
          expect(runtimeCore.channel.session.recordInboundSession).not.toHaveBeenCalled();
          expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
          expect(mockState.createReplyDispatcherWithTyping).not.toHaveBeenCalled();
        }

        sendPost({
          id: "loopback-allowed",
          message: "summarize the conversation",
          senderId: "allowed-user",
          createAt: 1_714_003_600_000,
        });
        await vi.waitFor(() => {
          expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
        });

        const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
        expect(ctx?.SenderId).toBe("allowed-user");
        expect(ctx?.BodyForAgent).toBe("summarize the conversation");
        expect(ctx?.InboundHistory?.map((entry: { body: string }) => entry.body) ?? []).toEqual(
          expectedHistory ? ["@openclaw denied second", "@openclaw denied third"] : [],
        );
        expect(isControlCommandMessage).toHaveBeenCalledWith("/reset", config);
        expect(ctx?.CommandSource).toBeUndefined();
        expect(ctx?.Body).not.toContain("/reset");
        expect(ctx?.Body).toContain("Thu 2024-04-25 07:06:40");
        if (expectedHistory) {
          expect(ctx?.Body).toContain("Thu 2024-04-25 06:06:40");
          expect(ctx?.Body).toContain("denied second");
          expect(ctx?.Body).toContain("denied third");
        } else {
          expect(ctx?.Body).not.toContain("denied second");
          expect(ctx?.Body).not.toContain("denied third");
        }
        expect(requests.length).toBeGreaterThanOrEqual(4);
        expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
        expect(requests.some((request) => request.path === "/api/v4/users/me")).toBe(true);
        expect(requests.some((request) => request.path === "/api/v4/channels/chan-1")).toBe(true);
      } finally {
        abortController.abort();
        for (const client of websocket.clients) {
          client.terminate();
        }
        if (monitor) {
          await monitor;
        }
        await new Promise<void>((resolve, reject) => {
          websocket.close((error) => (error ? reject(error) : resolve()));
        });
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it("dispatches a bare bot mention as a wake event", async () => {
    const ctx = await receivePost({ id: "post-bare-mention", message: "@openclaw" });
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(ctx).toMatchObject({
      BodyForAgent: "@openclaw",
      MessageSid: "post-bare-mention",
      OriginatingChannel: "mattermost",
      Provider: "mattermost",
    });
  });

  it("routes a mention-prefixed text command without debouncing", async () => {
    const config = mattermostConfig(
      { chatmode: "oncall", groupAllowFrom: ["user-1"] },
      { messages: { inbound: { debounceMs: 60_000 } } },
    );
    const isControlCommandMessage = vi.fn((text?: string) => text?.trim() === "/reset");
    installRuntime(config, undefined, {
      inboundDebounceMs: 60_000,
      createInboundDebouncer,
      isControlCommandMessage,
      shouldHandleTextCommands: () => true,
    });
    const ctx = await receivePost(
      { id: "post-mention-command", message: "@openclaw /reset" },
      config,
    );
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(isControlCommandMessage).toHaveBeenCalledWith("/reset", config);
    expect(ctx).toMatchObject({
      WasMentioned: true,
      BodyForAgent: "/reset",
      CommandBody: "/reset",
      CommandAuthorized: true,
      CommandSource: "text",
    });
  });

  it.each(["O", undefined])(
    "requires a trusted channel type, using websocket fallback %s",
    async (channelType) => {
      const config = mattermostConfig({ dmPolicy: "allowlist", allowFrom: ["trusted-user"] });
      const runtimeCore = installRuntime(config);
      mockState.resolveChannelInfo.mockResolvedValue(null);
      const ctx = await receivePost(
        { id: "post-channel-kind", message: "hello", senderId: "new-user", channelType },
        config,
      );
      if (channelType) {
        expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
        expect(ctx).toMatchObject({
          BodyForAgent: "hello",
          ChatType: "channel",
          ConversationLabel: "Town Square id:chan-1",
        });
        expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
      } else {
        expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
        expect(runtimeCore.channel.session.recordInboundSession).not.toHaveBeenCalled();
      }
    },
  );

  it.each([undefined, "slack_attachment"])("isolates authorized posts (%s)", async (type) => {
    const senderId = "allowed-user";
    const config = mattermostConfig(
      { groupPolicy: "allowlist", groupAllowFrom: [senderId] },
      { channels: { defaults: { contextVisibility: "allowlist" } } },
    );
    installRuntime(config, undefined, {
      inboundDebounceMs: 10,
      createInboundDebouncer,
    });
    const { socket, stop } = await openMonitor(config);
    for (const post of [
      {
        id: "post-denied",
        message: "denied text",
        senderId: "denied-user",
        senderName: "mallory",
      },
      { id: "post-system", message: "system text", senderId, type: "system_join_channel" },
      { id: "post-allowed", message: "allowed text", senderId, type },
    ]) {
      await emitMattermostChannelPost(socket, post);
    }
    await vi.waitFor(() => expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1));
    await stop();
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx).toMatchObject({ SenderId: senderId, BodyForAgent: "allowed text" });
    expect(ctx?.Body).not.toMatch(/denied text|system text/);
  });

  it("flushes pending group text before authorizing /stop without a mention", async () => {
    const config = mattermostConfig(
      { chatmode: "oncall", groupAllowFrom: ["user-1"] },
      { messages: { inbound: { debounceMs: 60_000 } } },
    );
    installRuntime(config, undefined, {
      inboundDebounceMs: 60_000,
      createInboundDebouncer,
      isControlCommandMessage: (text) => text?.trim() === "/stop",
      shouldHandleTextCommands: () => true,
    });
    const { socket, abortController, stop } = await openMonitor(config);
    mockState.abortController = abortController;
    await emitMattermostChannelPost(socket, { id: "post-pending", message: "pending text" });
    expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
    await emitMattermostChannelPost(socket, {
      id: "post-abort",
      message: "/stop",
      createAt: 1_714_000_000_100,
    });
    await stop();
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx).toMatchObject({
      BodyForAgent: "/stop",
      CommandAuthorized: true,
    });
  });

  it.each(["main", "session"] as const)(
    "keeps direct-message route updates on the %s owner",
    async (lastRoutePolicy) => {
      const isolated = lastRoutePolicy === "session";
      const sessionKey = isolated
        ? "agent:main:mattermost:direct:user-1"
        : "mattermost:default:channel:chan-1";
      const config = mattermostConfig(
        { dmPolicy: "allowlist", allowFrom: ["user-1"] },
        isolated ? { session: { dmScope: "per-channel-peer" } } : {},
      );
      const runtimeCore = installRuntime(config, {
        lastRoutePolicy,
        mainSessionKey: isolated ? "agent:main:main" : sessionKey,
        sessionKey,
      });
      mockState.resolveChannelInfo.mockResolvedValue({
        ...publicChannel,
        id: "dm-1",
        name: "",
        display_name: "",
        type: "D",
      });
      await receivePost(
        { id: "post-dm", message: "direct hello", channelId: "dm-1", includeChannelLabels: false },
        config,
      );
      expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
      const [record] = runtimeCore.channel.session.recordInboundSession.mock.calls.at(0) ?? [];
      expect(record).toMatchObject({
        storePath: "/tmp/openclaw-test-sessions.json",
        sessionKey,
        updateLastRoute: {
          sessionKey,
          channel: "mattermost",
          to: "user:user-1",
          accountId: "default",
        },
      });
      if (isolated) {
        expect(record?.updateLastRoute?.sessionKey).not.toBe("agent:main:main");
        expect(record?.updateLastRoute?.mainDmOwnerPin).toBeUndefined();
      } else {
        expect(record?.updateLastRoute?.mainDmOwnerPin).toMatchObject({
          ownerRecipient: "user-1",
          senderRecipient: "user-1",
          onSkip: expect.any(Function),
        });
        expect(record?.createIfMissing).toBeUndefined();
        expect(record?.groupResolution).toBeUndefined();
        expect(record?.onRecordError).toBeInstanceOf(Function);
      }
    },
  );

  const harness = { testConfig, createRuntimeCore: installRuntime, receivePost, mockState };

  it("keeps live corrections to history selected by a waiting question", async () => {
    const config = mattermostConfig({
      chatmode: "oncall",
      groupAllowFrom: ["user-1", "user-2"],
      historyLimit: 1,
    });
    installRuntime(config);
    mockState.dispatchInboundMessage.mockResolvedValue(undefined);
    const provider = await openMonitor(config);
    const until = new AbortController();
    try {
      const note = { id: "note", message: "Tuesday" };
      await emitMattermostChannelPost(provider.socket, note);
      await emitMattermostChannelPost(provider.socket, {
        id: "question",
        senderId: "user-2",
        message: "@openclaw Which day?",
      });
      const { ctx, replyOptions } = mockState.dispatchInboundMessage.mock.calls[0]![0];
      const rows: HistoryEntry[] = ctx.InboundHistory ?? [];
      const read = replyOptions.pendingGroupHistory?.retainQueuedRows?.(() => rows, until.signal);
      await emitMattermostChannelPost(provider.socket, { id: "later", message: "Saturday" });
      const edit = (message: string, senderId = "user-1") =>
        provider.socket.emitMessage({
          ...mattermostPostEvent({ ...note, message, senderId }),
          event: "post_edited",
        });
      await edit("Wednesday");
      await edit("Friday", "user-2");
      expect(rows.map((row) => read?.(row) ?? row.body)).toEqual(["Wednesday"]);
      expect(ctx.BodyForAgent).toBe("Which day?");
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledOnce();
    } finally {
      until.abort();
      await provider.stop();
    }
  });

  it("reads corrected pending DM text without accepting another source or attachment set", async () => {
    const original = {
      id: "waiting-dm",
      channel_id: "chan-1",
      user_id: "user-1",
      message: "@openclaw\n  OLD",
    };
    const request = vi.fn(async (): Promise<MattermostPost> => ({
      ...original,
      message: "@openclaw\n  NEW  ",
    }));
    mockState.createMattermostClient.mockImplementation(
      ({ baseUrl, botToken }: { baseUrl: string; botToken: string }) => ({
        baseUrl,
        token: botToken,
        request,
      }),
    );
    mockState.resolveChannelInfo.mockResolvedValue({ ...publicChannel, type: "D" });
    mockState.dispatchInboundMessage.mockImplementation(async ({ replyOptions }) => {
      const reader = replyOptions.turnAdoptionLifecycle.queuedMessage;
      expect(reader?.original).toBe("OLD");
      const signal = new AbortController().signal;
      expect(await reader.read(signal)).toBe("NEW");
      expect(request).toHaveBeenCalledWith("/posts/waiting-dm", {
        signal: expect.any(AbortSignal),
      });
      request.mockResolvedValueOnce({ ...original, user_id: "another-author" });
      expect(await reader.read(signal)).toBeUndefined();
      request.mockResolvedValueOnce({ ...original, file_ids: ["new-file"] });
      expect(await reader.read(signal)).toBeUndefined();
      request.mockRejectedValueOnce(new Error("post unavailable"));
      expect(await reader.read(signal)).toBeUndefined();
    });
    await receivePost(
      { id: original.id, message: original.message },
      mattermostConfig({ dmPolicy: "allowlist", allowFrom: [original.user_id] }),
    );
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledOnce();
  });

  registerMattermostPreviewPolicyTests(harness);
  registerMattermostPreviewDeliveryTests(harness);

  describe("Mattermost retry fixture cleanup", () => {
    const observeFixture = useIngressFixtureCleanup();

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function receiveBeforeCleanup(fail: boolean) {
      mockState.dispatchInboundMessage.mockImplementation(async (params) => {
        await params.replyOptions.turnAdoptionLifecycle.onAdopted();
      });
      await withIngressQueue(async ({ stateDir, startProvider }) => {
        const observation = observeFixture(stateDir);
        const provider = await startProvider();
        const stop = provider.stop;
        vi.spyOn(provider, "stop").mockImplementation(async () => {
          await stop();
          observation.stopped();
        });
        await emitMattermostChannelPost(provider.socket, {
          id: "owned-cleanup",
          message: "cleanup",
        });
        await vi.waitFor(() => expect(mockState.dispatchInboundMessage).toHaveBeenCalledOnce());
        await observation.finish(
          fail ? new Error("deliberate retry fixture test failure") : undefined,
        );
      });
    }

    it("closes its database before removing a successful fixture", () =>
      receiveBeforeCleanup(false));
    it.fails("closes its database before removing a failed fixture", () =>
      receiveBeforeCleanup(true));
  });
});
