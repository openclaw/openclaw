import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionCostSummary } from "../infra/session-cost-usage.js";
import {
  ABOVE_EARLY_MARK,
  ABOVE_TRIGGER,
  DELEGATE,
  PAID,
  SUMMARY_CHARGE,
  createBackgroundCompactionHarness,
  helperResult,
  withRuntimeConfig,
} from "./background-compaction.test-support.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  held,
  helperReplies,
  refused,
  stored,
  compactions,
  send,
  fill,
  until,
  settled,
  start,
  useSharedGateway,
  compact,
  billedSummaries,
  prefix,
  runWaitForHelpersCase,
  runEditedLaterMessageCase,
} = createBackgroundCompactionHarness();

describe("shared default restart gateway (200k)", () => {
  useSharedGateway();

  it.each([
    ["tagged", "before a restart"],
    ["tagged", "once it was ready after a restart"],
  ] as const)(
    "applies the summary after a later message was %s %s",
    (edit, moment) => runEditedLaterMessageCase(edit, moment),
    180_000,
  );

  it("applies a summary that was ready before a restart", async () => {
    await start();
    const key = "agent:main:restarted";
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await chat.restart();
    promptCacheKeepWarmState.held.clear();
    requests.length = 0;
    await send(key, "Asked after the restart", ABOVE_TRIGGER);
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);
});

describe("shared paid gateway (200k)", () => {
  useSharedGateway({ price: PAID });

  it.each(["rpc", "command"])(
    "compacts on request from the cached history (%s)",
    async (route) => {
      fx.price = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
      await start();
      const key = `agent:main:manual-cached-${route}`;
      fx.summaries = "write";
      await fill(key, 100_000);
      await waitForSessionMaintenance(key);
      const answered = prefix(answers.at(-1)!);
      await (route === "rpc" ? compact(key) : sendChatAndWait(chat.client, key, "/compact"));
      expect(requests).toEqual(["answer", "summary"]);
      const summary = prefix(summaryBodies[0]!);
      expect(summary.system).toEqual(answered.system);
      expect(summary.tools).toEqual(answered.tools);
      expect(summary.messages.slice(0, answered.messages.length)).toEqual(answered.messages);
      expect(compactions(key)).toBe(1);
      expect(await billedSummaries(key)).toEqual([
        expect.objectContaining({
          usage: expect.objectContaining({
            input: 10,
            cacheRead: 99_890,
            cacheWrite: 100,
            cost: expect.objectContaining({
              input: expect.closeTo(0.00005),
              cacheRead: expect.closeTo(0.049945, 5),
              cacheWrite: expect.closeTo(0.000625, 5),
            }),
          }),
        }),
      ]);
    },
    180_000,
  );

  it("records a cached summary reply that broke off", async () => {
    fx.price = PAID;
    await start();
    const key = "agent:main:manual-broken";
    await fill(key, 100_000);
    await waitForSessionMaintenance(key);
    fx.summaries = "break once";
    expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
    expect(requests).toEqual(["answer", "summary", "summary"]);
    const billed = await billedSummaries(key);
    expect(billed).toEqual([
      expect.objectContaining({
        usage: { cost: expect.objectContaining({ ...SUMMARY_CHARGE, status: "partial" }) },
      }),
      expect.objectContaining({
        usage: expect.objectContaining({
          cacheRead: 99_890,
          output: 20,
          cost: expect.objectContaining(SUMMARY_CHARGE),
        }),
      }),
    ]);
    const { sessionId } = stored(key)!;
    const total = await loadSessionCostSummary({
      agentId: "main",
      sessionId,
      sessionTarget: {
        agentId: "main",
        sessionKey: key,
        sessionId,
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      config: {},
    });
    expect(total?.cacheReadCost).toBeCloseTo(((2 * 890 + 3 * 99_890) * 0.5) / 1_000_000, 5);
    expect(total?.missingCostEntries).toBe(1);
  }, 180_000);

  it.each(["before the next one", "while it arrives"])(
    "records a paid summary reply when the compaction is stopped %s",
    async (moment) => {
      fx.price = PAID;
      await start();
      const sessionKey = `agent:main:manual-stopped-${moment.replaceAll(" ", "-")}`;
      await fill(sessionKey, 100_000);
      await waitForSessionMaintenance(sessionKey);
      const stalls = moment === "while it arrives";
      fx.summaries = stalls ? "stall" : "hold";
      const { runId } = await chat.client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "/compact",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      if (stalls) {
        await until(() => expect(requests).toEqual(["answer", "summary"]));
        await sleep(1_000);
      } else {
        await until(() => expect(held).toHaveLength(1));
        fx.summaries = "unusable";
        held.shift()?.();
        fx.summaries = "hold";
        await until(() => expect(requests).toEqual(["answer", "summary", "summary"]));
      }
      await chat.client.request("chat.abort", { sessionKey, runId });
      await vi.waitFor(
        async () =>
          expect(await billedSummaries(sessionKey)).toEqual([
            expect.objectContaining({
              usage: expect.objectContaining({ cost: expect.objectContaining(SUMMARY_CHARGE) }),
            }),
          ]),
        { timeout: 20_000, interval: 100 },
      );
      expect(compactions(sessionKey)).toBe(0);
    },
    180_000,
  );
});

describe("isolated helper and window-limit cases", () => {
  it.each([
    [1, "without a restart"],
    [2, "without a restart"],
  ] as const)(
    "summarizes behind a turn that waits for %i helper(s) and keeps their results in full %s",
    (count, moment) => runWaitForHelpersCase(count, moment),
    180_000,
  );

  it.each([[2, "with a restart before the trigger"]] as const)(
    "summarizes behind a turn that waits for %i helper(s) and keeps their results in full %s",
    (count, moment) => runWaitForHelpersCase(count, moment),
    180_000,
  );

  it("summarizes behind a turn once when that summary fails, and the helper still reports back", async () => {
    fx.helpers = 1;
    fx.summaries = "fail";
    await start();
    const key = "agent:main:waits-while-summary-fails";
    await send(key, "First question", 1_000);
    await send(key, "Second question", 1_000);
    requests.length = 0;
    await send(key, DELEGATE, ABOVE_EARLY_MARK);
    await until(() => expect(helperReplies.size).toBe(1));
    await until(() => expect(requests).toEqual(["summary"]));
    await settled();
    expect(requests).toEqual(["summary"]);

    helperReplies.get(1)!();
    helperReplies.delete(1);
    await until(() =>
      expect(answers.at(-1)).toContain(JSON.stringify(helperResult(1)).slice(1, -1)),
    );
    expect(answers.at(-1)).toContain("First question");
    expect(compactions(key)).toBe(0);
  }, 180_000);

  it("answers the next message as before when the provider counts the output against the window", async () => {
    fx.maxTokens = 32_000;
    await start();
    const run = (enabled: boolean) =>
      withRuntimeConfig(
        (config) => ({
          ...config,
          agents: {
            ...config.agents,
            defaults: {
              ...config.agents?.defaults,
              compaction: enabled ? undefined : { idle: false },
            },
          },
        }),
        async () => {
          fx.countsOutput = false;
          fx.summaries = "write";
          const key = `agent:main:counts-output-${enabled}`;
          await send(key, "First question", 1_000);
          await send(key, "Second question", 1_000);
          requests.length = 0;
          refused.length = 0;
          fx.countsOutput = true;
          await send(key, "Third question", 168_000);
          fx.measured = 169_000;
          if (enabled) {
            await until(() => expect(refused).toHaveLength(1));
          }
          await waitForSessionMaintenance(key);
          await settled();
          const ahead = [...refused];
          const paused = promptCacheKeepWarmState.earlyPausedUntil.size;
          requests.length = 0;
          await send(key, "Next question", 169_000);
          return { ahead, paused, next: [...requests], compactions: compactions(key) };
        },
      );
    const off = await run(false);
    const on = await run(true);
    expect(off).toEqual({
      ahead: [],
      paused: 0,
      next: ["summary", "answer"],
      compactions: 1,
    });
    expect(on).toEqual({ ...off, ahead: ["summary"], paused: 1 });
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  }, 240_000);
});
