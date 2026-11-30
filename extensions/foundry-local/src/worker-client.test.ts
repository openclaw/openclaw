import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { FoundryLocalError } from "./protocol.js";
import { FoundryWorkerClient } from "./worker-client.js";

const clients: FoundryWorkerClient[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(clients.splice(0).map((client) => client.stop()));
    cleanup();
    vi.unstubAllEnvs();
  }),
);

type FixtureEvent = { kind: string; pid: number; model?: string };

function fixture(preflight: () => Promise<void> = async () => {}) {
  const dir = tempDirs.make("openclaw-foundry-client-");
  const entry = path.join(dir, "worker.mjs");
  const eventsPath = path.join(dir, "events.jsonl");
  const release = path.join(dir, "release");
  fs.writeFileSync(eventsPath, "");
  fs.writeFileSync(
    entry,
    `
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ ...event, pid: process.pid }) + '\\n');
process.on('disconnect', () => process.exit(0));
process.on('message', async (request) => {
  record({ kind: request.kind, model: request.model });
  if (request.kind === 'list') {
    process.send({ kind: 'models', models: [{ id: String(process.pid), alias: String(Boolean(process.env.FOUNDRY_CLIENT_TEST_SECRET)) }] });
  }
  if (request.kind === 'download') {
    if (request.model === 'wait') return;
    process.send({ kind: 'progress', percent: 50 });
    process.send({ kind: 'downloaded' });
  }
  if (request.kind !== 'ensure') return;
  if (request.model === 'missing') { process.send({ kind: 'error', code: 'model-not-cached', detail: 'missing' }); return; }
  if (request.model === 'exit') process.exit(7);
  if (request.model === 'wait') {
    while (!fs.existsSync(${JSON.stringify(release)})) await delay(20);
  }
  process.send({ kind: 'ready', baseUrl: 'http://127.0.0.1:1/' + process.pid });
});
`,
  );
  const client = new FoundryWorkerClient({
    workerUrl: pathToFileURL(entry),
    config: { libraryPath: dir, dataDir: dir },
    preflight,
  });
  clients.push(client);
  const events = (kind?: string): FixtureEvent[] =>
    fs
      .readFileSync(eventsPath, "utf8")
      .split("\n")
      .flatMap((line): FixtureEvent[] => (line ? [JSON.parse(line)] : []))
      .filter((event) => kind === undefined || event.kind === kind);
  // Polls on real timers: vi.waitFor would advance the client's fake watchdog timers.
  const waitFor = async (kind: string, model?: string) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const found = events(kind).find((event) => model === undefined || event.model === model);
      if (found) {
        return found;
      }
      await delay(20);
    }
    throw new Error(`fixture did not receive ${kind}`);
  };
  return { client, events, waitFor, release: () => fs.writeFileSync(release, "") };
}

// Windows PIDs can exceed the URL port range, so the fixture reports its PID as the path.
const pidOf = (baseUrl: string) => Number(new URL(baseUrl).pathname.slice(1));
const expectDead = (pid: number) =>
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
const rejectsCode = (operation: Promise<unknown>, code: string) =>
  expect(operation).rejects.toMatchObject({ code });

it("reuses one warm worker, preserves worker error codes, and excludes inherited secrets", async () => {
  vi.stubEnv("FOUNDRY_CLIENT_TEST_SECRET", "synthetic");
  const { client, events } = fixture();
  const first = await client.ensure("a");
  first.release("complete");
  await rejectsCode(client.ensure("missing"), "model-not-cached");
  const progress: number[] = [];
  await client.download("a", { onProgress: (percent) => progress.push(percent) });
  const [listed] = await client.listCached();
  const second = await client.ensure("b");
  second.release("complete");
  expect(pidOf(second.baseUrl)).toBe(pidOf(first.baseUrl));
  expect(listed).toEqual({ id: String(pidOf(first.baseUrl)), alias: "false" });
  expect(progress).toEqual([50]);
  expect(events("init")).toHaveLength(1);
});

it("starts no worker when preflight fails", async () => {
  const { client, events } = fixture(async () => {
    throw new FoundryLocalError("runtime-missing");
  });
  await rejectsCode(client.ensure("a"), "runtime-missing");
  expect(events()).toEqual([]);
});

it("rejects aborted queued and active work at once, then drains the active slot", async () => {
  const { client, events, waitFor, release } = fixture();
  const active = new AbortController();
  const queued = new AbortController();
  const held = client.ensure("wait", active.signal);
  const pending = client.ensure("queued", queued.signal);
  await waitFor("ensure", "wait");
  queued.abort(new Error("queued aborted"));
  active.abort(new Error("active aborted"));
  await expect(pending).rejects.toThrow("queued aborted");
  await expect(held).rejects.toThrow("active aborted");
  await waitFor("cancel");
  const next = client.ensure("after");
  // The worker still owns the native call, so the next request waits for it to finish.
  await delay(100);
  expect(events("ensure").map((event) => event.model)).toEqual(["wait"]);
  release();
  await expect(next).resolves.toMatchObject({ baseUrl: expect.any(String) });
  expect(events("ensure").map((event) => event.model)).toEqual(["wait", "after"]);
});

it("bounds pending work, counting the held model lease", async () => {
  const { client, waitFor, release } = fixture();
  const held = Array.from({ length: 4 }, () => client.ensure("wait"));
  await waitFor("ensure", "wait");
  await rejectsCode(client.ensure("overflow"), "busy");
  release();
  for (const pending of held) {
    (await pending).release("complete");
  }
});

it("keeps the model leased until its generation releases it", async () => {
  const { client, events } = fixture();
  const first = await client.ensure("a");
  const second = client.ensure("b");
  // A different model must not reach the worker (and unload "a") while "a" is generating.
  await delay(100);
  expect(events("ensure").map((event) => event.model)).toEqual(["a"]);
  first.release("complete");
  const next = await second;
  first.release("complete");
  const third = client.ensure("c");
  await delay(100);
  // A stale release from the earlier generation does not free the current lease.
  expect(events("ensure").map((event) => event.model)).toEqual(["a", "b"]);
  next.release("complete");
  (await third).release("complete");
  expect(events("ensure").map((event) => event.model)).toEqual(["a", "b", "c"]);
});

it("recovers with a fresh worker after the worker exits", async () => {
  const { client } = fixture();
  const leased = await client.ensure("a");
  leased.release("complete");
  const first = pidOf(leased.baseUrl);
  await rejectsCode(client.ensure("exit"), "runtime");
  const fresh = await client.ensure("a");
  fresh.release("complete");
  const second = pidOf(fresh.baseUrl);
  expect(second).not.toBe(first);
  expectDead(first);
});

it("stop cancels queued and active work, ends the worker, and refuses new work", async () => {
  const { client, waitFor } = fixture();
  const held = client.ensure("wait");
  const queued = client.ensure("a");
  const { pid } = await waitFor("ensure", "wait");
  await Promise.all([
    rejectsCode(held, "cancelled"),
    rejectsCode(queued, "cancelled"),
    client.stop(),
  ]);
  expectDead(pid);
  await rejectsCode(client.ensure("a"), "cancelled");
});

it("recycles the worker after an abandoned generation before another model loads", async () => {
  const { client, events } = fixture();
  const first = await client.ensure("a");
  const second = client.ensure("b");
  first.release("abandoned");
  const next = await second;
  // Server-side generation may still be running, so "b" never shares the old worker.
  expectDead(pidOf(first.baseUrl));
  expect(pidOf(next.baseUrl)).not.toBe(pidOf(first.baseUrl));
  expect(events("ensure").map((event) => [event.model, event.pid])).toEqual([
    ["a", pidOf(first.baseUrl)],
    ["b", pidOf(next.baseUrl)],
  ]);
  next.release("complete");
});

it("recycles a worker whose abandoned native call never answers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { client, waitFor } = fixture();
  const controller = new AbortController();
  const held = client.ensure("wait", controller.signal);
  const { pid } = await waitFor("ensure", "wait");
  controller.abort(new Error("caller gone"));
  await expect(held).rejects.toThrow("caller gone");
  const next = client.ensure("after");
  await vi.advanceTimersByTimeAsync(10_000);
  const fresh = await next;
  expect(pidOf(fresh.baseUrl)).not.toBe(pid);
  expectDead(pid);
  fresh.release("complete");
});

it("times out a hung load without a caller signal, then serves the next caller", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { client, waitFor } = fixture();
  const held = client.ensure("wait");
  const { pid } = await waitFor("ensure", "wait");
  const timedOut = rejectsCode(held, "timeout");
  await vi.advanceTimersByTimeAsync(300_000);
  const next = client.ensure("after");
  await vi.advanceTimersByTimeAsync(300_000);
  await timedOut;
  await vi.advanceTimersByTimeAsync(10_000);
  const fresh = await next;
  expect(pidOf(fresh.baseUrl)).not.toBe(pid);
  fresh.release("complete");
});

it("times out a hung download without a caller signal, then recycles the worker", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { client, waitFor } = fixture();
  const held = client.download("wait");
  const { pid } = await waitFor("download", "wait");
  const timedOut = rejectsCode(held, "timeout");
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  await timedOut;
  await waitFor("cancel");
  await vi.advanceTimersByTimeAsync(10_000);
  const [listed] = await client.listCached();
  expect(Number(listed?.id)).not.toBe(pid);
  expectDead(pid);
});

it("expires a queued call without a caller signal without sending it or stopping the active one", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { client, events, waitFor } = fixture();
  const active = client.download("wait");
  void active.catch(() => undefined);
  const { pid } = await waitFor("download", "wait");
  const queued = client.listCached();
  const expired = expect(queued).rejects.toMatchObject({
    code: "timeout",
    detail: expect.stringContaining("never sent"),
  });
  await vi.advanceTimersByTimeAsync(120_000);
  await expired;
  expect(events("list")).toEqual([]);
  expect(events("cancel")).toEqual([]);
  expect(() => process.kill(pid, 0)).not.toThrow();
});

it("poisons the client when a recycled worker cannot be confirmed stopped", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { client, waitFor } = fixture();
  clients.splice(clients.indexOf(client), 1);
  const kill = vi.spyOn(ChildProcess.prototype, "kill").mockReturnValue(true);
  const controller = new AbortController();
  const held = client.ensure("wait", controller.signal);
  const { pid } = await waitFor("ensure", "wait");
  const queued = client.ensure("after");
  controller.abort(new Error("caller gone"));
  await expect(held).rejects.toThrow("caller gone");
  const poisoned = rejectsCode(queued, "stop-unconfirmed");
  await vi.advanceTimersByTimeAsync(20_000);
  await poisoned;
  await rejectsCode(client.ensure("a"), "stop-unconfirmed");
  await rejectsCode(client.stop(), "stop-unconfirmed");
  kill.mockRestore();
  process.kill(pid, "SIGKILL");
});
