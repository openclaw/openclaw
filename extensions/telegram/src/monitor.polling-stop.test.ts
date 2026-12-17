import { createServer, type ServerResponse } from "node:http";
import type { Worker } from "node:worker_threads";
import { Bot } from "grammy";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { closeOpenClawStateDatabaseForTest } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { TelegramBotOptions } from "./bot.types.js";
import { asTelegramClientFetch, createTelegramClientFetch } from "./client-fetch.js";
import { monitorTelegramProvider } from "./monitor.js";
import { directUpdate } from "./polling-session-spool.test-support.js";
import { installTelegramIngressQueueRuntime } from "./runtime-state.test-support.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import { createTestLifetime } from "./test-lifetime.test-support.js";
import { readTelegramUpdateOffset, writeTelegramUpdateOffset } from "./update-offset-store.js";

const { buildBot, workers } = vi.hoisted(() => ({
  buildBot: vi.fn<(options: TelegramBotOptions) => Bot>(),
  workers: [] as { accountId: string; id: number; worker: Worker; exited: boolean }[],
}));
// mock-isolation: The loopback bot records deliveries without registering agent handlers.
vi.mock("./bot.js", () => ({ createTelegramBot: buildBot }));
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>();
  return {
    ...runtime,
    createCpuTrackedWorker(...args: Parameters<typeof runtime.createCpuTrackedWorker>) {
      const worker = runtime.createCpuTrackedWorker(...args);
      const accountId: unknown = args[1]?.workerData?.accountId;
      if (typeof accountId === "string") {
        const row = { accountId, id: worker.threadId, worker, exited: false };
        workers.push(row);
        worker.once("exit", () => {
          row.exited = true;
        });
      }
      return worker;
    },
  };
});

type Poll = { offset?: number; response: ServerResponse };

function account(token: string) {
  const requests: PromiseWithResolvers<Poll>[] = [];
  const request = (index: number) => (requests[index] ??= Promise.withResolvers<Poll>());
  let received = 0;
  return {
    token,
    delivered: [] as string[],
    receive: (poll: Poll) => request(received++).resolve(poll),
    poll: (index: number) => request(index).promise,
  };
}

function answer(response: ServerResponse, result: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: true, result }));
}

it("stops a pre-probed account during webhook cleanup without polling", async (context) => {
  await withStateDirEnv("telegram-poll-stop-", async ({ stateDir }) => {
    const accounts = { a: account("101:fixture"), b: account("202:fixture") };
    let heldWebhook:
      | { arrived: PromiseWithResolvers<void>; closed: PromiseWithResolvers<void> }
      | undefined;
    const server = createServer((req, res) => {
      const [, bot, method] = (req.url ?? "").split("/");
      const target = Object.values(accounts).find(({ token }) => bot === `bot${token}`);
      if (!target) {
        res.writeHead(404).end();
        return;
      }
      if (method === "getMe") {
        answer(res, {
          id: Number(target.token.split(":")[0]),
          is_bot: true,
          first_name: "Fixture",
          username: "fixture_bot",
        });
      } else if (method === "deleteWebhook") {
        if (target === accounts.a && heldWebhook) {
          res.once("close", heldWebhook.closed.resolve);
          heldWebhook.arrived.resolve();
        } else {
          answer(res, true);
        }
      } else if (method === "getUpdates") {
        let body = "";
        req.setEncoding("utf8").on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => target.receive({ offset: JSON.parse(body).offset, response: res }));
      } else {
        res.writeHead(404).end();
      }
    });
    const apiRoot = `http://127.0.0.1:${await listenOnLoopback(server)}`;
    installTelegramIngressQueueRuntime(() => stateDir);
    buildBot.mockImplementation((opts) => {
      const bot = new Bot(opts.token, {
        botInfo: opts.botInfo,
        client: {
          apiRoot,
          fetch: asTelegramClientFetch(
            createTelegramClientFetch({
              fetchImpl: asTelegramClientFetch(opts.telegramTransport?.fetch ?? globalThis.fetch),
              transport: opts.telegramTransport,
              shutdownSignal: opts.fetchAbortSignal,
            }),
          ),
        },
      });
      bot.on("message:text", (ctx) => {
        const target = opts.accountId === "a" ? accounts.a : accounts.b;
        target.delivered.push(ctx.message.text);
      });
      return bot;
    });

    const controllers: AbortController[] = [];
    const tasks: Promise<void>[] = [];
    const failed = Promise.withResolvers<never>();
    void failed.promise.catch(() => {});
    const lifetime = createTestLifetime(context, async () => {
      for (const controller of controllers) {
        controller.abort();
      }
      server.closeAllConnections();
      await Promise.all(
        workers.filter((row) => !row.exited).map(({ worker }) => worker.terminate()),
      );
      await Promise.allSettled(tasks);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      clearTelegramRuntimeForTest();
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      workers.length = 0;
    });
    const wait = <T>(operation: Promise<T>) =>
      lifetime.wait(Promise.race([operation, failed.promise]));
    const start = async (id: keyof typeof accounts) => {
      const { token } = accounts[id];
      const probe = new Bot(token, {
        client: {
          apiRoot,
          fetch: asTelegramClientFetch(
            createTelegramClientFetch({ fetchImpl: asTelegramClientFetch(globalThis.fetch) }),
          ),
        },
      });
      const botInfo = await probe.api.getMe();
      const controller = new AbortController();
      controllers.push(controller);
      const task = monitorTelegramProvider({
        config: {
          channels: {
            telegram: {
              accounts: {
                a: { botToken: accounts.a.token, apiRoot },
                b: { botToken: accounts.b.token, apiRoot },
              },
            },
          },
        },
        channelRuntime: createPluginRuntimeMock().channel,
        accountId: id,
        ownerAgentId: "main",
        botInfo,
        abortSignal: controller.signal,
      });
      void task.catch(failed.reject);
      tasks.push(task);
      return { controller, task };
    };
    try {
      await writeTelegramUpdateOffset({ accountId: "a", updateId: 40, botToken: accounts.a.token });
      const b = await start("b");
      answer((await wait(accounts.b.poll(0))).response, [directUpdate(90, 9, "before stop")]);
      let sibling = await wait(accounts.b.poll(1));
      expect(sibling.offset).toBe(91);
      const lateWorkers: { threadId: number; offset?: number; exited: boolean }[] = [];
      const readOffset = (id: keyof typeof accounts) =>
        readTelegramUpdateOffset({ accountId: id, botToken: accounts[id].token });
      const workerStartedFor = (id: string) => workers.filter((row) => row.accountId === id);
      let nextPoll = 0;
      for (const cycle of [0, 1]) {
        const aId = 41 + cycle;
        const bId = 91 + cycle;
        const priorWorkers = workerStartedFor("a").length;
        heldWebhook = {
          arrived: Promise.withResolvers<void>(),
          closed: Promise.withResolvers<void>(),
        };
        const a = await start("a");
        await wait(heldWebhook.arrived.promise);
        a.controller.abort();
        await wait(heldWebhook.closed.promise);
        answer(sibling.response, [directUpdate(bId, 9, `during stop ${cycle}`)]);
        const late = await wait(Promise.race([a.task.then(() => null), accounts.a.poll(nextPoll)]));
        const started = workerStartedFor("a").slice(priorWorkers);
        if (late) {
          nextPoll++;
          expect(late.offset).toBe(aId);
          expect(started).toHaveLength(1);
          expect(started[0]?.id).toBeGreaterThan(0);
          expect(started[0]?.exited).toBe(false);
          late.response.writeHead(409, { "content-type": "application/json" });
          late.response.end(
            JSON.stringify({ ok: false, error_code: 409, description: "fixture conflict" }),
          );
        }
        await wait(a.task);
        expect(started.every(({ exited }) => exited)).toBe(true);
        lateWorkers.push(
          ...started.map(({ id, exited }) => ({ threadId: id, exited, offset: late?.offset })),
        );
        sibling = await wait(accounts.b.poll(2 + cycle));
        expect(sibling.offset).toBe(bId + 1);
        expect(await readOffset("a")).toBe(aId - 1);
        heldWebhook = undefined;
        const successor = await start("a");
        const resumed = await wait(accounts.a.poll(nextPoll++));
        expect(resumed.offset).toBe(aId);
        answer(resumed.response, [directUpdate(aId, 8, `after restart ${cycle}`)]);
        expect((await wait(accounts.a.poll(nextPoll++))).offset).toBe(aId + 1);
        await vi.waitFor(
          async () => {
            expect(await readOffset("a")).toBe(aId);
            expect(await readOffset("b")).toBe(bId);
            expect(accounts.a.delivered.at(-1)).toBe(`after restart ${cycle}`);
            expect(accounts.b.delivered.at(-1)).toBe(`during stop ${cycle}`);
          },
          { timeout: 5_000 },
        );
        successor.controller.abort();
        await wait(successor.task);
        expect(workerStartedFor("a")).toHaveLength(priorWorkers + started.length + 1);
        expect(workerStartedFor("a").every(({ exited }) => exited)).toBe(true);
        expect(workerStartedFor("b")).toHaveLength(1);
        expect(workerStartedFor("b")[0]?.exited).toBe(false);
      }
      b.controller.abort();
      await wait(b.task);
      expect(workers.every(({ exited }) => exited)).toBe(true);
      expect(accounts.a.delivered).toEqual(["after restart 0", "after restart 1"]);
      expect(accounts.b.delivered).toEqual(["before stop", "during stop 0", "during stop 1"]);
      expect(lateWorkers, "a stopped account must not create a worker or issue getUpdates").toEqual(
        [],
      );
    } finally {
      await lifetime.close();
    }
  });
});
