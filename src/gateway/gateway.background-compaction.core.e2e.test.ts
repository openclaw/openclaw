import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../agents/prompt-cache-keep-warm-candidates.js";
import { startEarlySummary, takeCompactionSummary } from "../agents/prompt-cache-keep-warm.js";
import * as sessionFork from "../agents/session-fork-run.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as hostMemory from "../infra/host-memory.js";
import { encodePngRgb } from "../media/png-encode.js";
import { getBackgroundWorkSnapshot } from "../process/background-work.js";
import {
  ABOVE_EARLY_MARK,
  ABOVE_TRIGGER,
  BELOW_EARLY_MARK,
  WINDOW,
  createBackgroundCompactionHarness,
} from "./background-compaction.test-support.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  held,
  pendingEarlySummaries,
  compactionPhases,
  stored,
  compactions,
  send,
  fill,
  until,
  settled,
  start,
  useSharedGateway,
  compact,
  fillWithSummary,
  runEditedLaterMessageCase,
  expectReusedPrefix,
} = createBackgroundCompactionHarness();

describe("shared default gateway (200k)", () => {
  useSharedGateway();

  it("answers during the summary and applies it when the chat reaches the trigger", async () => {
    await start();
    const key = "agent:main:continues";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));

    await send(key, "Asked during the summary", ABOVE_EARLY_MARK);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(answers.at(-1)).toContain("First question");

    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    expect(answers.at(-1)).not.toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(0);

    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer", "answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("[m:1 User] First question");
    expect(answers.at(-1)).toContain("Asked during the summary");
    expect(answers.at(-1)).toContain("Asked with the summary ready");
    expect(compactions(key)).toBe(1);
    const applied = (
      await SessionManager.openAsync({
        agentId: "main",
        sessionKey: key,
        sessionId: stored(key)!.sessionId,
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      })
    )
      .getEntries()
      .findLast((entry) => entry.type === "compaction");
    expect(applied).toMatchObject({ tokensBefore: expect.any(Number) });
    expect(applied?.type === "compaction" && applied.tokensBefore).toBeGreaterThan(170_000);
    expect(applied?.type === "compaction" && applied["__openclaw"]).not.toHaveProperty("idle");
    await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
    expect(chat.errors).toEqual([]);
  }, 180_000);

  const limitStoredHistory = (maxBytes = 800_000) => {
    vi.spyOn(SessionManager.prototype, "getHistoryGuardLimits").mockReturnValue({
      maxBytes,
      maxEvents: 10_000,
    });
    fx.answerText = Array.from({ length: 550 }, () => randomUUID()).join(" ");
  };
  const sendUntil = async (key: string, reached: () => boolean) => {
    for (let turn = 1; turn <= 25 && !reached(); turn++) {
      await send(key, `Question ${turn}`, BELOW_EARLY_MARK);
      await waitForSessionMaintenance(key);
      await until(() => expect(held.length > 0 || pendingEarlySummaries.size === 0).toBe(true));
    }
    expect(reached()).toBe(true);
  };

  it.each([
    ["a later message", 800_000],
    ["the reply before it", 390_000],
  ])(
    "has the summary ready when %s takes the stored history to its size limit",
    async (_, max) => {
      await start();
      const key = `agent:main:large-history-${max}`;
      limitStoredHistory(max);
      fx.summaries = "write";
      await sendUntil(key, () => requests.includes("summary"));
      expect(compactions(key)).toBe(0);
      expect(compactionPhases).toEqual([]);
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());

      await sendUntil(key, () => compactions(key) > 0);
      expect(requests.filter((kind) => kind === "summary")).toHaveLength(1);
      expect(answers.at(-1)).toContain("carried-by-checkpoint");
      expect(answers.at(-1)).toContain("[m:1 User] Question 1");
      expect(compactions(key)).toBe(1);
      expect(chat.errors).toEqual([]);
    },
    180_000,
  );

  it("waits at the size limit for a summary that is still being written", async () => {
    await start();
    const key = "agent:main:large-history-waits";
    limitStoredHistory();
    const reached = sendUntil(key, () => compactions(key) > 0);
    void reached.catch(() => {});
    await vi.waitFor(() => expect(requests).toContain("summary"), 60_000);
    expect(compactionPhases).toEqual([]);

    await vi.waitFor(() => expect(compactionPhases).toEqual(["start"]), 60_000);
    expect(compactions(key)).toBe(0);
    held.shift()?.();
    await reached;
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(1);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(chat.errors).toEqual([]);
  }, 180_000);

  it("writes a new summary when too much was stored after the one that is ready", async () => {
    await start();
    const key = "agent:main:large-history-after";
    limitStoredHistory();
    fx.summaries = "write";
    await sendUntil(key, () => requests.includes("summary"));
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    fx.answerText = Array.from({ length: 12_000 }, () => randomUUID()).join(" ");
    await send(key, "Asked for a very long answer", BELOW_EARLY_MARK);
    fx.answerText = "Short answer.";
    await send(key, "Asked after the long answer", 5_000);
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(2);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
    expect(chat.errors).toEqual([]);
  }, 180_000);

  it("still summarizes for the token limit when recent messages fill most of the size limit", async () => {
    await start();
    const key = "agent:main:near-both-limits";
    vi.spyOn(SessionManager.prototype, "isNearHistoryGuard").mockReturnValue(true);
    vi.spyOn(SessionManager.prototype, "fitsHistoryGuardFrom").mockReturnValue(false);
    await fillWithSummary(key);
    await send(key, "Asked at the token limit", ABOVE_TRIGGER);
    await send(key, "Asked past the token limit", 5_000);
    expect(requests).toEqual(["answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("does not wait for a running summary that would keep too much", async () => {
    await start();
    const key = "agent:main:large-history-outgrown";
    limitStoredHistory();
    await sendUntil(key, () => held.length > 0);
    fx.answerText = Array.from({ length: 12_000 }, () => randomUUID()).join(" ");
    await send(key, "Asked for a very long answer", BELOW_EARLY_MARK);
    fx.answerText = "Short answer.";
    fx.summaries = "write";
    await send(key, "Asked after the long answer", 5_000);
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(2);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
    expect(chat.errors).toEqual([]);
  }, 180_000);

  it("goes on without a summary when only its photos reach the stored size limit", async () => {
    fx.summaries = "write";
    await start();
    const key = "agent:main:photos";
    await send(key, "First question", 1_000);
    const target = {
      agentId: "main",
      sessionKey: key,
      sessionId: stored(key)!.sessionId,
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const reply = (await SessionManager.openAsync(target))
      .getEntries()
      .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
    if (reply?.type !== "message" || reply.message.role !== "assistant") {
      throw new Error("The chat has no reply");
    }
    const size = 590;
    const photos = Array.from({ length: 11 }, () =>
      encodePngRgb(randomBytes(size * size * 3), size, size).toString("base64"),
    );
    const manager = await SessionManager.openAsync(target);
    for (const [index, data] of photos.entries()) {
      await manager.appendMessageAsync({
        role: "user",
        content: [
          { type: "text", text: `Photo number ${index}` },
          { type: "image", data, mimeType: "image/png" },
        ],
        timestamp: Date.now(),
      });
      await manager.appendMessageAsync({ ...reply.message, timestamp: Date.now() });
    }
    const sentPhotos = () => photos.map((data) => answers.at(-1)!.includes(data));
    requests.length = 0;

    await send(key, "Asked after the photos", 20_000);
    const cut = answers.at(-1)!;
    expect(requests).toEqual(["answer"]);
    expect(compactions(key)).toBe(0);
    expect(cut).toContain("[image omitted, message ");
    expect(cut).toContain("Photo number 0");
    expect(sentPhotos()[0]).toBe(false);
    expect(sentPhotos().at(-1)).toBe(true);

    await send(key, "Asked right after", 20_000);
    expectReusedPrefix(cut, answers.at(-1)!);
    await chat.restart();
    await send(key, "Asked after a restart", 20_000);
    expectReusedPrefix(cut, answers.at(-1)!);
    expect(requests).toEqual(["answer", "answer", "answer"]);
    const entries = JSON.stringify((await SessionManager.openAsync(target)).getEntries());
    expect(photos.map((data) => entries.includes(data))).not.toContain(false);
  }, 180_000);

  it("summarizes at the size limit when the early summary failed", async () => {
    await start();
    const key = "agent:main:large-history-failed";
    limitStoredHistory();
    fx.summaries = "fail once";
    await sendUntil(key, () => requests.includes("summary"));
    expect(compactions(key)).toBe(0);
    expect(compactionPhases).toEqual([]);
    await sendUntil(key, () => compactions(key) > 0);
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(2);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(chat.errors).toEqual([]);
  }, 180_000);

  it("summarizes behind a turn that ends without a visible reply", async () => {
    await start();
    const key = "agent:main:ends-silently";
    fx.answerText = "NO_REPLY";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(requests).toEqual(["answer", "summary"]));

    fx.answerText = "Short answer.";
    await send(key, "Asked during the summary", ABOVE_TRIGGER);
    expect(compactions(key)).toBe(0);
    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());

    await send(key, "Asked at the trigger", 5_000);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked during the summary");
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(1);
    expect(compactions(key)).toBe(1);
    expect(chat.errors).toEqual([]);
  }, 180_000);

  it.each([
    ["tagged", "while it was written"],
    ["tagged", "once it was ready"],
    ["removed", "while it was written"],
    ["removed", "once it was ready"],
  ] as const)(
    "applies the summary after a later message was %s %s",
    (edit, moment) => runEditedLaterMessageCase(edit, moment),
    180_000,
  );

  it("keeps the provider available when messages arrive while the summary starts", async () => {
    await start();
    const keys = [1, 2, 3, 4, 5, 6].map((index) => `agent:main:quick-${index}`);
    for (const key of keys) {
      await fill(key, ABOVE_EARLY_MARK);
      await send(key, "Sent right away", ABOVE_EARLY_MARK);
      await send(key, "Sent right after that", ABOVE_EARLY_MARK);
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      await until(() => expect(held).toHaveLength(1));
      held.shift()?.();
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    }
  }, 300_000);

  it.each(["before it was sent", "by a local request policy"])(
    "writes the summary after the next reply when the first one failed %s",
    async (failure) => {
      await start();
      const key = `agent:main:unsent-${failure.replaceAll(" ", "-")}`;
      vi.spyOn(sessionFork, "runSessionFork").mockImplementationOnce((params, settle) => {
        if (failure === "before it was sent") {
          return settle({
            ok: false,
            error: new Error("Session transcript changed"),
            cancelled: false,
          });
        }
        params.onExecutionPhase?.({ phase: "runner_entered" });
        params.onExecutionPhase?.({ phase: "model_call_started" });
        return settle({
          ok: false,
          error: new AgentHarnessModelRequestPolicyError(),
          cancelled: false,
        });
      });
      await fill(key, ABOVE_EARLY_MARK);
      await until(() => expect(sessionFork.runSessionFork).toHaveBeenCalled());
      await settled();
      expect(requests).toEqual(["answer"]);
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      await send(key, "Next question", ABOVE_EARLY_MARK);
      await until(() => expect(held).toHaveLength(1));
    },
    180_000,
  );

  it("uses the smaller window that the chat selected", async () => {
    fx.summaries = "write";
    await start();
    const sessionKey = "agent:main:smaller-window";
    await fill(sessionKey, 100_000);
    const candidate = {
      agentId: "main",
      sessionKey,
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const signal = AbortSignal.timeout(60_000);
    expect(await startEarlySummary(candidate, signal)).toBeUndefined();
    await patchSessionEntryCore(candidate, () => ({ contextTokens: 120_000 }));
    const fallback = { provider: "other", model: "fallback" };
    const compacting = { authProfileId: undefined, onUsage: () => {} };
    expect(
      await startEarlySummary(candidate, signal, { ...compacting, route: fallback }),
    ).toBeUndefined();
    expect(requests).toEqual(["answer"]);
    expect(await startEarlySummary(candidate, signal)).toBe(0);
    expect(requests).toEqual(["answer", "summary"]);
  }, 180_000);

  it("waits for the running summary instead of writing a second one", async () => {
    await start();
    const key = "agent:main:waits";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(held).toHaveLength(1));
    const next = send(key, "Asked at the trigger", 5_000);
    await until(() => expect(compactionPhases).toEqual(["start"]));
    expect(requests).toEqual(["answer", "summary"]);
    held.shift()?.();
    await next;
    expect(compactionPhases).toEqual(["start", "end"]);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("summarizes in front of the request when the early summary failed", async () => {
    await start();
    const key = "agent:main:failed";
    fx.summaries = "fail";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(requests).toContain("summary"));
    await settled();
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("keeps other chats going when the provider refuses one early summary as too long", async () => {
    await start();
    const key = "agent:main:too-long";
    fx.summaries = "too long";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
    await settled();
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    fx.summaries = "write";
    const other = "agent:main:other";
    await fill(other, ABOVE_EARLY_MARK);
    await until(() => expect(stored(other)?.idleSummary).toBeDefined());
    requests.length = 0;
    await send(key, "Next question", ABOVE_TRIGGER);
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("leaves a summary that no longer fits beside the history to the next request", async () => {
    await start();
    const key = "agent:main:no-room";
    fx.summaries = "write";
    fx.outputTokens = 4_000;
    await fill(key, WINDOW - 8_500);
    await waitForSessionMaintenance(key);
    await settled();
    expect(requests).toEqual(["answer"]);
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    fx.outputTokens = 20;
    await send(key, "Asked without room", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("does not ask again after each reply when the summary was unusable", async () => {
    await start();
    const key = "agent:main:unusable";
    fx.summaries = "unusable";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
    await settled();
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Next question", ABOVE_TRIGGER);
    await sleep(1_000);
    expect(requests).toEqual(["answer"]);
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("summarizes a chat that was reset after an unusable summary", async () => {
    await start();
    const key = "agent:main:reset-after-unusable";
    fx.summaries = "unusable";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
    await settled();
    await waitForSessionMaintenance(key);
    await chat.client.request("sessions.reset", { key });
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  }, 180_000);

  it("writes the summary while the host is short of memory", async () => {
    vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
    await start();
    const key = "agent:main:pressure";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
  }, 180_000);

  it("counts the reply itself when it checks for an early summary", async () => {
    await start();
    fx.outputTokens = 4_000;
    await fill("agent:main:long-reply", BELOW_EARLY_MARK + 18_000);
    await until(() => expect(held).toHaveLength(1));
  }, 180_000);

  it("writes no summary while the chat is far from the trigger", async () => {
    await start();
    const key = "agent:main:small";
    await fill(key, BELOW_EARLY_MARK);
    await send(key, "Next question", BELOW_EARLY_MARK);
    await sleep(1_000);
    expect(requests).toEqual(["answer", "answer"]);
  }, 180_000);

  it("drops the summary when the chat starts over", async () => {
    await start();
    const key = "agent:main:reset";
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await chat.client.request("sessions.reset", { key });
    await send(key, "A new start", ABOVE_TRIGGER);
    expect(answers.at(-1)).not.toContain("carried-by-checkpoint");
    expect(answers.at(-1)).not.toContain("First question");
  }, 180_000);

  it("applies the summary when the chat returns after the cache expired", async () => {
    await start();
    const key = "agent:main:cold";
    const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await settled();
    const idle = lookups.mock.results.findLast(({ value }) => value)?.value as
      | PromptCacheIdleCompaction
      | undefined;
    idle!.expiresAt = Date.now() - 1;
    await send(key, "Back after a long break", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("summarizes in front of the request when the early summary is still queued", async () => {
    await start();
    const slow = "agent:main:slow";
    const key = "agent:main:queued";
    await fill(slow, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(promptCacheKeepWarmState.summaries.size).toBe(2));
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
    held.shift()?.();
    await until(() => expect(stored(slow)?.idleSummary).toBeDefined());
  }, 180_000);

  it("summarizes in front of the request when a second attempt is queued", async () => {
    await start();
    const other = "agent:main:second-in-line";
    const key = "agent:main:second-attempt";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(held).toHaveLength(1));
    await fill(other, ABOVE_EARLY_MARK);
    await until(() => expect(getBackgroundWorkSnapshot().queuedCount).toBe(1));
    fx.summaries = "unusable";
    held.shift()?.();
    fx.summaries = "hold";
    await until(() => {
      expect(held).toHaveLength(1);
      expect(getBackgroundWorkSnapshot().queuedCount).toBe(1);
    });
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("summarizes in front of a waiting request when the rewrite queues behind another chat", async () => {
    await start();
    const other = "agent:main:rewrite-first";
    const key = "agent:main:rewrite-queued";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(held).toHaveLength(1));
    await fill(other, ABOVE_EARLY_MARK);
    await until(() => expect(getBackgroundWorkSnapshot().queuedCount).toBe(1));
    requests.length = 0;
    const next = send(key, "Asked at the trigger", 5_000);
    await sleep(1_000);
    expect(requests).toEqual([]);
    fx.summaries = "unusable";
    held.shift()?.();
    fx.summaries = "hold";
    await until(() => expect(held).toHaveLength(2));
    for (const finish of held.splice(0)) {
      finish();
    }
    await next;
    expect(requests).toEqual(["summary", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("sends no more pings after a summary that missed the cache", async () => {
    await start();
    const key = "agent:main:cache-miss";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    expect(promptCacheKeepWarmState.candidates.has(`main\0${key}`)).toBe(true);
    fx.cached = false;
    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await settled();
    expect(promptCacheKeepWarmState.candidates.get(`main\0${key}`)?.dueAtMs).toBe(Infinity);
  }, 180_000);

  it("sends no queued summary while its provider is paused", async () => {
    await start();
    await fill("agent:main:paused-first", ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await fill("agent:main:paused-second", ABOVE_EARLY_MARK);
    await until(() => expect(promptCacheKeepWarmState.summaries.size).toBe(2));
    requests.length = 0;
    const [early] = promptCacheKeepWarmState.summaries.values();
    const pausedUntil = Date.now() + 60_000;
    promptCacheKeepWarmState.providerBackoffUntil.set(early!.route.provider, pausedUntil);
    held.shift()?.();
    await settled();
    expect(requests).toEqual([]);
    expect([...promptCacheKeepWarmState.providerBackoffUntil.values()]).toEqual([pausedUntil]);
  }, 180_000);

  it("sends no queued summary after background summaries are turned off", async () => {
    await start();
    await fill("agent:main:first-in-line", ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await fill("agent:main:off-second-in-line", ABOVE_EARLY_MARK);
    await until(() => expect(promptCacheKeepWarmState.summaries.size).toBe(2));
    requests.length = 0;
    const config = getRuntimeConfig();
    setRuntimeConfigSnapshot({
      ...config,
      agents: {
        ...config.agents,
        defaults: { ...config.agents?.defaults, compaction: { idle: false } },
      },
    });
    try {
      held.shift()?.();
      await settled();
      expect(requests).toEqual([]);
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    } finally {
      setRuntimeConfigSnapshot(config);
    }
  }, 180_000);

  it("compacts on request with the summary that is ready", async () => {
    await start();
    const key = "agent:main:manual-ready";
    await fillWithSummary(key);
    expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
    expect(requests).toEqual([]);
    expect(compactions(key)).toBe(1);
    expect(stored(key)?.idleSummary).toBeUndefined();
    await send(key, "Asked afterwards", 5_000);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked afterwards");
  }, 180_000);

  it.each(["on request", "after a rejected message"])(
    "compacts with the summary that is being written, %s",
    async (trigger) => {
      await start();
      const key = `agent:main:joins-${trigger.replaceAll(" ", "-")}`;
      await fill(key, ABOVE_EARLY_MARK);
      await until(() => expect(held).toHaveLength(1));
      requests.length = 0;
      fx.overflows = trigger === "on request" ? 0 : 1;
      const work =
        trigger === "on request" ? compact(key) : send(key, "Asked past the limit", 5_000);
      await sleep(2_000);
      expect(compactions(key)).toBe(0);
      expect(requests).toEqual(trigger === "on request" ? [] : ["answer"]);
      held.shift()?.();
      await work;
      expect(requests).toEqual(trigger === "on request" ? [] : ["answer", "answer"]);
      expect(compactions(key)).toBe(1);
    },
    180_000,
  );

  it("recovers a rejected message with the summary that is ready", async () => {
    await start();
    const key = "agent:main:overflow-ready";
    await fillWithSummary(key);
    fx.overflows = 1;
    await send(key, "Asked past the limit", 5_000);
    expect(requests).toEqual(["answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked past the limit");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it.each([6_000, ABOVE_EARLY_MARK / 2])(
    "writes a new summary when the ready one keeps less than %i recent tokens",
    async (keepRecentTokens) => {
      await start();
      const key = `agent:main:manual-retention-${keepRecentTokens}`;
      await fillWithSummary(key);
      await fs.writeFile(
        path.join(resolveAgentDir({}, "main"), "settings.json"),
        JSON.stringify({ compaction: { keepRecentTokens } }),
      );
      expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
      expect(requests).toEqual(["summary"]);
      expect(compactions(key)).toBe(1);
    },
    180_000,
  );

  it("writes a new summary for a request with instructions", async () => {
    await start();
    const key = "agent:main:manual-focus";
    await fillWithSummary(key);
    summaryBodies.length = 0;
    await sendChatAndWait(chat.client, key, "/compact Focus on the heron");
    expect(requests).toEqual(["summary"]);
    expect(summaryBodies[0]).toContain("Focus on the heron");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("writes no cached summary for a compaction that pays with another profile", async () => {
    await start();
    const sessionKey = "agent:main:manual-profile";
    fx.summaries = "write";
    await fill(sessionKey, 100_000);
    await waitForSessionMaintenance(sessionKey);
    const { modelProvider: provider, model } = stored(sessionKey)!;
    const take = (authProfileId?: string) =>
      takeCompactionSummary({
        candidate: {
          agentId: "main",
          sessionKey,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        },
        route: { provider: provider!, model: model! },
        write: { authProfileId, onUsage: () => {} },
        signal: AbortSignal.timeout(60_000),
        timeoutMs: 60_000,
        onProgress: () => {},
      });
    expect(await take("background:backup")).toBeUndefined();
    expect(requests).toEqual(["answer"]);
    expect(await take()).toBeDefined();
    expect(requests).toEqual(["answer", "summary"]);
  }, 180_000);

  it("writes a cached summary on request while recent messages fill most of the limit", async () => {
    await start();
    const sessionKey = "agent:main:manual-large-history";
    fx.summaries = "write";
    await fill(sessionKey, 100_000);
    await waitForSessionMaintenance(sessionKey);
    vi.spyOn(SessionManager.prototype, "isNearHistoryGuard").mockReturnValue(true);
    vi.spyOn(SessionManager.prototype, "fitsHistoryGuardFrom").mockReturnValue(false);
    const { modelProvider: provider, model } = stored(sessionKey)!;
    const summary = await takeCompactionSummary({
      candidate: {
        agentId: "main",
        sessionKey,
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      route: { provider: provider!, model: model! },
      write: { authProfileId: undefined, onUsage: () => {} },
      signal: AbortSignal.timeout(60_000),
      timeoutMs: 60_000,
      onProgress: () => {},
    });
    expect(summary).toBeDefined();
    expect(requests).toEqual(["answer", "summary"]);
  }, 180_000);

  it("compacts on request after the cached summary failed", async () => {
    await start();
    const key = "agent:main:manual-retry";
    await fill(key, 100_000);
    await waitForSessionMaintenance(key);
    fx.summaries = "fail once";
    expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
    expect(requests).toEqual(["answer", "summary", "summary"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);
});

describe("isolated startup settings", () => {
  it("gives up a silent summary for its own chat only", async () => {
    fx.timeoutSeconds = 2;
    await start();
    const key = "agent:main:silent";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(held).toHaveLength(1));
    await settled();
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1);
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("compacts on request within its timeout while another chat's summary is running", async () => {
    fx.timeoutSeconds = 9;
    await start();
    const key = "agent:main:manual-queued";
    await fill(key, 100_000);
    await waitForSessionMaintenance(key);
    await fill("agent:main:manual-other", ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    fx.summaries = "write";
    expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
    expect(held).toHaveLength(1);
  }, 180_000);
});
