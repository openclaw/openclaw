import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { buildMockOpenAiResponsesProvider } from "../../src/gateway/test-openai-responses-model.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import {
  connectRestartClient,
  restartModelConfig,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "../../test/gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "expect-lane": { type: "string" },
    count: { type: "string", default: "26" },
    service: { type: "string", default: "3000" },
    rounds: { type: "string", default: "2" },
    probes: { type: "string", default: "4" },
    steady: { type: "boolean" },
    profile: { type: "boolean" },
  },
});
const expectedLane = values["expect-lane"];
assert(
  expectedLane === "cron-nested" || expectedLane === "internal-event",
  "Set --expect-lane to cron-nested (baseline) or internal-event (candidate)",
);
const baseline = expectedLane === "cron-nested";
const build = {
  info: JSON.parse(await readFile("dist/build-info.json", "utf8")) as unknown,
  entrySha256: createHash("sha256")
    .update(await readFile("dist/entry.js"))
    .digest("hex"),
  node: process.version,
};
assert(values.output);
const output = path.resolve(values.output);
assert(!existsSync(output), "Use a fresh output folder");
await mkdir(output, { recursive: true });
const count = Number(values.count);
const service = Number(values.service);
const rounds = Number(values.rounds);
const probes = Number(values.probes);
for (const n of [count, service, rounds, probes]) {
  assert(Number.isSafeInteger(n) && n > 0);
}
const signal = AbortSignal.timeout(270_000);
const failure = createDeferredCore<never>();
void failure.promise.catch(() => {});
const wait = <T>(p: Promise<T>) => withinTest(Promise.race([failure.promise, p]), signal);
type Lane = { lane: string; activeCount: number; queuedCount: number; maxConcurrent: number };
type Request = {
  key: string;
  sent: number;
  arrived?: number;
  replied?: number;
  settled?: number;
  tool?: boolean;
};
const requests = new Map<string, Request>();
let barrier = createDeferredCore();
let ordinal = 0;
const reservation = await reserveTestPortListener({
  offsets: [0],
  signal,
  createListener: () =>
    restartProviderServer(failure, async (_, response, body) => {
      const id = ++ordinal;
      const tag = /STUDY_(?:EVENT|CHAT|CRON)_\d+_\d+/.exec(JSON.stringify(body.input))?.[0];
      const tools = restartToolNames(body);
      const reply = (text: string) =>
        writeOpenAiResponsesText(response, { text, responseId: "r" + id, messageId: "m" + id });
      if (!tag || tools.length === 0) {
        if (body.stream === false) {
          writeRestartJsonText(response, "Lane fixture", String(id));
        } else {
          reply("Lane fixture");
        }
        return;
      }
      const record = requests.get(tag);
      assert(record, "Unrecognized request " + tag);
      record.arrived ??= Date.now();
      if (tag.startsWith("STUDY_CRON") && !record.tool) {
        record.tool = true;
        const name = tools.includes("cron") ? "cron" : "dispatch_action";
        assert(tools.includes(name));
        const args = { action: "record_result", outcome: "done", summary: "DONE_" + tag };
        writeRestartToolCall(
          response,
          tag,
          name,
          name === "cron" ? args : { id: "cron", args },
          id,
        );
        return;
      }
      if (tag.startsWith("STUDY_EVENT")) {
        await barrier.promise;
        const spread = values.steady ? (Number(tag.split("_").at(-1)) % 7) * 150 : 0;
        await delay(service + spread, undefined, { signal });
      }
      assert(!record.replied, "Duplicate output " + tag);
      record.replied = Date.now();
      reply("DONE_" + tag);
    }),
});
const model = buildMockOpenAiResponsesProvider(
  "http://127.0.0.1:" + reservation.claim.port + "/v1",
);
const metrics = path.join(output, "sample");
const instance = await createOpenClawTestInstance({
  name: "event-lane",
  entrypoint: [
    ...(values.profile ? ["--cpu-prof", "--cpu-prof-dir=" + output] : []),
    "--import",
    path.resolve("scripts/tsx.mjs"),
    "--import",
    path.resolve("scripts/perf/internal-event-lane-preload.ts"),
    "dist/entry.js",
  ],
  config: {
    ...restartModelConfig(model, undefined, { maxConcurrent: 64, timeoutSeconds: 120 }),
    update: { checkOnStart: false },
    browser: { enabled: false },
    discovery: { mdns: { mode: "off" } },
    plugins: { enabled: false },
    cron: { enabled: true },
    hooks: { enabled: false },
    tools: { allow: ["cron"], codeMode: { enabled: false } },
    diagnostics: { enabled: true },
  },
  env: { ...restartResumeEnv, OPENCLAW_SKIP_CRON: undefined, OPENCLAW_EVENT_LANE_SAMPLE: metrics },
  state: { layout: "split" },
  signal,
  startTimeoutMs: 120_000,
  gracefulShutdownTimeoutMs: 30_000,
});
const quantiles = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  const p = (q: number) => s[Math.ceil(q * s.length) - 1];
  return { n: s.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: s.at(-1) };
};
let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
const result: unknown[] = [];
const until = async (predicate: () => Promise<boolean>, name: string) => {
  const start = Date.now();
  while (!(await wait(predicate()))) {
    if (Date.now() - start > 90_000) {
      throw new Error("No progress at " + name);
    }
    await delay(75, undefined, { signal });
  }
};
try {
  await instance.startGateway();
  const rpc = (client = await connectRestartClient(
    instance,
    { deviceAuthScope: instance.url, sharedStateMode: "read-only" },
    signal,
  ));
  const pid = instance.child?.pid;
  assert(pid);
  console.log("ready", pid);
  const lanes = async () =>
    (await rpc.request<{ lanes: Lane[] }>("diagnostics.lanes", {})).lanes.filter((l) =>
      ["main", "cron-nested", "internal-event", "cron"].includes(l.lane),
    );
  const newRequest = (tag: string, key: string) => {
    const r: Request = { key, sent: Date.now() };
    requests.set(tag, r);
    return r;
  };
  const history = async (tag: string) => {
    const r = requests.get(tag)!;
    await until(async () => {
      const h = await rpc.request<{
        sessionInfo: { hasActiveRun: boolean };
        messages: { role?: string; content?: unknown }[];
      }>("chat.history", { sessionKey: r.key });
      if (h.sessionInfo.hasActiveRun) {
        return false;
      }
      const hits = h.messages.filter(
        (m) => m.role === "assistant" && JSON.stringify(m.content)?.includes("DONE_" + tag),
      );
      assert(hits.length <= 1, "Duplicate assistant marker " + tag);
      return hits.length === 1;
    }, "history " + tag);
    r.settled = Date.now();
  };
  for (let round = 0; round < rounds; round++) {
    const tagList = (kind: string, n: number) =>
      Array.from({ length: n }, (_, i) => "STUDY_" + kind + "_" + round + "_" + i);
    const events = tagList("EVENT", count);
    const chats = tagList("CHAT", probes);
    const jobs = tagList("CRON", probes);
    const key = (tag: string) => "agent:main:dashboard:" + tag.toLowerCase().replaceAll("_", "-");
    const jobIds = new Map<string, string>();
    barrier = createDeferredCore();
    for (const tag of [...events, ...chats]) {
      await rpc.request("sessions.create", { key: key(tag), agentId: "main" });
    }
    for (const tag of jobs) {
      const job = await rpc.request<{ id: string }>("cron.add", {
        name: tag,
        agentId: "main",
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() + 3600000).toISOString() },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: tag, timeoutSeconds: 90 },
        delivery: { mode: "none" },
      });
      jobIds.set(tag, job.id);
    }
    const signalMetrics = async (suffix: string) => {
      process.kill(pid, "SIGWINCH");
      await until(async () => existsSync(metrics + "-" + round + suffix), "sample " + suffix);
    };
    const prepared = await lanes();
    assert.equal(
      prepared.some((lane) => lane.lane === "internal-event"),
      !baseline,
      "Unexpected Gateway build",
    );
    console.log("prepared", round, JSON.stringify(prepared));
    await signalMetrics(".ready");
    const start = Date.now();
    const admissions = Promise.all(
      events.map(async (tag) => {
        newRequest(tag, key(tag));
        const ack = await rpc.request<{ ok: boolean }>(
          "system-event",
          { sessionKey: key(tag), text: tag, wake: true },
          { timeoutMs: 60000 },
        );
        assert(ack.ok);
      }),
    );
    void admissions.catch(failure.reject);
    let occupied: Lane[] = [];
    let seen = -1;
    await until(async () => {
      occupied = await lanes();
      const current = occupied
        .filter((l) => l.lane === "cron-nested" || l.lane === "internal-event")
        .reduce((n, l) => n + l.activeCount + l.queuedCount, 0);
      if (current !== seen) {
        console.log("admission", round, Date.now() - start, current);
        seen = current;
      }
      return current === count;
    }, "admission");
    await wait(admissions);
    const eventLane: Lane | undefined = occupied.find((lane) => lane.lane === expectedLane);
    assert(eventLane);
    assert.equal(eventLane.maxConcurrent, baseline ? 16 : 32);
    assert.equal(eventLane.activeCount + eventLane.queuedCount, count);
    if (values.steady) {
      const active = Math.min(count, eventLane.maxConcurrent);
      await until(
        async () => events.filter((tag) => requests.get(tag)?.arrived).length === active,
        "provider occupancy",
      );
      occupied = await lanes();
      const full: Lane | undefined = occupied.find((lane) => lane.lane === expectedLane);
      assert(full);
      assert.equal(full.activeCount, active);
      assert.equal(full.queuedCount, count - active);
    }
    const ready = Date.now();
    console.log("occupied", JSON.stringify(occupied));
    const crons = jobs.map(async (tag) => {
      const id = jobIds.get(tag)!;
      const r = newRequest(tag, id);
      const started = await rpc.request<{ enqueued: boolean; runId: string }>(
        "cron.run",
        { id, mode: "force" },
        { timeoutMs: 90000 },
      );
      assert(started.enqueued && started.runId);
      await until(async () => r.replied !== undefined, "cron result " + tag);
      await until(async () => {
        const h = await rpc.request<{ entries: { status: string; summary?: string }[] }>(
          "cron.runs",
          { id, limit: 2 },
        );
        if (!h.entries.length) {
          return false;
        }
        assert.equal(h.entries.length, 1);
        assert.equal(h.entries[0]?.status, "ok");
        assert(h.entries[0]?.summary?.includes("DONE_" + tag), "Unexpected cron result " + tag);
        return true;
      }, "cron " + tag);
      r.settled = Date.now();
    });
    const turns = chats.map(async (tag) => {
      newRequest(tag, key(tag));
      const { runId } = await rpc.request<{ runId: string }>(
        "chat.send",
        { sessionKey: key(tag), message: tag, idempotencyKey: randomUUID() },
        { expectFinal: false, timeoutMs: 60000 },
      );
      const final = await rpc.request<{ status: string }>(
        "agent.wait",
        { runId, timeoutMs: 60000 },
        { timeoutMs: 65000 },
      );
      assert.equal(final.status, "ok");
      await history(tag);
    });
    const interactive = Promise.all([...turns, ...crons]);
    void interactive.catch(failure.reject);
    barrier.resolve();
    await wait(interactive);
    console.log("probes settled", round, Date.now() - ready);
    await until(async () => events.every((tag) => requests.get(tag)?.replied), "event replies");
    await until(
      async () => (await lanes()).every((l) => l.activeCount + l.queuedCount === 0),
      "settlement",
    );
    const elapsed = Date.now() - start;
    await signalMetrics(".json");
    for (const tag of events) {
      await history(tag);
    }
    const m = JSON.parse(await readFile(metrics + "-" + round + ".json", "utf8")) as {
      database: { wait: number; execute: number }[];
      lanes: { lane: string; waitMs: number }[];
      loopP99: number;
      loopMax: number;
      cpuMs: number;
      threadMs: number;
      peakRss: number;
      load: number[];
    };
    const { database, lanes: dequeues, ...resources } = m;
    assert(database.length > 0, "missing database observations");
    const dequeued = (lane: string) => dequeues.filter((item) => item.lane === lane).length;
    assert.equal(dequeued("cron-nested"), probes + (baseline ? count : 0));
    assert.equal(dequeued("internal-event"), baseline ? 0 : count);
    assert.equal(dequeued("main"), probes);
    const times = (tags: string[]) => {
      const toModelMs: number[] = [];
      const toHistoryMs: number[] = [];
      for (const tag of tags) {
        const r = requests.get(tag)!;
        assert(r.arrived && r.replied && r.settled);
        toModelMs.push(r.arrived - r.sent);
        // The fixture holds event replies until the probes are submitted.
        // Only their arrival at the model measures real startup latency.
        if (tags !== events) {
          toHistoryMs.push(r.settled - r.sent);
        }
      }
      return {
        toModel: quantiles(toModelMs),
        ...(toHistoryMs.length ? { toHistory: quantiles(toHistoryMs) } : {}),
        samples: { toModelMs, toHistoryMs },
      };
    };
    const data = {
      round,
      expectedLane,
      build,
      steady: values.steady ?? false,
      count,
      service,
      probes,
      elapsed,
      admitMs: ready - start,
      occupied,
      resources,
      dbWait: quantiles(database.map((x) => x.wait)),
      dbWork: quantiles(database.map((x) => x.execute)),
      queue: Object.fromEntries(
        [...new Set(dequeues.map((x) => x.lane))].map((name) => [
          name,
          quantiles(dequeues.filter((x) => x.lane === name).map((x) => x.waitMs)),
        ]),
      ),
      event: times(events),
      chat: times(chats),
      cron: times(jobs),
    };
    result.push(data);
    console.log("RESULT", JSON.stringify(data));
    await writeFile(path.join(output, "results.json"), JSON.stringify(result, null, 2));
  }
} finally {
  barrier.resolve();
  await runQaGatewayFixture(
    async () => {},
    () => client?.stopAndWait(),
    () => instance.cleanup(),
    async () => reservation.listener.closeAllConnections(),
    reservation.releaseListener,
    reservation.claim.release,
  );
}
