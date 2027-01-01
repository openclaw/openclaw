import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { runPromptCacheKeepWarm, startEarlySummary } from "../agents/prompt-cache-keep-warm.js";
import * as sessionFork from "../agents/session-fork-run.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { GatewayScheduler } from "../infra/gateway-scheduler.js";
import * as memoryState from "../plugins/memory-state.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import {
  OTHER_MODEL,
  createBackgroundCompactionHarness,
} from "./background-compaction.test-support.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  notesBodies,
  held,
  compactionPhases,
  stored,
  compactions,
  send,
  fill,
  until,
  settled,
  start,
  useSharedGateway,
  runIdleSummary,
  overlapIdleSummary,
  inFlightIdleSummary,
  summaryReady,
  compact,
  prefix,
  summaryKeys,
  answerKeys,
} = createBackgroundCompactionHarness();

describe("shared memory idle gateway (400k)", () => {
  useSharedGateway({ plugins: "memory", contextWindow: 400_000 });

  it("uses an idle summary that a new message arrived beside", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-overlap";
    const { idle } = await overlapIdleSummary(key);
    held.shift()?.();
    await idle;
    await until(() =>
      expect({
        requests: requests.toSorted((left, right) => left.localeCompare(right)),
        early: promptCacheKeepWarmState.summaries.size,
        stored: Boolean(stored(key)?.idleSummary),
      }).toEqual({
        requests: ["answer", "answer", "notes", "summary"],
        early: 0,
        stored: true,
      }),
    );
    await send(key, "Asked with the summary ready", 345_000);
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer"]);
    expect(answers.at(-1)).toContain("Asked during the idle summary");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it.each(["from memory", "after a restart"])(
    "returns to a direct chat with its own memory provider on the idle summary, %s",
    async (origin) => {
      fx.contextWindow = 400_000;
      await start("memory");
      const key = `agent:main:idle-owner-notes-${origin.replaceAll(" ", "-")}`;
      fx.summaries = "write";
      await fill(key, 250_000);
      requests.length = 0;
      const provider = vi
        .spyOn(memoryState, "getMemoryProviderRuntime")
        .mockReturnValue({ open: async () => ({ provider: null }) });
      const { idle } = await runIdleSummary(key);
      await idle;
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
      await waitForSessionMaintenance(key);
      provider.mockRestore();
      expect(requests).toEqual(["summary"]);
      if (origin === "after a restart") {
        promptCacheKeepWarmState.held.clear();
      }
      vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
      requests.length = 0;
      await send(key, "Asked two hours later", 20_000);
      await until(() => expect(requests).toEqual(["answer", "notes"]));
      await waitForSessionMaintenance(key);
      for (const body of [answers.at(-1), notesBodies.at(-1)]) {
        expect(body).toContain("carried-by-checkpoint");
        expect(body).toContain("Asked two hours later");
        expect(body).toContain("[m:1 User] First question");
        expect(body?.split("First question")).toHaveLength(2);
      }
      expect(notesBodies.at(-1)).toContain("lasting-fact-from-history");
      expect(compactions(key)).toBe(1);
      expect(stored(key)?.idleSummary).toBeUndefined();
      requests.length = 0;
      await send(key, "Asked right after", 21_000);
      await waitForSessionMaintenance(key);
      expect(requests).toEqual(["answer"]);
    },
    180_000,
  );

  it("applies an idle summary without waiting for its failed notes and saves them afterwards", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-notes-failed";
    fx.summaries = "write";
    fx.notes = "fail";
    await fill(key, 250_000);
    const { idle } = await runIdleSummary(key);
    await idle;
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await waitForSessionMaintenance(key);
    await send(key, "Asked with the summary ready", 345_000);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 2 }));
    await waitForSessionMaintenance(key);
    fx.notes = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    await until(() => expect(requests).toEqual(["answer", "notes"]));
    await waitForSessionMaintenance(key);
    expect(stored(key)?.idleSummary).toBeUndefined();
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("saves notes again when an early summary replaces an idle one", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:early-replaces";
    fx.summaries = "write";
    await fill(key, 160_000);
    requests.length = 0;
    const { idle } = await runIdleSummary(key);
    await idle;
    await until(() => expect(requests).toEqual(["summary", "notes"]));
    await summaryReady(key);
    requests.length = 0;
    await send(key, "Asked much later", 300_000);
    await until(() => expect(requests).toEqual(["answer", "summary", "notes"]));
    await summaryReady(key);
  }, 180_000);

  it("saves notes again when an idle summary replaces the early one", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-replaces";
    fx.summaries = "write";
    await fill(key, 300_000);
    await summaryReady(key);
    await send(key, "Asked with the summary ready", 310_000);
    await sleep(2_000);
    await settled();
    requests.length = 0;
    const { idle } = await runIdleSummary(key);
    await idle;
    await until(() => expect(requests).toEqual(["summary", "notes"]));
    await summaryReady(key);
  }, 180_000);

  it("stops an idle summary when the chat starts over", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-reset";
    const other = "agent:main:idle-reset-other";
    await fill(other, 120_000);
    const waiting = promptCacheKeepWarmState.candidates.get(`main\0${other}`)!;
    waiting.dueAtMs = Infinity;
    await fill(key, 250_000);
    requests.length = 0;
    const { idle } = await runIdleSummary(key);
    await until(() => expect(held).toHaveLength(1));
    waiting.dueAtMs = 0;
    const ping = runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
    waiting.dueAtMs = Infinity;
    await ping;
    expect(requests).toEqual(["summary", "ping"]);
    await chat.client.request("sessions.reset", { key });
    await idle;
    expect(held).toHaveLength(1);
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    expect(stored(key)?.idleSummary).toBeUndefined();
  }, 180_000);

  it("stops an idle summary for a chat that started over just before it was sent", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-reset-before-send";
    await fill(key, 250_000);
    const original = sessionFork.runSessionFork;
    const fork = vi
      .spyOn(sessionFork, "runSessionFork")
      .mockImplementationOnce(async (params, settle) => {
        await chat.client.request("sessions.reset", { key });
        return await original(params, settle);
      });
    const { idle } = await runIdleSummary(key);
    let ended = false;
    void idle.finally(() => (ended = true));
    await until(() =>
      expect({ forks: fork.mock.calls.length, ended }).toEqual({ forks: 1, ended: true }),
    );
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    expect(stored(key)?.idleSummary).toBeUndefined();
  }, 180_000);

  it("stops an idle summary when background summaries are turned off while it is written", async () => {
    const key = "agent:main:idle-turned-off";
    const { idle } = await inFlightIdleSummary(key);
    const config = getRuntimeConfig();
    setRuntimeConfigSnapshot({
      ...config,
      agents: {
        ...config.agents,
        defaults: { ...config.agents?.defaults, compaction: { idle: false } },
      },
    });
    try {
      await runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
      await idle;
      expect(held).toHaveLength(1);
      await sleep(2_000);
      await waitForSessionMaintenance(key);
      expect(requests).not.toContain("notes");
      expect(stored(key)?.idleSummary).toBeUndefined();
    } finally {
      setRuntimeConfigSnapshot(config);
    }
  }, 180_000);

  it("applies the running idle summary when a message reaches the trigger", async () => {
    const key = "agent:main:idle-and-turn";
    const { idle } = await inFlightIdleSummary(key);
    fx.summaries = "write";
    fx.measured = 5_000;
    requests.length = 0;
    compactionPhases.length = 0;
    const next = sendChatAndWait(
      chat.client,
      key,
      `Asked at the trigger ${"detail ".repeat(60_000)}`,
      AbortSignal.timeout(120_000),
    );
    await until(() => expect(compactionPhases).toEqual(["start"]));
    await sleep(1_000);
    expect(requests).not.toContain("summary");
    held.shift()?.();
    await next;
    await idle;
    expect(requests).not.toContain("summary");
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("recovers a rejected message with the idle summary that is being written", async () => {
    const key = "agent:main:idle-and-rejected";
    const { idle } = await inFlightIdleSummary(key);
    fx.summaries = "write";
    requests.length = 0;
    fx.overflows = 1;
    const next = send(key, "Asked past the limit", 5_000);
    await until(() => expect(fx.overflows).toBe(0));
    await sleep(2_000);
    expect(requests).not.toContain("summary");
    held.shift()?.();
    await next;
    await idle;
    expect(requests).not.toContain("summary");
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked past the limit");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("still stops an idle summary on a reset after a compaction stopped waiting for it", async () => {
    const key = "agent:main:idle-joined-then-stopped";
    const { idle } = await inFlightIdleSummary(key);
    const summary = promptCacheKeepWarmState.summaries.get(`main\0${key}`);
    const stopped = new AbortController();
    const joined = startEarlySummary(
      { ...promptCacheKeepWarmState.candidates.get(`main\0${key}`)! },
      stopped.signal,
      { route: summary!.route, authProfileId: undefined, onUsage: () => {} },
    );
    await until(() => expect(summary?.early).toBe(true));
    stopped.abort();
    await joined;
    expect(promptCacheKeepWarmState.summaries.get(`main\0${key}`)).toBe(summary);
    expect(summary?.early).toBeUndefined();
    let ended = false;
    void idle.finally(() => (ended = true));
    await chat.client.request("sessions.reset", { key });
    await until(() => expect(ended).toBe(true));
    expect(promptCacheKeepWarmState.summaries.size).toBe(0);
  }, 180_000);

  it.each(["right after the switch", "after a reply from the new model"])(
    "stops the previous model's idle summary when it compacts on request, %s",
    async (moment) => {
      const key = `agent:main:idle-other-model-${moment.replaceAll(" ", "-")}`;
      const { idle } = await inFlightIdleSummary(key);
      let ended = false;
      void idle.finally(() => (ended = true));
      fx.summaries = "write";
      const { provider } = promptCacheKeepWarmState.summaries.get(`main\0${key}`)!.route;
      await chat.client.request("sessions.patch", { key, model: `${provider}/${OTHER_MODEL}` });
      if (moment !== "right after the switch") {
        await send(key, "Asked on the new model", 250_000);
      }
      requests.length = 0;
      const work = compact(key);
      await until(() => expect(requests).toEqual(["summary"]));
      expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
      expect(await work).toMatchObject({ ok: true, compacted: true });
      await until(() => expect(ended).toBe(true));
      expect(held).toHaveLength(1);
      expect(requests).toEqual(["summary"]);
      expect(compactions(key)).toBe(1);
      expect(stored(key)?.idleSummary).toBeUndefined();
    },
    180_000,
  );

  it.each(["in the same pass", "in a later pass"])(
    "pings another chat while an idle summary is written, %s",
    async (pass) => {
      fx.contextWindow = 400_000;
      await start("memory");
      const key = `agent:main:idle-beside-${pass.replaceAll(" ", "-")}`;
      const other = `${key}-other`;
      await fill(key, 250_000);
      await fill(other, 120_000);
      const waiting = promptCacheKeepWarmState.candidates.get(`main\0${other}`)!;
      waiting.dueAtMs = Infinity;
      requests.length = 0;
      const samePass = pass === "in the same pass";
      const { idle } = await runIdleSummary(key, samePass ? waiting : undefined);
      await until(() => expect(held).toHaveLength(1));
      let later: Promise<number> | undefined;
      if (!samePass) {
        waiting.dueAtMs = 0;
        later = runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
      }
      await until(() =>
        expect(requests.toSorted((left, right) => left.localeCompare(right))).toEqual([
          "ping",
          "summary",
        ]),
      );
      expect(held).toHaveLength(1);
      held.shift()?.();
      await Promise.all([idle, later]);
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    },
    180_000,
  );

  it("stops an idle summary on shutdown", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-shutdown";
    await fill(key, 250_000);
    const shutdown = new AbortController();
    const { idle } = await runIdleSummary(key, undefined, shutdown.signal);
    await until(() => expect(held).toHaveLength(1));
    requests.length = 0;
    shutdown.abort();
    await idle;
    expect(held).toHaveLength(1);
    expect(promptCacheKeepWarmState.summaries.size).toBe(0);
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    expect(stored(key)?.idleSummary).toBeUndefined();
    await waitForSessionMaintenance(key);
    expect(requests).toEqual([]);
  }, 180_000);

  it("compacts on request at once while another chat's idle summary is written", async () => {
    const other = "agent:main:idle-holds-the-queue";
    const key = "agent:main:manual-beside-idle";
    fx.contextWindow = 400_000;
    await start("memory");
    await fill(key, 100_000);
    const answered = prefix(answers.at(-1)!);
    await waitForSessionMaintenance(key);
    promptCacheKeepWarmState.candidates.get(`main\0${key}`)!.dueAtMs = Infinity;
    await fill(other, 250_000);
    const { idle } = await runIdleSummary(other);
    await until(() => expect(held).toHaveLength(1));
    fx.summaries = "write";
    requests.length = 0;
    summaryBodies.length = 0;
    const work = compact(key);
    await vi.waitFor(() => expect(requests).toContain("summary"), {
      timeout: 10_000,
      interval: 20,
    });
    expect(await work).toMatchObject({ ok: true, compacted: true });
    const summary = prefix(summaryBodies[0]!);
    expect(summary.system).toEqual(answered.system);
    expect(summary.tools).toEqual(answered.tools);
    expect(summary.messages.slice(0, answered.messages.length)).toEqual(answered.messages);
    expect(compactions(key)).toBe(1);
    expect(held).toHaveLength(1);
    held.shift()?.();
    await idle;
    await until(() => expect(stored(other)?.idleSummary).toBeDefined());
  }, 180_000);

  it.each(["ends in time", "outlasts the cache"])(
    "writes one idle summary at a time when the first one %s",
    async (first) => {
      fx.contextWindow = 400_000;
      await start("memory");
      const key = `agent:main:idle-first-${first.replaceAll(" ", "-")}`;
      const second = `${key}-second`;
      await fill(second, 250_000);
      await fill(key, 250_000);
      promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs = Infinity;
      const { idle } = await runIdleSummary(key);
      await until(() => expect(held).toHaveLength(1));
      requests.length = 0;
      const waiting = await runIdleSummary(second);
      await waiting.idle;
      expect(requests).toEqual([]);
      const next = promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs - Date.now();
      expect(next).toBeGreaterThan(0);
      expect(next).toBeLessThanOrEqual(15_000);
      if (first === "outlasts the cache") {
        vi.setSystemTime(Date.now() + 60_000);
      }
      fx.summaries = "write";
      held.shift()?.();
      await idle;
      await waitForSessionMaintenance(key);
      requests.length = 0;
      promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs = 0;
      await runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
      await promptCacheKeepWarmState.summaries.get(`main\0${second}`)?.idle;
      await waitForSessionMaintenance(second);
      expect(requests.includes("summary")).toBe(first === "ends in time");
      expect(Boolean(stored(second)?.idleSummary)).toBe(first === "ends in time");
    },
    180_000,
  );

  it("saves notes once that a restart stopped beside an idle summary", async () => {
    fx.contextWindow = 400_000;
    await start("memory");
    const key = "agent:main:idle-notes-stopped";
    fx.summaries = "write";
    fx.notes = "hold";
    await fill(key, 250_000);
    const { idle } = await runIdleSummary(key);
    await idle;
    await until(() => expect(held).toHaveLength(1));
    expect(stored(key)?.idleSummary).toMatchObject({ notesOwed: true });
    fx.notes = "write";
    vi.useRealTimers();
    markGatewayRestartDraining();
    await chat.restart();
    promptCacheKeepWarmState.held.clear();
    requests.length = 0;
    expect(stored(key)?.idleSummary).toMatchObject({ notesOwed: true });
    await send(key, "Asked after the restart", 330_000);
    await waitForSessionMaintenance(key);
    await send(key, "Asked with the summary ready", 345_000);
    await waitForSessionMaintenance(key);
    await send(key, "Asked at the trigger", 5_000);
    await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
    await waitForSessionMaintenance(key);
    expect(requests.filter((kind) => kind === "notes")).toHaveLength(1);
    expect(compactions(key)).toBe(1);
  }, 180_000);
});

describe("shared non-memory idle gateway (400k)", () => {
  useSharedGateway({ contextWindow: 400_000 });

  it("keeps other chats going when the provider refuses one idle summary as too long", async () => {
    fx.contextWindow = 400_000;
    await start();
    const key = "agent:main:idle-too-long";
    fx.summaries = "too long";
    await fill(key, 250_000);
    const { idle } = await runIdleSummary(key);
    await idle;
    expect(requests).toEqual(["answer", "summary"]);
    expect([...promptCacheKeepWarmState.providerBackoffUntil.keys()]).toEqual([]);
    expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1);
  }, 180_000);

  it("stops an idle summary that an early one waits for when the chat starts over", async () => {
    fx.contextWindow = 400_000;
    await start();
    const key = "agent:main:idle-overlap-reset";
    const { idle } = await overlapIdleSummary(key);
    await chat.client.request("sessions.reset", { key });
    await idle;
    await settled();
    expect(held).toHaveLength(1);
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    expect(stored(key)?.idleSummary).toBeUndefined();
  }, 180_000);

  it("writes an early summary while another chat's idle summary is written", async () => {
    const other = "agent:main:idle-beside-early";
    const key = "agent:main:early-beside-idle";
    fx.contextWindow = 400_000;
    await start();
    await fill(key, 100_000);
    promptCacheKeepWarmState.candidates.get(`main\0${key}`)!.dueAtMs = Infinity;
    await fill(other, 250_000);
    const { idle } = await runIdleSummary(other);
    await until(() => expect(held).toHaveLength(1));
    await send(key, "Asked beside the idle summary", 300_000);
    await until(() => expect(held).toHaveLength(2));
    for (const finish of held.splice(0)) {
      finish();
    }
    await idle;
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await until(() => expect(stored(other)?.idleSummary).toBeDefined());
  }, 180_000);
});

describe("late return with a utility model (400k)", () => {
  useSharedGateway({ plugins: "memory", contextWindow: 400_000, utility: true });

  const leaveForTwoHours = async (key: string) => {
    fx.contextWindow = 400_000;
    fx.utility = true;
    await start("memory");
    await send(key, `Oldest question ${"detail ".repeat(60_000)} end-of-oldest`, 70_000);
    await send(key, `Older question ${"detail ".repeat(60_000)}`, 130_000);
    await fill(key, 250_000);
    await waitForSessionMaintenance(key);
    await chat.reconnectClient();
    vi.spyOn(GatewayScheduler.prototype, "now").mockImplementation(() => vi.getRealSystemTime());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60_000 });
    requests.length = 0;
    answers.length = 0;
    summaryBodies.length = 0;
  };
  const summaryModels = () =>
    summaryBodies.map((body) => (JSON.parse(body) as { model: string }).model);

  it("answers from a summary that the utility model wrote", async () => {
    const key = "agent:main:late-return";
    await leaveForTwoHours(key);
    fx.summaries = "write";
    await send(key, "Asked two hours later", 20_000);
    expect(requests.slice(0, 2)).toEqual(["summary", "answer"]);
    expect(summaryModels()).toEqual([OTHER_MODEL]);
    expect(summaryKeys).toEqual([expect.any(String)]);
    expect(answerKeys[0]).toBe(summaryKeys[0]);
    expect(summaryBodies[0]).toContain("end-of-oldest");
    expect(summaryBodies[0]).toContain("Second question");
    expect(answers[0]).toContain("carried-by-checkpoint");
    expect(answers[0]).toContain("Asked two hours later");
    expect(answers[0]).not.toContain("end-of-oldest");
    expect(compactions(key)).toBe(1);
    const manager = await SessionManager.openAsync({
      agentId: "main",
      sessionKey: key,
      sessionId: stored(key)!.sessionId,
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    });
    expect(manager.getEntries().findLast((entry) => entry.type === "compaction")).toMatchObject({
      __openclaw: { idle: true },
    });

    await until(() => expect(requests).toEqual(["summary", "answer", "notes"]));
    expect(notesBodies[0]).toContain("lasting-fact-from-history");
    await waitForSessionMaintenance(key);
    expect(stored(key)?.idleSummary).toBeUndefined();
    requests.length = 0;
    await send(key, "Asked right after", 21_000);
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["answer"]);
  }, 180_000);

  it("answers from an excerpt when the utility model fails", async () => {
    const key = "agent:main:late-return-failed";
    await leaveForTwoHours(key);
    fx.summaries = "fail";
    await send(key, "Asked two hours later", 20_000);
    expect(summaryModels()).toEqual([OTHER_MODEL]);
    expect(answers).toHaveLength(1);
    expect(answers[0]).not.toContain("carried-by-checkpoint");
    expect(answers[0]).toContain("Earlier messages omitted.");
    expect(answers[0]).not.toContain("end-of-oldest");
    expect(answers[0]).toContain("Third question");
    expect(answers[0]).toContain("Asked two hours later");
    expect(compactions(key)).toBe(0);

    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked right after", 21_000);
    expect(requests).toEqual(["answer"]);
  }, 180_000);

  it("asks for the summary again when the connection drops", async () => {
    const key = "agent:main:late-return-disconnect";
    await leaveForTwoHours(key);
    fx.summaries = "disconnect once";
    await send(key, "Asked two hours later", 20_000);
    expect(requests.slice(0, 3)).toEqual(["summary", "summary", "answer"]);
    expect(summaryModels()).toEqual([OTHER_MODEL, OTHER_MODEL]);
    expect(answers[0]).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("keeps the history of notes that are still due at a second late return", async () => {
    const key = "agent:main:late-return-twice";
    await leaveForTwoHours(key);
    fx.summaries = "write";
    fx.notes = "fail";
    await send(key, "Asked two hours later", 250_000);
    await until(() => expect(requests).toEqual(["summary", "answer", "notes"]));
    await waitForSessionMaintenance(key);
    const owed = stored(key)?.idleSummary?.source.entryId;
    expect(owed).toBeDefined();
    await send(key, `Worked on ${"detail ".repeat(110_000)}`, 250_000);
    await waitForSessionMaintenance(key);
    expect(stored(key)?.idleSummary?.source.entryId).toBe(owed);

    fx.notes = "hold";
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    requests.length = 0;
    await send(key, "Asked the next day", 20_000);
    await until(() => expect(requests).toEqual(["answer", "notes"]));
    expect(answers.at(-1)).toContain("Earlier messages omitted.");
    expect(stored(key)?.idleSummary?.source.entryId).toBe(owed);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("answers from an excerpt when keep-warm is off", async () => {
    const key = "agent:main:late-return-disabled";
    fx.keepWarm = false;
    await leaveForTwoHours(key);
    fx.summaries = "write";
    await send(key, "Asked two hours later", 20_000);
    expect(summaryBodies).toEqual([]);
    expect(answers[0]).toContain("Earlier messages omitted.");
    expect(compactions(key)).toBe(0);
  }, 180_000);

  it("does not ask for lasting facts when memory notes are off", async () => {
    const key = "agent:main:late-return-no-notes";
    fx.memoryNotes = false;
    await leaveForTwoHours(key);
    fx.summaries = "write";
    await send(key, "Asked two hours later", 20_000);
    expect(summaryModels()).toEqual([OTHER_MODEL]);
    expect(summaryBodies[0]).not.toContain("## Lasting facts");
    expect(answers[0]).toContain("carried-by-checkpoint");
  }, 180_000);
});
