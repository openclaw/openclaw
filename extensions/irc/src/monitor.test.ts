import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  closeOpenClawStateDatabaseForTest,
  createChannelIngressQueueForTests,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withTimeout } from "openclaw/plugin-sdk/security-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { listIrcAccountIds, resolveIrcAccount } from "./accounts.js";
import { ircPlugin } from "./channel.js";
import { buildIrcConnectOptions } from "./connect-options.js";
import { onIrcTestLine, startIrcTestServer } from "./irc-server.test-support.js";
import { monitorIrcProvider } from "./monitor.js";
import { getIrcRuntime, setIrcRuntime } from "./runtime.js";
import type { CoreConfig, IrcAccountConfig } from "./types.js";

type IrcIngressQueue = ReturnType<typeof createChannelIngressQueueForTests>;

type IrcResources = {
  server: <T extends { close(): Promise<void> }>(pending: Promise<T>) => Promise<T>;
  monitor: typeof monitorIrcProvider;
  queue: (accountId: string) => IrcIngressQueue;
};

async function withIngressQueue<T>(
  fn: (queue: IrcIngressQueue, resources: IrcResources) => Promise<T>,
  accountId = "default",
): Promise<T> {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-irc-monitor-"));
  const stateDir = await fs.realpath(created);
  const queues = new Map<string, IrcIngressQueue>();
  const openQueue = (id: string) => {
    let queue = queues.get(id);
    if (!queue) {
      queue = createChannelIngressQueueForTests({ channelId: "irc", accountId: id, stateDir });
      queues.set(id, queue);
    }
    return queue;
  };
  const queue = openQueue(accountId);
  const complete = queue.complete.bind(queue);
  const cleanup: Array<() => Promise<void>> = [];
  const track = async <R>(pending: Promise<R>, dispose: (value: R) => Promise<void>) => {
    const value = await pending;
    cleanup.push(() => dispose(value));
    return value;
  };
  try {
    return await fn(queue, {
      server: (pending) => track(pending, (server) => server.close()),
      monitor: (options) => {
        vi.mocked(getIrcRuntime().state.openChannelIngressQueue).mockImplementation(
          ({ accountId: id = "default" } = {}) => openQueue(id),
        );
        return track(monitorIrcProvider(options), (monitor) => monitor.stop());
      },
      queue: openQueue,
    });
  } finally {
    for (const dispose of cleanup.toReversed()) {
      await dispose();
    }
    queue.complete = complete;
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

function observeIngressCompletion(queue: IrcIngressQueue): Promise<string> {
  const completed = createDeferred<string>();
  const complete = queue.complete.bind(queue);
  queue.complete = async (idOrClaim, ...args) => {
    const result = await complete(idOrClaim, ...args);
    if (result) {
      completed.resolve(typeof idOrClaim === "string" ? idOrClaim : idOrClaim.id);
    }
    return result;
  };
  return completed.promise;
}

function observeReconnect() {
  const reconnected = createDeferred<void>();
  let readyCount = 0;
  const statusSink = vi.fn<NonNullable<Parameters<typeof monitorIrcProvider>[0]["statusSink"]>>(
    (patch) => {
      if (patch.lifecycle === "ready" && ++readyCount === 2) {
        reconnected.resolve();
      }
    },
  );
  return { statusSink, reconnected: reconnected.promise };
}

async function startMonitorServer(
  options: {
    welcomeNick?: string;
    failSecond?: boolean;
    loginError?: string;
    renameOnReconnect?: boolean;
  } = {},
) {
  const sockets: net.Socket[] = [];
  const lines: string[] = [];
  const linesByConnection: string[][] = [];
  const joined = createDeferred<void>(),
    rejoined = createDeferred<void>();
  const replacementQuitReceived = createDeferred<void>();
  const privmsgReceived = createDeferred<void>();
  const server = await startIrcTestServer((socket) => {
    const index = sockets.length;
    sockets.push(socket);
    linesByConnection.push([]);
    onIrcTestLine(socket, (line) => {
      lines.push(line);
      linesByConnection[index]!.push(line);
      if (line === "JOIN #openclaw") {
        (index === 0 ? joined : rejoined).resolve();
      }
      if (index === 1 && line.startsWith("QUIT :")) {
        replacementQuitReceived.resolve();
      }
      if (line.startsWith("PRIVMSG ")) {
        privmsgReceived.resolve();
      }
      if (!line.startsWith("USER ")) {
        return;
      }
      if (options.failSecond && index === 1) {
        if (options.loginError) {
          socket.write(`:server ${options.loginError} bot :login rejected\r\n`);
        } else {
          socket.destroy();
        }
      } else {
        const nick =
          options.renameOnReconnect && index > 0
            ? "reconnected-bot"
            : (options.welcomeNick ?? "bot");
        socket.write(`:server 001 ${nick} :welcome\r\n`);
      }
    });
  });
  return {
    ...server,
    lines,
    linesByConnection,
    joined: joined.promise,
    rejoined: rejoined.promise,
    replacementQuitReceived: replacementQuitReceived.promise,
    privmsgReceived: privmsgReceived.promise,
    get connectionCount() {
      return sockets.length;
    },
    disconnectFirst: () => sockets[0]!.destroy(),
    sendInbound: (
      target = options.welcomeNick ?? "bot",
      colonlessBody = false,
      senderNick = "alice",
      text = "hello",
    ) => {
      sockets[0]!.write(
        `:${senderNick}!ident@example.org PRIVMSG ${target}${colonlessBody ? " " : " :"}${text}\r\n`,
      );
    },
    sendNotice: (target: string, text: string) =>
      sockets[0]!.write(`:server NOTICE ${target} :${text}\r\n`),
  };
}

function monitorConfig(
  port: number,
  nick = "bot",
  extra: Partial<NonNullable<NonNullable<CoreConfig["channels"]>["irc"]>> = {},
): CoreConfig {
  return {
    channels: {
      irc: {
        host: "127.0.0.1",
        port,
        tls: false,
        nick,
        username: "bot",
        realname: "OpenClaw",
        ...extra,
      },
    },
  };
}

const openInboundConfig = {
  dmPolicy: "open",
  allowFrom: ["*"],
  groupPolicy: "open",
  groups: { "*": { requireMention: false } },
} satisfies NonNullable<NonNullable<CoreConfig["channels"]>["irc"]>;

function installMonitorRuntime(debug = vi.fn(), verbose = false) {
  const core = createPluginRuntimeMock({
    logging: {
      shouldLogVerbose: vi.fn(() => verbose),
      getChildLogger: vi.fn(() => ({
        debug,
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      })),
    },
  });
  vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).mockImplementation(
    async ({ replyOptions }) => {
      await replyOptions?.turnAdoptionLifecycle?.onAdopted();
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    },
  );
  setIrcRuntime(core);
  return core;
}

function installPairingMonitorRuntime(
  upsertPairingRequest: () => Promise<{ code: string; created: boolean }>,
) {
  setIrcRuntime(
    createPluginRuntimeMock({
      channel: {
        activity: { record: vi.fn() },
        pairing: {
          readAllowFromStore: vi.fn(async () => []),
          upsertPairingRequest: vi.fn(upsertPairingRequest),
        },
        commands: { shouldHandleTextCommands: vi.fn(() => false) },
        text: { hasControlCommand: vi.fn(() => false) },
        mentions: {
          buildMentionRegexes: vi.fn(() => []),
          matchesMentionPatterns: vi.fn(() => false),
        },
      },
    }),
  );
}

describe("IRC automatic reply outcomes", () => {
  it("applies DM isolation and agent bindings without reconnecting", async ({ signal }) => {
    onTestFinished(clearRuntimeConfigSnapshot);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    for (const name of [
      "IRC_HOST",
      "IRC_NICK",
      "IRC_PASSWORD",
      "IRC_NICKSERV_PASSWORD",
      "IRC_NICKSERV_REGISTER_EMAIL",
    ]) {
      vi.stubEnv(name, undefined);
    }
    const core = installMonitorRuntime();
    const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
    await withIngressQueue(async (queue, resources) => {
      const server = await resources.server(startMonitorServer());
      const config: CoreConfig = {
        ...monitorConfig(server.port, "bot", {
          dmPolicy: "open",
          allowFrom: ["*"],
          channels: ["#openclaw"],
          nickserv: { enabled: false, service: "ReceivingServ" },
          accounts: { Default: {} },
        }),
        agents: { ownership: "explicit", entries: { main: {}, helper: {} } },
        bindings: [{ agentId: "main", match: { channel: "irc" } }],
      };
      setRuntimeConfigSnapshot(config, config);
      await resources.monitor({ config, accountId: "default" });
      await withinTest(server.joined, signal);
      const send = async (sender: string, target = "bot", text = "hello") => {
        const completed = observeIngressCompletion(queue);
        server.sendInbound(target, false, sender, text);
        await withinTest(completed, signal);
      };
      await send("alice");
      const isolated: CoreConfig = {
        ...config,
        session: { dmScope: "per-channel-peer" },
      };
      setRuntimeConfigSnapshot(isolated, isolated);
      await send("alice");
      await send("bob");
      const rebound: CoreConfig = {
        ...isolated,
        bindings: [{ agentId: "helper", match: { channel: "irc" } }],
      };
      setRuntimeConfigSnapshot(rebound, rebound);
      await send("bob");
      expect(dispatch.mock.calls.map(([{ ctx }]) => ctx.SessionKey)).toEqual([
        "agent:main:main",
        "agent:main:irc:direct:alice",
        "agent:main:irc:direct:bob",
        "agent:helper:irc:direct:bob",
      ]);
      const replacement: CoreConfig = {
        ...rebound,
        channels: {
          irc: {
            ...rebound.channels?.irc,
            host: "replacement.example.test",
            port: 6697,
            tls: true,
            nick: "replacement",
            username: "replacement-user",
            realname: "Replacement",
            password: "replacement-password",
            passwordFile: "/fixture/replacement-password",
            nickserv: {
              enabled: true,
              service: "ReplacementServ",
              password: "replacement-nickserv",
              passwordFile: "/fixture/replacement-nickserv",
              register: true,
              registerEmail: "bot@example.test",
            },
            defaultAccount: "other",
            groups: { "#current": { requireMention: true } },
            accounts: { Default: {}, other: { host: "other.example.test" } },
          },
        },
      };
      setRuntimeConfigSnapshot(replacement, replacement);
      await send("bob");
      const eventCfg = dispatch.mock.calls.at(-1)![0].cfg as CoreConfig;
      expect(eventCfg.session).toBe(replacement.session);
      expect(eventCfg.bindings).toBe(replacement.bindings);
      expect(eventCfg.channels?.irc?.defaultAccount).toBe("other");
      expect(Object.keys(eventCfg.channels?.irc?.accounts ?? {}).toSorted()).toEqual([
        "Default",
        "other",
      ]);
      expect(eventCfg.channels?.irc?.accounts?.other).toBe(
        replacement.channels?.irc?.accounts?.other,
      );
      expect(listIrcAccountIds(eventCfg)).toEqual(listIrcAccountIds(replacement));
      const receiving = resolveIrcAccount({ cfg: eventCfg, accountId: "default" });
      expect(receiving.config.groups).toEqual({ "#current": { requireMention: true } });
      expect(receiving.config.passwordFile).toBeUndefined();
      expect(buildIrcConnectOptions(receiving)).toEqual({
        host: "127.0.0.1",
        port: server.port,
        tls: false,
        nick: "bot",
        username: "bot",
        realname: "OpenClaw",
        password: "",
        nickserv: {
          enabled: false,
          service: "ReceivingServ",
          password: undefined,
          passwordFile: undefined,
          register: undefined,
          registerEmail: undefined,
        },
      });
      const beforeEnv = dispatch.mock.calls.length;
      const envOnly: CoreConfig = {
        ...replacement,
        channels: { defaults: { groupPolicy: "open" } },
      };
      vi.stubEnv("IRC_HOST", "environment.example.test");
      vi.stubEnv("IRC_NICK", "environment-bot");
      setRuntimeConfigSnapshot(envOnly, envOnly);
      await send("bob");
      expect(dispatch).toHaveBeenCalledTimes(beforeEnv + 1);
      const envAccount = resolveIrcAccount({
        cfg: dispatch.mock.calls.at(-1)![0].cfg as CoreConfig,
        accountId: "default",
      });
      expect(buildIrcConnectOptions(envAccount)).toEqual(buildIrcConnectOptions(receiving));
      await send("bob", "#openclaw", "bot: hello");
      expect(dispatch).toHaveBeenCalledTimes(beforeEnv + 1);
      const configuredOpen: CoreConfig = {
        ...envOnly,
        channels: { ...envOnly.channels, irc: { groupPolicy: "open" } },
      };
      setRuntimeConfigSnapshot(configuredOpen, configuredOpen);
      await send("bob", "#openclaw", "bot: hello");
      expect(dispatch).toHaveBeenCalledTimes(beforeEnv + 1);
      const dispatchCount = dispatch.mock.calls.length;
      const disabledEnv: CoreConfig = { ...envOnly, channels: { irc: { enabled: false } } };
      setRuntimeConfigSnapshot(disabledEnv, disabledEnv);
      await send("bob");
      expect(dispatch).toHaveBeenCalledTimes(dispatchCount);
      vi.stubEnv("IRC_HOST", undefined);
      vi.stubEnv("IRC_NICK", undefined);
      setRuntimeConfigSnapshot(envOnly, envOnly);
      await send("bob");
      expect(dispatch).toHaveBeenCalledTimes(dispatchCount);
      const unavailableAccounts: Array<Record<string, IrcAccountConfig>> = [
        { Default: { enabled: false }, other: {} },
        {},
        { other: {} },
      ];
      for (const accounts of unavailableAccounts) {
        const unavailable: CoreConfig = {
          ...replacement,
          channels: {
            irc: { ...replacement.channels?.irc, host: undefined, nick: undefined, accounts },
          },
        };
        setRuntimeConfigSnapshot(unavailable, unavailable);
        await send("bob");
        expect(dispatch).toHaveBeenCalledTimes(dispatchCount);
      }
      expect(server.connectionCount).toBe(1);
    });
  });

  it("keeps env-only group admission closed until the monitor restarts", async ({ signal }) => {
    onTestFinished(clearRuntimeConfigSnapshot);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const core = installMonitorRuntime();
    const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
    await withIngressQueue(async (queue, resources) => {
      const server = await resources.server(startMonitorServer());
      for (const [name, value] of Object.entries({
        IRC_HOST: "127.0.0.1",
        IRC_PORT: String(server.port),
        IRC_TLS: "false",
        IRC_NICK: "bot",
        IRC_USERNAME: "bot",
        IRC_REALNAME: "OpenClaw",
        IRC_CHANNELS: "#openclaw",
        IRC_PASSWORD: undefined,
        IRC_NICKSERV_PASSWORD: undefined,
        IRC_NICKSERV_REGISTER_EMAIL: undefined,
      })) {
        vi.stubEnv(name, value);
      }
      const config: CoreConfig = { channels: { defaults: { groupPolicy: "open" } } };
      setRuntimeConfigSnapshot(config, config);
      const monitor = await resources.monitor({ config });
      await withinTest(server.joined, signal);
      const send = async (targetServer = server) => {
        const completed = observeIngressCompletion(queue);
        targetServer.sendInbound("#openclaw", false, "alice", "bot: hello");
        await withinTest(completed, signal);
      };
      await send();
      expect(dispatch).not.toHaveBeenCalled();

      const disabled: CoreConfig = {
        channels: { defaults: { groupPolicy: "open" }, irc: { groupPolicy: "disabled" } },
      };
      setRuntimeConfigSnapshot(disabled, disabled);
      await send();
      expect(dispatch).not.toHaveBeenCalled();

      const configuredOpen: CoreConfig = {
        channels: { defaults: { groupPolicy: "open" }, irc: { groupPolicy: "open" } },
      };
      setRuntimeConfigSnapshot(configuredOpen, configuredOpen);
      await send();
      expect(dispatch).not.toHaveBeenCalled();

      await monitor.stop();
      const restartedServer = await resources.server(startMonitorServer());
      vi.stubEnv("IRC_PORT", String(restartedServer.port));
      await resources.monitor({ config: configuredOpen });
      await withinTest(restartedServer.joined, signal);
      await send(restartedServer);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0]![0].ctx).toMatchObject({
        ChatType: "group",
        To: "channel:#openclaw",
        OriginatingTo: "channel:#openclaw",
        RawBody: "bot: hello",
      });
    });
  });

  it("keeps the caption and later link when replying with a local file", async ({ signal }) => {
    await withIngressQueue(async (_queue, resources) => {
      const core = createPluginRuntimeMock();
      vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).mockImplementation(
        async ({ dispatcherOptions }) => {
          await dispatcherOptions.deliver(
            { text: "Bird", mediaUrls: ["/work/bird.png", "https://example.org/bird"] },
            { kind: "final" },
          );
          return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
        },
      );
      setIrcRuntime(core);
      const server = await resources.server(startMonitorServer());
      await resources.monitor({
        config: monitorConfig(server.port, "bot", { dmPolicy: "open", allowFrom: ["*"] }),
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      });
      server.sendInbound("bot");
      await withinTest(server.privmsgReceived, signal);
      expect(server.lines.filter((line) => line.startsWith("PRIVMSG "))).toEqual([
        "PRIVMSG alice :Bird  Attachment: (file not sent because this chat only supports links) Attachment: https://example.org/bird",
      ]);
    });
  });

  it("reports sanitized-empty replies without recording outbound delivery", async ({ signal }) => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const completed = observeIngressCompletion(ingressQueue);
      const core = createPluginRuntimeMock();
      vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).mockImplementation(
        async ({ dispatcherOptions }) => {
          try {
            await dispatcherOptions.deliver({ text: "\u0001" }, { kind: "final" });
          } catch (error) {
            await dispatcherOptions.onError?.(error, { kind: "final" });
          }
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        },
      );
      setIrcRuntime(core);
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const statusSink = vi.fn();
      const server = await resources.server(startMonitorServer());

      await resources.monitor({
        config: monitorConfig(server.port, "bot", { dmPolicy: "open", allowFrom: ["*"] }),
        runtime,
        statusSink,
      });
      server.sendInbound("bot");
      await withinTest(completed, signal);

      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining("Message must be non-empty for IRC sends"),
      );
      expect(server.lines.some((line) => line.startsWith("PRIVMSG "))).toBe(false);
      expect(statusSink.mock.calls.some(([patch]) => patch.lastOutboundAt)).toBe(false);
      expect(core.channel.activity.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ direction: "outbound" }),
      );
    });
  });
});

describe("IRC configured-unavailable credential connection boundaries", () => {
  it("opens no connection when an active NickServ SecretRef is unavailable", async () => {
    installMonitorRuntime();
    const connectSpy = vi.spyOn(net, "connect").mockImplementation(() => {
      throw new Error("unexpected IRC connection");
    });
    const config = {
      channels: {
        irc: {
          host: "127.0.0.1",
          port: 6667,
          tls: false,
          nick: "openclaw",
          nickserv: {
            password: { source: "env", provider: "default", id: "IRC_UNAVAILABLE_EXPLICIT_SECRET" },
          },
        },
      },
    } as unknown as CoreConfig;

    try {
      await withIngressQueue(async (_queue, resources) => {
        await expect(resources.monitor({ config })).rejects.toThrow(/configured but unavailable/i);
      });
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
    }
  });
});

describe("irc monitor reconnect", () => {
  it("settles only the stopped account's admission and recovers its durable message on a fresh socket", async ({
    signal,
  }) => {
    const core = installMonitorRuntime();
    const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
    await withIngressQueue(async (alphaQueue, resources) => {
      const betaQueue = resources.queue("beta");
      const sockets = new Map<string, net.Socket>();
      let connections = 0;
      const server = await resources.server(
        startIrcTestServer((socket) => {
          connections += 1;
          let nick = "";
          onIrcTestLine(socket, (line) => {
            if (line.startsWith("NICK ")) {
              nick = line.slice(5);
              sockets.set(nick, socket);
            }
            if (line.startsWith("USER ")) {
              socket.write(`:server 001 ${nick} :welcome\r\n`);
            }
          });
        }),
      );
      const config: CoreConfig = {
        channels: {
          irc: {
            ...openInboundConfig,
            host: "127.0.0.1",
            port: server.port,
            tls: false,
            accounts: { alpha: { nick: "qa-alpha" }, beta: { nick: "qa-beta" } },
          },
        },
      };
      const stored = createDeferred<void>();
      const releaseAdmission = createDeferred<void>();
      const enqueue = alphaQueue.enqueue.bind(alphaQueue);
      alphaQueue.enqueue = async (...args) => {
        const result = await enqueue(...args);
        stored.resolve();
        await releaseAdmission.promise;
        return result;
      };
      const start = (accountId: string) => resources.monitor({ accountId, config });
      try {
        const alpha = await start("alpha");
        await start("beta");
        const betaSocket = sockets.get("qa-beta");
        expect(betaSocket).toBeDefined();
        sockets.get("qa-alpha")?.write(":alice!ident@example.org PRIVMSG #alpha :recover me\r\n");
        await withinTest(stored.promise, signal);
        let stopSettled = false;
        const stopping = alpha.stop().then(() => {
          stopSettled = true;
        });
        const betaCompleted = observeIngressCompletion(betaQueue);
        betaSocket?.write(":bob!ident@example.org PRIVMSG #beta :sibling stays live\r\n");
        await withinTest(betaCompleted, signal);
        expect(stopSettled).toBe(false);
        expect(dispatch.mock.calls.map(([{ ctx }]) => ctx.AccountId)).toEqual(["beta"]);

        releaseAdmission.resolve();
        await stopping;
        alphaQueue.enqueue = enqueue;
        const pending = await alphaQueue.listPending({ limit: "all" });
        expect(pending).toHaveLength(1);
        const recovered = observeIngressCompletion(alphaQueue);
        await start("alpha");
        expect(await withinTest(recovered, signal)).toBe(pending[0]?.id);
        expect(dispatch.mock.calls.map(([{ ctx }]) => ctx.AccountId)).toEqual(["beta", "alpha"]);
        expect(dispatch.mock.calls[1]?.[0].ctx).toMatchObject({
          MessageSid: pending[0]?.id,
          BodyForAgent: "recover me",
          ChatType: "group",
          OriginatingTo: "channel:#alpha",
        });
        expect(await alphaQueue.listPending({ limit: "all" })).toEqual([]);
        expect(sockets.get("qa-beta")).toBe(betaSocket);
        expect(betaSocket?.destroyed).toBe(false);
        expect(connections).toBe(3);
      } finally {
        releaseAdmission.resolve();
        alphaQueue.enqueue = enqueue;
      }
    }, "alpha");
  });

  it.for([
    {
      failure: "a closed socket",
      silent: false,
      loginError: undefined,
      error: "closed before ready",
    },
    { failure: "a rejected login", silent: false, loginError: "464", error: "login failed (464)" },
    {
      failure: "a silent socket",
      silent: true,
      loginError: undefined,
      error: "closed before ready",
    },
  ])(
    "reports disconnected status and recovers after $failure",
    async ({ loginError, error, silent }, { signal }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await withIngressQueue(async (_queue, resources) => {
        installMonitorRuntime();
        const disconnected = createDeferred<void>();
        const failedReconnect = createDeferred<void>();
        const reconnected = createDeferred<void>();
        let readyCount = 0;
        let recoveringCount = 0;
        const status: Parameters<
          NonNullable<Parameters<typeof monitorIrcProvider>[0]["statusSink"]>
        >[0] = {};
        const statusSink: NonNullable<Parameters<typeof monitorIrcProvider>[0]["statusSink"]> = (
          patch,
        ) => {
          Object.assign(status, patch);
          if (patch.lifecycle === "ready" && ++readyCount === 2) {
            reconnected.resolve();
          }
          if (patch.lifecycle === "recovering") {
            recoveringCount += 1;
            (recoveringCount === 1 ? disconnected : failedReconnect).resolve();
          }
        };
        const server = await resources.server(startMonitorServer({ failSecond: true, loginError }));
        const config = monitorConfig(server.port, "bot", { channels: ["#openclaw"] });

        const monitor = await resources.monitor({ config, statusSink });
        await withinTest(server.joined, signal);
        if (silent) {
          await vi.advanceTimersByTimeAsync(240_000);
        } else {
          server.disconnectFirst();
        }
        await withinTest(disconnected.promise, signal);
        expect(status).toMatchObject({
          running: true,
          connected: false,
          lifecycle: "recovering",
          lastDisconnect: { at: expect.any(Number) },
        });
        const disconnectedAt = status.lastDisconnect;
        await vi.advanceTimersByTimeAsync(1_200);
        await withinTest(failedReconnect.promise, signal);
        expect(status).toMatchObject({
          running: true,
          connected: false,
          lifecycle: "recovering",
          lastError: expect.stringContaining(error),
          lastDisconnect: disconnectedAt,
        });
        await vi.advanceTimersByTimeAsync(2_400);
        await withinTest(reconnected.promise, signal);
        await withinTest(server.rejoined, signal);
        expect(status).toMatchObject({ running: true, connected: true, lastError: null });
        expect(server.connectionCount).toBe(3);
        expect(server.lines.filter((line) => line === "JOIN #openclaw")).toHaveLength(2);
        await monitor.stop();
        await vi.advanceTimersByTimeAsync(240_000);
        expect(server.connectionCount).toBe(3);
      });
    },
  );

  it("does not send a delayed private reply through the reconnected client", async () => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const pairingStarted = createDeferred<void>();
      const pairingResult = createDeferred<{ code: string; created: boolean }>();
      const completed = observeIngressCompletion(ingressQueue);
      const { statusSink, reconnected } = observeReconnect();
      installPairingMonitorRuntime(async () => {
        pairingStarted.resolve();
        return await pairingResult.promise;
      });
      const server = await resources.server(
        startMonitorServer({ welcomeNick: "receipt-bot", renameOnReconnect: true }),
      );
      const enqueueSpy = vi.spyOn(ingressQueue, "enqueue");
      try {
        const monitor = await resources.monitor({
          config: monitorConfig(server.port, "receipt-bot", { dmPolicy: "pairing" }),
          statusSink,
        });
        server.sendInbound();
        await withTimeout(pairingStarted.promise, 3000, "IRC pairing started");
        server.disconnectFirst();
        await withTimeout(reconnected, 3000, "IRC replacement connection ready");
        expect(server.connectionCount).toBeGreaterThanOrEqual(2);
        expect(server.linesByConnection[1]?.some((line) => line.startsWith("USER "))).toBe(true);
        pairingResult.resolve({ code: "CODE", created: true });
        const completedId = await withTimeout(completed, 3000, "stale private reply completion");
        expect(enqueueSpy).toHaveBeenCalledOnce();
        expect(completedId).toBe(enqueueSpy.mock.calls[0]?.[0]);
        expect(await ingressQueue.listPending({ limit: "all" })).toEqual([]);
        expect(await ingressQueue.listClaims()).toEqual([]);
        await monitor.stop();
        await withTimeout(server.replacementQuitReceived, 3000, "replacement IRC QUIT");
        expect(
          server.linesByConnection[0]?.some((line) => line.startsWith("PRIVMSG alice :")),
        ).toBe(false);
        expect(
          server.linesByConnection[1]?.some((line) => line.startsWith("PRIVMSG alice :")),
        ).toBe(false);
      } finally {
        pairingResult.resolve({ code: "CODE", created: true });

        enqueueSpy.mockRestore();
      }
    });
  });
});

describe("irc monitor inbound target", () => {
  it.for(["allowlist", "open"] as const)(
    "honors an empty channel sender list over wildcard and account senders with %s group policy",
    async (groupPolicy, { signal }) => {
      await withIngressQueue(async (ingressQueue, resources) => {
        const core = installMonitorRuntime();
        const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
        const server = await resources.server(startMonitorServer());
        await resources.monitor({
          config: monitorConfig(server.port, "bot", {
            groupPolicy,
            groupAllowFrom: ["*"],
            groups: {
              "*": { allowFrom: ["*"], requireMention: false },
              "#ops": { allowFrom: [], requireMention: false },
            },
          }),
        });

        const denied = observeIngressCompletion(ingressQueue);
        server.sendInbound("#ops");
        await withinTest(denied, signal);
        expect(dispatch).not.toHaveBeenCalled();

        const allowed = observeIngressCompletion(ingressQueue);
        server.sendInbound("#other");
        await withinTest(allowed, signal);
        expect(dispatch).toHaveBeenCalledOnce();
      });
    },
  );

  it("maps a channel with a colonless body through the monitor boundary", async () => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const debug = vi.fn();
      const core = installMonitorRuntime(debug, true);
      const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
      const server = await resources.server(startMonitorServer());
      const noticeText = "private-notice-sentinel";
      const completed = observeIngressCompletion(ingressQueue);

      await resources.monitor({
        config: monitorConfig(server.port, "bot", openInboundConfig),
      });
      server.sendNotice("#openclaw", noticeText);
      server.sendInbound("#openclaw", true);
      const completedId = await withTimeout(completed, 3000, "inbound IRC message completion");
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0]?.[0].ctx).toMatchObject({
        MessageSid: completedId,
        ChatType: "group",
        From: "channel:#openclaw",
        To: "channel:#openclaw",
        OriginatingTo: "channel:#openclaw",
        SenderName: "alice",
        SenderId: "alice!ident@example.org",
        RawBody: "hello",
        BodyForAgent: "hello",
      });
      expect(debug).toHaveBeenCalledWith(expect.stringContaining("notice #openclaw"));
      const diagnostics = JSON.stringify(debug.mock.calls);
      expect(diagnostics).not.toContain("hello");
      expect(diagnostics).not.toContain(noticeText);
    });
  });

  it("applies per-sender tool limits to turns that arrive through the monitor", async ({
    signal,
  }) => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const core = installMonitorRuntime();
      const dispatch = vi.mocked(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher);
      const server = await resources.server(startMonitorServer());
      const config = monitorConfig(server.port, "bot", {
        ...openInboundConfig,
        groups: {
          "#openclaw": {
            requireMention: false,
            tools: { deny: ["browser"] },
            toolsBySender: {
              "*": { deny: ["canary__*"] },
              "id:owner!ident@example.org": { deny: ["gateway"] },
            },
          },
        },
      });
      await resources.monitor({ config });

      const policies: Record<string, unknown> = {};
      for (const nick of ["member", "owner"]) {
        const completed = observeIngressCompletion(ingressQueue);
        server.sendInbound("#openclaw", false, nick);
        await withinTest(completed, signal);
        const ctx = dispatch.mock.calls.at(-1)?.[0].ctx;
        expect(ctx).toMatchObject({ SenderName: nick, SenderId: `${nick}!ident@example.org` });
        policies[nick] = ircPlugin.groups?.resolveToolPolicy?.({
          cfg: config as never,
          groupId: ctx?.GroupSubject,
          senderId: ctx?.SenderId,
          senderName: ctx?.SenderName,
        });
      }

      expect(policies).toEqual({
        member: { deny: ["canary__*"] },
        owner: { deny: ["gateway"] },
      });
    });
  });

  it.each([
    [
      "uses the receipt-time nickname when replaying a self echo",
      {
        eventId: "local:previous-connection:000000000001",
        rawLine: ":receipt-bot!ident@example.org PRIVMSG #openclaw :echo",
        laneKey: "channel:#openclaw",
        nick: "reconnected-bot",
        completionLabel: "replayed self echo completion",
      },
    ],
    [
      "does not replay a DM after the accepting connection changed",
      {
        eventId: "local:previous-connection:000000000002",
        rawLine: ":alice!ident@example.org PRIVMSG receipt-bot :private",
        laneKey: "direct:alice",
        nick: "receipt-bot",
        completionLabel: "replayed DM completion",
      },
    ],
  ] as const)("%s", async (_title, { eventId, rawLine, laneKey, nick, completionLabel }) => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const core = installMonitorRuntime();
      const receivedAt = Date.now();
      await ingressQueue.enqueue(
        eventId,
        {
          version: 1,
          eventId,
          receivedAt,
          connectionEpoch: "previous-connection",
          connectedNick: "receipt-bot",
          rawLine,
        },
        { receivedAt, laneKey },
      );
      const server = await resources.server(startMonitorServer({ welcomeNick: nick }));
      const completed = observeIngressCompletion(ingressQueue);

      await resources.monitor({
        config: monitorConfig(server.port, nick, openInboundConfig),
      });
      expect(await withTimeout(completed, 3000, completionLabel)).toBe(eventId);
      expect(await ingressQueue.listPending({ limit: "all" })).toEqual([]);
      expect(await ingressQueue.listClaims()).toEqual([]);
      expect(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    });
  });

  it("does not record receipt-time self echoes as inbound activity", async () => {
    await withIngressQueue(async (ingressQueue, resources) => {
      const core = installMonitorRuntime();
      const server = await resources.server(startMonitorServer());
      const enqueueSpy = vi.spyOn(ingressQueue, "enqueue");
      const completed = observeIngressCompletion(ingressQueue);
      try {
        const monitor = await resources.monitor({
          config: monitorConfig(server.port, "bot", openInboundConfig),
        });
        server.sendInbound("#openclaw", false, "bot");
        const completedId = await withTimeout(completed, 3000, "receipt-time self echo completion");
        expect(enqueueSpy).toHaveBeenCalledOnce();
        await enqueueSpy.mock.results[0]?.value;
        expect(completedId).toBe(enqueueSpy.mock.calls[0]?.[0]);
        expect(await ingressQueue.listPending({ limit: "all" })).toEqual([]);
        expect(await ingressQueue.listClaims()).toEqual([]);
        await monitor.stop();
        expect(core.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
        expect(core.channel.activity.record).not.toHaveBeenCalled();
      } finally {
        enqueueSpy.mockRestore();
      }
    });
  });
});
