import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import {
  ABOVE_EARLY_MARK,
  ABOVE_TRIGGER,
  createBackgroundCompactionHarness,
} from "./background-compaction.test-support.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  held,
  stored,
  compactions,
  send,
  fill,
  until,
  settled,
  start,
  useSharedGateway,
  summaryReady,
  lastHeld,
  runStaleReadySummaryNotesCase,
} = createBackgroundCompactionHarness();

describe("shared memory gateway (200k)", () => {
  useSharedGateway({ plugins: "memory" });

  it("saves notes after the reply so the request at the trigger waits for nothing", async () => {
    await start("memory");
    const key = "agent:main:notes";
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() =>
      expect(requests.toSorted((left, right) => left.localeCompare(right))).toEqual([
        "answer",
        "notes",
        "summary",
      ]),
    );
    await settled();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("tries the notes once for a summary that several replies waited beside", async () => {
    await start("memory");
    const key = "agent:main:notes-tried-once";
    fx.notes = "fail";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await send(key, "Asked during the summary", ABOVE_EARLY_MARK);
    await send(key, "Asked again during the summary", ABOVE_EARLY_MARK);
    held.shift()?.();
    await settled();
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await waitForSessionMaintenance(key);
    await sleep(1_000);
    await waitForSessionMaintenance(key);
    expect(stored(key)?.memoryFlush).toMatchObject({ kind: "failed", failureCount: 1 });
  }, 180_000);

  it("tries due notes once for a reply that also starts a summary", async () => {
    await start("memory");
    const key = "agent:main:due-notes-tried-once";
    fx.notes = "fail";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await until(() => expect(held).toHaveLength(1));
    held.shift()?.();
    await settled();
    await sleep(1_000);
    await waitForSessionMaintenance(key);
    expect(stored(key)?.memoryFlush).toMatchObject({ kind: "failed", failureCount: 1 });
    expect(stored(key)?.idleSummary).toBeUndefined();
  }, 180_000);

  it("saves notes only once after an earlier failure", async () => {
    await start("memory");
    const key = "agent:main:notes-recovered";
    fx.summaries = "write";
    fx.notes = "fail";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await waitForSessionMaintenance(key);
    fx.notes = "write";
    await send(key, "Next question", ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    expect(stored(key)?.memoryFlush).toBeUndefined();
    requests.length = 0;
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    await waitForSessionMaintenance(key);
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("writes the summary and saves notes at the limit that a larger reply reserve sets", async () => {
    fx.summaries = "write";
    await start("memory");
    const key = "agent:main:reserve";
    await fs.writeFile(
      path.join(resolveAgentDir({}, "main"), "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1_000, reserveTokens: 50_000 } }),
    );
    await fill(key, 130_000);
    await until(() =>
      expect(requests.toSorted((left, right) => left.localeCompare(right))).toEqual([
        "answer",
        "notes",
        "summary",
      ]),
    );
  }, 180_000);

  it.each(["is stale"] as const)(
    "saves notes again when the ready summary %s",
    (state) => runStaleReadySummaryNotesCase(state),
    180_000,
  );

  it("saves notes again with a second early summary", async () => {
    await start("memory");
    const key = "agent:main:second-notes";
    const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
    fx.summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await summaryReady(key);
    lastHeld(lookups).result.firstKeptEntryId = "not-in-this-history";
    requests.length = 0;
    await send(key, "Asked after the summary became stale", ABOVE_EARLY_MARK);
    await until(() => expect(requests).toEqual(["answer", "summary", "notes"]));
    await summaryReady(key);
    await send(key, "Asked with the new summary ready", ABOVE_TRIGGER);
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("does not retry given-up notes when the ready summary no longer matches the history", async () => {
    await start("memory");
    const key = "agent:main:stale-given-up";
    const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
    fx.summaries = "write";
    fx.notes = "fail";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    for (const failures of [2, 3]) {
      await waitForSessionMaintenance(key);
      await send(key, `Question after ${failures} failures`, ABOVE_EARLY_MARK);
      await until(() => expect(requests.filter((kind) => kind === "notes")).toHaveLength(failures));
    }
    await summaryReady(key);
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    await sleep(2_000);
    await settled();
    lastHeld(lookups).result.firstKeptEntryId = "not-in-this-history";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    await sleep(3_000);
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("asks for no notes again when a reply over the limit already saved them", async () => {
    await start("memory");
    const key = "agent:main:notes-before-compacting";
    fx.summaries = "fail";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ kind: "succeeded" }));
    await settled();
    await waitForSessionMaintenance(key);
    fx.summaries = "write";
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    await sleep(3_000);
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("answers a message that arrives while notes are saved, and saves them afterwards", async () => {
    await start("memory");
    const key = "agent:main:message-during-notes";
    fx.summaries = "fail";
    fx.notes = "hold";
    await fill(key, ABOVE_TRIGGER);
    await until(() => expect(held).toHaveLength(1));
    fx.summaries = "write";
    fx.notes = "write";
    requests.length = 0;
    await send(key, "Asked during the notes", ABOVE_TRIGGER);
    expect(requests).toContain("answer");
    expect(held).toHaveLength(1);
    await until(() => expect(requests.filter((kind) => kind === "notes")).toHaveLength(1));
    await waitForSessionMaintenance(key);
    expect(stored(key)?.memoryFlush?.kind).not.toBe("failed");
  }, 180_000);

  it("saves no early notes for a chat that started over during the summary", async () => {
    await start("memory");
    const key = "agent:main:restarted-chat";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await chat.client.request("sessions.reset", { key });
    await settled();
    expect(held).toHaveLength(1);
    requests.length = 0;
    await send(key, "A new start", 5_000);
    await sleep(2_000);
    expect(requests).toEqual(["answer"]);
    expect(stored(key)?.memoryFlush?.compactionCount).toBeUndefined();
  }, 180_000);

  it("keeps the normal notes timing when the early summary fails", async () => {
    await start("memory");
    const key = "agent:main:failed-notes";
    fx.summaries = "fail";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(requests).toContain("summary"));
    await settled();
    await sleep(2_000);
    expect(requests).not.toContain("notes");
    expect(stored(key)?.memoryFlush?.compactionCount).toBeUndefined();
  }, 180_000);

  it("saves notes that are already due while the summary is still being written", async () => {
    await start("memory");
    await fill("agent:main:due-notes", ABOVE_TRIGGER);
    await until(() => expect(requests).toContain("notes"));
    await until(() => expect(held).toHaveLength(1));
  }, 180_000);

  it("saves notes once when the chat reaches the trigger during the summary", async () => {
    await start("memory");
    const key = "agent:main:notes-once";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    fx.measured = 5_000;
    const next = sendChatAndWait(
      chat.client,
      key,
      `Asked at the trigger ${"detail ".repeat(25_000)}`,
      AbortSignal.timeout(120_000),
    );
    await sleep(1_000);
    held.shift()?.();
    await next;
    await settled();
    await until(() => expect(requests).toContain("notes"));
    await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
    await sleep(2_000);
    await waitForSessionMaintenance(key);
    expect(requests.toSorted((left, right) => left.localeCompare(right))).toEqual([
      "answer",
      "answer",
      "notes",
      "summary",
    ]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("keeps a summary over a restart only after its notes are saved", async () => {
    await start("memory");
    const key = "agent:main:notes-before-restart";
    fx.summaries = "write";
    fx.notes = "hold";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await settled();
    expect(requests).toEqual(["answer", "summary", "notes"]);
    expect(stored(key)?.idleSummary).toBeUndefined();
    fx.notes = "write";
    held.shift()?.();
    await waitForSessionMaintenance(key);
    expect(stored(key)?.idleSummary).toBeDefined();
    await chat.restart();
    promptCacheKeepWarmState.held.clear();
    requests.length = 0;
    await send(key, "Asked after the restart", ABOVE_TRIGGER);
    await waitForSessionMaintenance(key);
    await send(key, "Asked at the trigger", 5_000);
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["answer", "answer"]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("saves notes that a restart stopped before it replaces the history", async () => {
    await start("memory");
    const key = "agent:main:notes-stopped";
    fx.summaries = "write";
    fx.notes = "hold";
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await settled();
    fx.notes = "write";
    await chat.restart();
    promptCacheKeepWarmState.held.clear();
    expect(stored(key)?.idleSummary).toBeUndefined();
    requests.length = 0;
    await send(key, "Asked after the restart", ABOVE_EARLY_MARK);
    await until(() =>
      expect({
        requests: requests.toSorted((left, right) => left.localeCompare(right)),
        stored: Boolean(stored(key)?.idleSummary),
      }).toEqual({
        requests: ["answer", "notes", "summary"],
        stored: true,
      }),
    );
  }, 180_000);

  it("stores the summary once failed notes are given up for this compaction", async () => {
    await start("memory");
    const key = "agent:main:notes-given-up";
    fx.summaries = "write";
    fx.notes = "fail";
    await fill(key, ABOVE_EARLY_MARK);
    for (const failureCount of [1, 2]) {
      await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount }));
      await waitForSessionMaintenance(key);
      expect(stored(key)?.idleSummary).toBeUndefined();
      await send(key, "Next question", ABOVE_EARLY_MARK);
    }
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    expect(stored(key)?.memoryFlush).toEqual({ kind: "succeeded", compactionCount: 0 });
    await chat.restart();
    promptCacheKeepWarmState.held.clear();
    fx.notes = "write";
    await send(key, "Asked after the restart", ABOVE_TRIGGER);
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it.each(["is stale after a restart"] as const)(
    "saves notes again when the ready summary %s",
    (state) => runStaleReadySummaryNotesCase(state),
    180_000,
  );
});

describe("isolated startup settings", () => {
  it("saves no notes after a silent turn without an early summary", async () => {
    fx.background = false;
    await start("memory");
    fx.answerText = "NO_REPLY";
    await fill("agent:main:silent-notes", ABOVE_TRIGGER);

    fx.answerText = "Short answer.";
    for (const text of ["First question", "Second question"]) {
      await send("agent:main:visible-notes", text, 1_000);
    }
    await send("agent:main:visible-notes", "Third question", ABOVE_TRIGGER);
    await until(() => expect(requests.at(-1)).toBe("notes"));
    expect(requests).toEqual(["answer", "answer", "answer", "answer", "notes"]);
  }, 180_000);

  it("keeps the normal notes timing when no early summary can be written", async () => {
    fx.retention = "none";
    await start("memory");
    const key = "agent:main:uncached";
    await fill(key, ABOVE_EARLY_MARK);
    await send(key, "Next question", ABOVE_EARLY_MARK);
    await sleep(2_000);
    expect(requests).toEqual(["answer", "answer"]);
    expect(stored(key)?.memoryFlush?.compactionCount).toBeUndefined();
  }, 180_000);
});
