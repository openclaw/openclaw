import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import * as processRuntime from "openclaw/plugin-sdk/process-runtime";
import * as setupRuntime from "openclaw/plugin-sdk/setup";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import type { createIMessageRpcClient, IMessageRpcClient } from "./client.js";
import type { attachIMessageMonitorAbortHandler } from "./monitor/abort-handler.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import { rememberPersistedIMessageEcho } from "./monitor/persisted-echo-cache.js";
import type { IMessagePayload, MonitorIMessageOpts } from "./monitor/types.js";
import type { probeIMessage } from "./probe.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

const probe = vi.hoisted(() => vi.fn<typeof probeIMessage>());
const createClient = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const attachAbortHandler = vi.hoisted(() =>
  vi.fn<typeof attachIMessageMonitorAbortHandler>(() => () => {}),
);

vi.mock("./probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./probe.js")>()),
  probeIMessage: probe,
}));

// mock-isolation: Retry scenarios use fixture RPC notifications, never the user's Messages store.
vi.mock("./client.js", () => ({ createIMessageRpcClient: createClient }));

// mock-isolation: Abort cleanup is owned by each fixture client instead of a live transport listener.
vi.mock("./monitor/abort-handler.js", () => ({
  attachIMessageMonitorAbortHandler: attachAbortHandler,
}));

type MockIMessageRpcClient = IMessageRpcClient & {
  request: ReturnType<typeof vi.fn<(method: string) => Promise<unknown>>>;
  waitForClose: ReturnType<typeof vi.fn<() => Promise<void>>>;
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

function createRpcClient(overrides?: {
  request?: (method: string) => Promise<unknown>;
  waitForClose?: () => Promise<void>;
}): MockIMessageRpcClient {
  return {
    request: vi.fn(overrides?.request ?? (async () => ({ subscription: 1 }))),
    waitForClose: vi.fn(overrides?.waitForClose ?? (async () => {})),
    stop: vi.fn(async () => {}),
  } as unknown as MockIMessageRpcClient;
}

function runMonitor(options: Partial<MonitorIMessageOpts> = {}) {
  return monitorIMessageProvider({
    channelRuntime: createPluginRuntimeMock().channel,
    scheduler: createTestPluginServiceScheduler(),
    config: { channels: { imessage: {} } },
    runtime: createRuntimeSpies(),
    ...options,
  });
}

async function monitorMessages(messages: IMessagePayload[], config: MonitorIMessageOpts["config"]) {
  const runtime = createRuntimeSpies();
  createClient.mockImplementation(async (params) =>
    createRpcClient({
      waitForClose: async () => {
        for (const message of messages) {
          params?.onNotification?.({ method: "message", params: { message } });
          await Promise.resolve();
        }
        await Promise.resolve();
        await Promise.resolve();
      },
    }),
  );
  await runMonitor({ config, runtime });
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  return runtime;
}

function groupMessage(id: number, overrides: Partial<IMessagePayload> = {}): IMessagePayload {
  return {
    id,
    guid: `p:0/message-${id}`,
    chat_id: 456,
    sender: "+15550001111",
    is_from_me: false,
    is_group: true,
    text: "private message text",
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  installIMessageStateRuntimeForTest();
  probe.mockReset().mockResolvedValue({ ok: true });
  createClient.mockReset();
  attachAbortHandler.mockReset().mockReturnValue(() => {});
});

afterEach(() => vi.useRealTimers());

afterAll(() => {
  vi.doUnmock("./probe.js");
  vi.doUnmock("./client.js");
  vi.doUnmock("./monitor/abort-handler.js");
  vi.resetModules();
});

it.each(["poll sleep", "stalled probe", "late success", "caller abort"] as const)(
  "does not start the watch after readiness ends: %s",
  async (ending) => {
    const abort = new AbortController();
    const firstProbe = createDeferred<void>();
    const reply = createDeferred<{ ok: boolean }>();
    probe
      .mockImplementationOnce(async () => {
        firstProbe.resolve();
        return { ok: false, error: "warming up" };
      })
      .mockImplementationOnce(() => reply.promise);
    const settled = vi.fn();
    const clock = vi.spyOn(performance, "now");
    const monitor = runMonitor({
      abortSignal: abort.signal,
      config: {
        channels: { imessage: { probeTimeoutMs: 5_000 } },
        timeouts: { "plugin.imessage.startup": ending === "poll sleep" ? 100 : 600 },
      },
    }).then(
      () => settled(null),
      (error: unknown) => settled(error),
    );
    try {
      await Promise.race([firstProbe.promise, monitor]);
      if (ending !== "poll sleep") {
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(probe.mock.calls.map(([budget]) => budget)).toEqual(
        ending === "poll sleep" ? [100] : [600, 100],
      );
      if (ending === "caller abort") {
        abort.abort();
      } else if (ending === "late success") {
        clock.mockReturnValue(performance.now() + 100);
        reply.resolve({ ok: true });
      } else {
        await vi.advanceTimersByTimeAsync(99);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledWith(
        ending === "caller abort"
          ? null
          : expect.objectContaining({ message: expect.stringContaining("imsg rpc not ready") }),
      );
      reply.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(500);
      expect(probe).toHaveBeenCalledTimes(ending === "poll sleep" ? 1 : 2);
      expect(createClient).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      abort.abort();
      reply.resolve({ ok: true });
      await monitor;
    }
  },
);

it.each([false, true])(
  "starts after a slow status unless startup is capped: %s",
  async (capped) => {
    const actual = await vi.importActual<typeof import("./probe.js")>("./probe.js");
    probe.mockImplementation(actual.probeIMessage);
    const cliPath = `imsg-slow-status-${capped}`;
    const statusStarted = createDeferred<void>();
    const finishStatus = createDeferred<void>();
    const detect = vi.spyOn(setupRuntime, "detectBinary").mockResolvedValue(true);
    const run = vi
      .spyOn(processRuntime, "runCommandWithTimeout")
      .mockImplementation(async (argv) => {
        if (argv[1] === "status") {
          statusStarted.resolve();
          await finishStatus.promise;
        }
        return commandResult({ stdout: "{}" });
      });
    const rpc = createRpcClient();
    createClient.mockResolvedValue(rpc);
    const statusSink = vi.fn();
    const settled = vi.fn();
    try {
      const monitor = runMonitor({
        accountId: "work",
        config: {
          channels: {
            imessage: {
              accounts: {
                work: { cliPath, remoteHost: "mac.example.test", probeTimeoutMs: 45_000 },
              },
            },
          },
          ...(capped ? { timeouts: { "plugin.imessage.startup": 30_000 } } : {}),
        },
        statusSink,
      }).then(
        () => settled(null),
        (error: unknown) => settled(error),
      );
      await Promise.race([statusStarted.promise, monitor]);
      await vi.advanceTimersByTimeAsync(30_000);
      const stoppedAtCeiling = settled.mock.calls.length > 0;
      await vi.advanceTimersByTimeAsync(5_000);
      finishStatus.resolve();
      await monitor;

      expect(stoppedAtCeiling).toBe(capped);
      expect(run).toHaveBeenCalledWith(
        [cliPath, "status", "--json"],
        expect.objectContaining({ timeoutMs: capped ? 30_000 : 45_000 }),
      );
      if (capped) {
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("imsg rpc not ready"),
          }),
        );
        expect(createClient).not.toHaveBeenCalled();
      } else {
        expect(settled).toHaveBeenCalledWith(null);
        expect(rpc.request).toHaveBeenCalledWith("chats.list", { limit: 1 }, { timeoutMs: 45_000 });
        expect(rpc.request).toHaveBeenCalledWith("watch.subscribe", expect.anything(), {
          timeoutMs: 45_000,
        });
        expect(statusSink).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" }));
      }
    } finally {
      finishStatus.resolve();
      run.mockRestore();
      detect.mockRestore();
    }
  },
);

it.each([false, true])("retries startup timeouts with bounded failure: %s", async (exhausted) => {
  const statusSink = vi.fn();
  const firstSubscribe = createDeferred<void>();
  const failSubscribe = () =>
    createRpcClient({
      request: async () => {
        firstSubscribe.resolve();
        throw new Error("imsg rpc timeout (watch.subscribe)");
      },
    });
  const failingClient = failSubscribe();
  const readyClient = createRpcClient();
  createClient.mockImplementation(async () => (exhausted ? failSubscribe() : readyClient));
  createClient.mockResolvedValueOnce(failingClient);
  const monitorPromise = runMonitor({ statusSink }).catch((error: unknown) => error);

  await Promise.race([firstSubscribe.promise, monitorPromise]);
  await vi.advanceTimersByTimeAsync(exhausted ? 2_000 : 1_000);
  const error = await monitorPromise;
  const states = statusSink.mock.calls.map(([state]) => state);
  expect(states.at(-1)).toMatchObject(
    exhausted
      ? { lifecycle: "recovering", terminalDisconnect: undefined }
      : { lifecycle: "ready", connected: true, terminalDisconnect: undefined },
  );
  expect(states).not.toContainEqual(expect.objectContaining({ lifecycle: "blocked" }));
  expect(createClient).toHaveBeenCalledTimes(exhausted ? 3 : 2);

  if (exhausted) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("imsg rpc timeout (watch.subscribe)");
    return;
  }
  expect(error).toBeUndefined();

  expect(failingClient.stop).toHaveBeenCalledTimes(1);
  expect(readyClient.waitForClose).toHaveBeenCalledTimes(1);
  expect(readyClient.stop).toHaveBeenCalledTimes(1);
  expect(states[0]).toMatchObject({ lifecycle: "recovering", connected: false });
});

it("publishes blocked for a non-retriable watch.subscribe failure", async () => {
  const statusSink = vi.fn();
  createClient.mockResolvedValueOnce(
    createRpcClient({
      request: async () => {
        throw new Error("permission denied");
      },
    }),
  );

  await expect(runMonitor({ statusSink })).rejects.toThrow("permission denied");

  expect(createClient).toHaveBeenCalledOnce();
  expect(statusSink).toHaveBeenCalledWith(
    expect.objectContaining({ lifecycle: "blocked", terminalDisconnect: true }),
  );
});

it.each(["from me", "no mention"])("logs one diagnostic per chat for %s drops", async (reason) => {
  vi.useRealTimers();
  installIMessageStateRuntimeForTest();
  const messages = (
    [
      [43, 456],
      [44, 456],
      [45, 457],
    ] as const
  ).map(([id, chat_id]) =>
    groupMessage(id, {
      chat_id,
      guid: `p:0/private-${reason}-${id}`,
      is_from_me: reason === "from me",
    }),
  );

  const runtime = await monitorMessages(messages, {
    agents: { entries: { main: { identity: { name: "Claw" } } } },
    channels: {
      imessage: {
        dmPolicy: "open",
        groupPolicy: "allowlist",
        groupAllowFrom: ["+15550001111"],
        groups: { "*": { requireMention: true } },
        accounts: { default: {} },
      },
    },
  });
  expect(runtime.error.mock.calls).toEqual([]);
  const diagnostics = runtime.log.mock.calls.map(([message]) => String(message));
  expect(diagnostics).toEqual([
    expect.stringContaining(`reason="${reason}"`),
    expect.stringContaining(`reason="${reason}"`),
  ]);
  expect(diagnostics[1]).toContain("chat_id=457");
  expect(diagnostics[0]).toContain("chat_id=456");
  expect(diagnostics[0]).not.toContain("p:0/private-");
  expect(diagnostics[0]).not.toContain("private message text");
  expect(diagnostics[0]).not.toContain("+15550001111");
  if (reason === "no mention") {
    expect(diagnostics[0]).toContain("identity");
    expect(diagnostics[0]).toContain('channels.imessage.groups["456"].requireMention=false');
  }
});

it("redacts the conversation identifier in rate-limit suppression warnings", async () => {
  vi.useRealTimers();
  installIMessageStateRuntimeForTest();
  const sender = "+15550002222";
  const chatId = 456;
  const scope = `default:chat_id:${chatId}`;
  await rememberPersistedIMessageEcho({ scope, text: "loop echo" });
  const messages = Array.from({ length: 5 }, (_, i) =>
    groupMessage(i + 1, { sender, text: "loop echo" }),
  );
  messages.push(groupMessage(6, { sender, text: "legitimate inbound" }));
  const runtime = await monitorMessages(messages, {
    channels: { imessage: { groupPolicy: "open" } },
  });
  const logs = runtime.log.mock.calls.map(([message]) => String(message));
  const warning = logs.find((message) => message.includes("rate limiter tripped"));
  expect(warning).toContain(`group:${redactIdentifier(`group:${chatId}`)}`);
  expect(warning).not.toContain(sender);
});
