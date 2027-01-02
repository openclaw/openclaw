import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { agentCommand } from "../agents/agent-command.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import * as promptCacheKeepWarm from "../agents/prompt-cache-keep-warm.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import * as memoryFlushSession from "../auto-reply/reply/memory-flush-session.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as sessionEntryReads from "../config/sessions/session-entry-read-runtime.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import {
  ABOVE_EARLY_MARK,
  ABOVE_TRIGGER,
  DELEGATE,
  OTHER_MODEL,
  createBackgroundCompactionHarness,
  type ToolStep,
} from "./background-compaction.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  notesBodies,
  held,
  toolSteps,
  stored,
  compactions,
  send,
  until,
  settled,
  start,
  useSharedGateway,
  expectReusedPrefix,
  maintenanceSettled,
} = createBackgroundCompactionHarness();

const unansweredToolCalls = (body: string) => {
  const blocks = (JSON.parse(body) as { messages: Array<{ content: unknown }> }).messages.flatMap(
    ({ content }) => (Array.isArray(content) ? content.filter(isRecord) : []),
  );
  const answered = new Set(
    blocks
      .filter(
        ({ type, content }) =>
          type === "tool_result" && !JSON.stringify(content).includes("is still running"),
      )
      .map((block) => block.tool_use_id),
  );
  return blocks.filter(({ type, id }) => type === "tool_use" && !answered.has(id));
};
const toolResults = (body: string) =>
  (JSON.parse(body) as { messages: Array<{ content: unknown }> }).messages
    .flatMap(({ content }) => (Array.isArray(content) ? content.filter(isRecord) : []))
    .filter(({ type }) => type === "tool_result")
    .map(({ tool_use_id: id, content }) => {
      const parts = Array.isArray(content) ? content.filter(isRecord) : [{ text: content }];
      return `${String(id)}: ${parts.map(({ text }) => String(text)).join("")}`;
    });
const count = (kind: (typeof requests)[number]) =>
  requests.filter((candidate) => candidate === kind).length;
const summaryAsked = () => until(() => expect(held).toHaveLength(1));
const summaryEnded = async () => {
  await until(() => expect(count("summary")).toBe(1));
  await settled();
};
const finishSummary = async () => {
  await summaryAsked();
  held.shift()?.();
  await settled();
};

const startLongTurn = async (key: string, steps: ToolStep[], lastSize = 5_000) => {
  await send(key, "First question", 1_000);
  await send(key, "Second question", 1_000);
  await maintenanceSettled(key);
  for (const list of [requests, answers, summaryBodies]) {
    list.length = 0;
  }
  toolSteps.push(...steps);
  fx.measured = lastSize;
  const { runId } = await chat.client.request<{ runId: string }>("chat.send", {
    sessionKey: key,
    message: `Long task ${"detail ".repeat(1_200)}`,
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  return runId;
};
const finished = async (runId: string) => {
  const { status } = await chat.client.request<{ status: string }>(
    "agent.wait",
    { runId, timeoutMs: 90_000 },
    { timeoutMs: 95_000 },
  );
  expect(chat.errors).toEqual([]);
  return status;
};
const runLongTurn = async (...args: Parameters<typeof startLongTurn>) => {
  expect(await finished(await startLongTurn(...args))).toBe("ok");
};
const endBeforeSummary = async (key: string) => {
  const runId = await startLongTurn(
    key,
    [{ size: ABOVE_EARLY_MARK }, { size: ABOVE_EARLY_MARK + 1_000, before: summaryAsked }],
    ABOVE_EARLY_MARK + 2_000,
  );
  expect(await finished(runId)).toBe("ok");
  await until(() => expect(stored(key)?.status).toBe("done"));
  await maintenanceSettled(key);
  expect(held).toHaveLength(1);
  return runId;
};
const expireHistory = async (key: string) => {
  expect(stored(key)?.idleSummary).toMatchObject({ applied: true, notesOwed: true });
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  await patchSessionEntryCore({ agentId: "main", sessionKey: key, storePath }, (entry) => ({
    idleSummary: entry.idleSummary && { ...entry.idleSummary, expiresAt: Date.now() - 1 },
  }));
};
const reachTrigger = async (key: string, before: string) => {
  await send(key, before, ABOVE_TRIGGER);
  await send(key, "Asked at the trigger", 5_000);
  expect(answers.at(-1)).toContain(before);
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(unansweredToolCalls(answers.at(-1)!)).toEqual([]);
  expect(compactions(key)).toBe(1);
};

describe("shared gateway", () => {
  useSharedGateway();

  it("writes the summary during a long turn and applies it when that turn reaches the trigger", async () => {
    await start();
    const key = "agent:main:long-turn";
    fx.summaries = "write";
    await runLongTurn(key, [
      { size: ABOVE_EARLY_MARK, calls: 2 },
      { size: ABOVE_EARLY_MARK + 5_000 },
      { size: ABOVE_TRIGGER, before: summaryEnded },
      { size: ABOVE_TRIGGER + 1_000 },
    ]);

    expect(requests.lastIndexOf("summary")).toBeLessThan(4);
    expect(count("summary")).toBe(1);
    expect(unansweredToolCalls(summaryBodies[0]!)).toEqual([]);
    const summarized = toolResults(summaryBodies[0]!);
    const firstRound = toolResults(answers[1]!);
    expect(new Set(firstRound).size).toBe(2);
    expect(summarized).toEqual(expect.arrayContaining(firstRound));
    const later = toolResults(answers[2]!).filter((result) => !summarized.includes(result));
    expect(toolResults(answers[3]!)).toEqual(expect.arrayContaining(later));
    expectReusedPrefix(answers[0]!, summaryBodies[0]!);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(unansweredToolCalls(answers.at(-1)!)).toEqual([]);
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("waits for a slow summary at the trigger instead of paying for a second one", async () => {
    await start();
    const key = "agent:main:long-turn-slow";
    const runId = await startLongTurn(key, [
      { size: ABOVE_EARLY_MARK },
      { size: ABOVE_TRIGGER, before: summaryAsked },
      { size: ABOVE_TRIGGER + 1_000 },
    ]);
    await until(() => expect(answers).toHaveLength(3));
    await sleep(1_000);
    expect(answers).toHaveLength(3);
    held.shift()?.();
    expect(await finished(runId)).toBe("ok");
    expect(count("summary")).toBe(1);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("asks once for a summary that keeps failing over twenty tool rounds", async () => {
    await start();
    fx.summaries = "fail";
    await runLongTurn(
      "agent:main:long-turn-twenty",
      Array.from({ length: 20 }, (_, index) => ({
        size: ABOVE_EARLY_MARK + index * 100,
        before: index === 1 ? summaryEnded : () => sleep(200),
      })),
    );
    expect(answers).toHaveLength(21);
    expect(count("summary")).toBe(1);
    const attempts = vi
      .mocked(promptCacheKeepWarm.startEarlySummary)
      .mock.calls.filter((call) => call[3]);
    expect(attempts.length).toBeLessThan(4);
  }, 180_000);

  it("compacts at the trigger after the summary failed during the turn", async () => {
    await start();
    const key = "agent:main:long-turn-failure";
    fx.summaries = "fail once";
    await runLongTurn(key, [
      { size: ABOVE_EARLY_MARK },
      { size: ABOVE_TRIGGER, before: summaryEnded },
      { size: ABOVE_TRIGGER + 1_000 },
    ]);
    expect(count("summary")).toBe(2);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("keeps the summary of a long turn that ends before the trigger", async () => {
    await start();
    const key = "agent:main:long-turn-ends";
    await runLongTurn(
      key,
      [{ size: ABOVE_EARLY_MARK }, { size: ABOVE_EARLY_MARK + 1_000, before: finishSummary }],
      ABOVE_EARLY_MARK + 2_000,
    );
    await reachTrigger(key, "Asked after the long turn");
    expect(count("summary")).toBe(1);
  }, 180_000);

  it.each(["stop", "restart", "failure"] as const)(
    "keeps an ended long turn's chat after a %s during its summary",
    async (interruption) => {
      await start();
      const key = `agent:main:long-turn-ended-${interruption}`;
      const runId = await endBeforeSummary(key);
      if (interruption === "stop") {
        await chat.client.request("chat.abort", { sessionKey: key, runId });
        held.shift()?.();
      } else if (interruption === "restart") {
        await chat.restart();
        held.length = 0;
        promptCacheKeepWarmState.held.clear();
      } else {
        fx.summaries = "unusable";
        held.shift()?.();
      }
      await settled();
      expect(stored(key)?.status).toBe("done");
      fx.summaries = "write";
      await send(key, "Asked afterwards", ABOVE_EARLY_MARK + 3_000);
      expect(answers.at(-1)).toContain("Long task");
      await reachTrigger(key, "Asked before the trigger");
    },
    180_000,
  );

  it("stops the summary with the turn that the user stops", async () => {
    await start();
    const key = "agent:main:long-turn-stop";
    const runId = await startLongTurn(key, [
      { size: ABOVE_EARLY_MARK },
      {
        size: ABOVE_EARLY_MARK + 1_000,
        before: async () => {
          await summaryAsked();
          const stopped = await chat.client.request("chat.abort", { sessionKey: key, runId });
          expect(stopped).toMatchObject({ aborted: true, runIds: [runId] });
        },
      },
    ]);
    expect(await finished(runId)).not.toBe("ok");
    await settled();
    expect(held).toHaveLength(1);
    held.length = 0;
    toolSteps.length = 0;
    expect(stored(key)?.idleSummary).toBeUndefined();
    fx.summaries = "write";
    await reachTrigger(key, "Asked after Stop");
  }, 180_000);

  it("keeps a message sent into a long turn while its summary is being written", async () => {
    await start();
    const key = "agent:main:long-turn-steer";
    await runLongTurn(key, [
      { size: ABOVE_EARLY_MARK },
      {
        size: ABOVE_EARLY_MARK + 1_000,
        before: async () => {
          await summaryAsked();
          await chat.client.request("chat.send", {
            sessionKey: key,
            message: "Steered into the turn",
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          await finishSummary();
        },
      },
      { size: ABOVE_TRIGGER },
      { size: ABOVE_TRIGGER + 1_000 },
    ]);
    await until(() => expect(answers.at(-1)).toContain("Steered into the turn"));
    await until(() => expect(stored(key)?.status).toBe("done"));
    await maintenanceSettled(key);
    await send(key, "Asked afterwards", 5_000);
    expect(count("summary")).toBe(1);
    expect(answers.at(-1)).toContain("Steered into the turn");
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(unansweredToolCalls(answers.at(-1)!)).toEqual([]);
  }, 180_000);

  it("answers on another model that was chosen while a long turn's summary is being written", async () => {
    await start();
    const key = "agent:main:long-turn-switch";
    await runLongTurn(
      key,
      [
        { size: ABOVE_EARLY_MARK },
        {
          size: ABOVE_EARLY_MARK + 1_000,
          before: async () => {
            await summaryAsked();
            const { modelProvider } = stored(key)!;
            await chat.client.request("sessions.patch", {
              key,
              model: `${modelProvider}/${OTHER_MODEL}`,
            });
            held.shift()?.();
            await settled();
          },
        },
      ],
      ABOVE_EARLY_MARK + 2_000,
    );
    fx.summaries = "write";
    await send(key, "Asked on the other model", 5_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(answers.at(-1)).toContain("Asked on the other model");
    expect(unansweredToolCalls(answers.at(-1)!)).toEqual([]);
  }, 180_000);

  it("continues after a restart that interrupts a long turn and its summary", async () => {
    await start();
    const key = "agent:main:long-turn-restart";
    await startLongTurn(key, [
      { size: ABOVE_EARLY_MARK },
      { size: ABOVE_EARLY_MARK + 1_000, before: () => sleep(4_000) },
    ]);
    await summaryAsked();
    await until(() => expect(answers).toHaveLength(2));
    await chat.restart();
    toolSteps.length = 0;
    held.length = 0;
    promptCacheKeepWarmState.held.clear();
    await until(() => expect(answers.length).toBeGreaterThan(2));
    await until(() => expect(stored(key)?.status).toBe("done"));
    await maintenanceSettled(key);
    fx.summaries = "write";
    await reachTrigger(key, "Asked after the restart");
  }, 180_000);
});

describe("helper gateway", () => {
  const delegate = async (key: string, steps: ToolStep[]) => {
    fx.helpers = 1;
    await start();
    toolSteps.push(...steps);
    await send(key, DELEGATE, 5_000);
    await until(() => expect(answers.at(-1)).toContain(DELEGATE));
    expect(toolSteps).toEqual([]);
    await settled();
    return answers.filter((body) => !body.includes(DELEGATE));
  };

  it("prepares the summary while a helper works and applies it at the trigger", async () => {
    fx.summaries = "write";
    let preparedBefore = 0;
    const helper = await delegate("agent:main:helper-parent", [
      { size: 50_000, calls: 4 },
      { size: 60_000, calls: 4 },
      { size: ABOVE_EARLY_MARK },
      {
        size: ABOVE_TRIGGER,
        before: async () => {
          await vi
            .waitFor(() => expect(count("summary")).toBe(1), { timeout: 5_000 })
            .catch(() => undefined);
          await settled();
          preparedBefore = count("summary");
        },
      },
      { size: ABOVE_TRIGGER + 1_000 },
      { size: 5_000, final: true },
    ]);

    expect(count("summary")).toBe(1);
    expect(preparedBefore).toBe(1);
    expectReusedPrefix(helper[2]!, summaryBodies[0]!);
    expect(helper).toHaveLength(6);
    expect(helper.at(-1)).toContain("carried-by-checkpoint");
    const summarized = toolResults(summaryBodies[0]!);
    const later = toolResults(helper[4]!).filter((result) => !summarized.includes(result));
    expect(later).not.toEqual([]);
    expect(toolResults(helper.at(-1)!)).toEqual(expect.arrayContaining(later));
    expect(unansweredToolCalls(helper.at(-1)!)).toEqual([]);
  }, 180_000);

  it("starts no summary once a helper is done", async () => {
    fx.summaries = "write";
    const spawnedBy = "agent:main:helper-parent-done";
    await delegate(spawnedBy, [
      { size: 50_000, calls: 4 },
      { size: 60_000, calls: 4 },
      { size: ABOVE_EARLY_MARK, final: true },
    ]);
    const { sessions } = await chat.client.request<{ sessions: { key: string }[] }>(
      "sessions.list",
      { spawnedBy },
    );
    const helper = sessions[0]!.key;
    await maintenanceSettled(helper);
    await settled();
    expect(count("summary")).toBe(0);
    expect(count("ping")).toBe(0);
    expect(promptCacheKeepWarmState.candidates.has(`main\0${helper}`)).toBe(false);
  }, 180_000);
});

describe("shared small-window gateway", () => {
  useSharedGateway({ contextWindow: 80_000 });

  it("starts the summary at a later tool round when an earlier one was too small", async () => {
    fx.contextWindow = 80_000;
    await start();
    fx.summaries = "write";
    await runLongTurn(
      "agent:main:long-turn-small-window",
      [{ size: 48_500 }, { size: 54_000 }, { size: 54_500, before: summaryEnded }],
      55_000,
    );
    await settled();
    expect(count("summary")).toBe(1);
    expect(requests.indexOf("summary")).toBeLessThan(requests.lastIndexOf("answer"));
  }, 180_000);
});

describe("shared memory gateway", () => {
  useSharedGateway({ plugins: "memory" });

  it.each([
    {
      summary: "ready",
      steps: [
        { size: ABOVE_EARLY_MARK },
        { size: ABOVE_TRIGGER, before: finishSummary },
        { size: ABOVE_TRIGGER + 1_000 },
      ],
    },
    { summary: "missing", steps: [{ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 }] },
  ])(
    "answers a long turn at the trigger before its notes read the whole history (summary $summary)",
    async ({ summary, steps }) => {
      await start("memory");
      const key = `agent:main:long-turn-notes-${summary}`;
      fx.notes = "hold";
      fx.summaries = summary === "ready" ? "hold" : "write";
      await runLongTurn(key, steps);
      await until(() => expect(notesBodies).toHaveLength(1));
      expect(requests.indexOf("notes")).toBe(requests.length - 1);
      expect(count("summary")).toBe(1);
      expect(answers.at(-1)).toContain("carried-by-checkpoint");
      expect(compactions(key)).toBe(1);
      expect(notesBodies[0]).not.toContain("carried-by-checkpoint");
      expectReusedPrefix(answers[0]!, notesBodies[0]!);
      expect(toolResults(notesBodies[0]!)).toEqual(toolResults(summaryBodies[0]!));
      expect(stored(key)?.idleSummary).toMatchObject({ applied: true, notesOwed: true });
      held.shift()?.();
      await maintenanceSettled(key);
      expect(stored(key)?.idleSummary).toBeUndefined();
      expect(count("notes")).toBe(1);
    },
    180_000,
  );

  it.each([
    { turn: "outlasts the cache", compacted: 1, expires: true },
    { turn: "compacts twice", compacted: 2, expires: false },
    { turn: "compacts twice and outlasts the cache", compacted: 2, expires: true },
  ])(
    "carries lasting facts into the notes of a long turn that $turn",
    async ({ compacted, expires }) => {
      await start("memory");
      const key = `agent:main:long-turn-facts-${compacted}-${expires}`;
      fx.summaries = "write";
      const openHistory = vi.spyOn(memoryFlushSession, "openSummarizedHistory");
      const question = "Plan a dinner, stated-fact-peanuts";
      await send(key, question, 1_000);
      await runLongTurn(key, [
        { size: ABOVE_TRIGGER },
        { size: ABOVE_TRIGGER + 1_000 },
        ...(compacted === 1
          ? []
          : [{ size: 60_000, calls: 4, reads: true as const }, { size: ABOVE_TRIGGER }]),
        { size: 20_000, ...(expires ? { before: () => expireHistory(key) } : {}) },
        { size: 21_000 },
      ]);
      await until(() => expect(notesBodies).toHaveLength(1));
      await maintenanceSettled(key);
      expect(compactions(key)).toBe(compacted);
      expect(count("summary")).toBe(compacted);
      expect(summaryBodies[0]).toContain(question);
      expect(notesBodies[0]).toContain("\\n- stated-fact-peanuts");
      expect(openHistory).toHaveBeenCalledTimes(expires ? 0 : 1);
      openHistory.mockRestore();
      expect(stored(key)?.idleSummary).toBeUndefined();
    },
    180_000,
  );

  it.each(["stopped", "failed"] as const)(
    "saves the notes of a long turn that is %s after it compacted",
    async (end) => {
      await start("memory");
      const key = `agent:main:long-turn-${end}-after-compacting`;
      fx.summaries = "write";
      const stop = async () => {
        await chat.client.request("sessions.abort", { key });
      };
      const runId = await startLongTurn(key, [
        { size: ABOVE_TRIGGER },
        { size: ABOVE_TRIGGER + 1_000 },
        { size: 5_000, ...(end === "stopped" ? { before: stop } : { refuse: true }) },
      ]);
      const ended = await chat.client.request<{ status: string }>(
        "agent.wait",
        { runId, timeoutMs: 90_000 },
        { timeoutMs: 95_000 },
      );
      expect(["ok", "pending"]).not.toContain(ended.status);
      await until(() => expect(compactions(key)).toBe(1));
      await until(() => expect(count("notes")).toBe(1));
      expectReusedPrefix(answers[0]!, notesBodies.at(-1)!);
      await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
    },
    180_000,
  );

  it.each([
    { trimmed: false, name: "keeps failed notes owed and saves them after the next turn" },
    { trimmed: true, name: "reads the whole history for owed notes after its end was trimmed" },
  ])(
    "$name",
    async ({ trimmed }) => {
      await start("memory");
      const key = `agent:main:long-turn-notes-failed-${trimmed}`;
      fx.notes = "fail";
      fx.summaries = "write";
      await runLongTurn(key, [{ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 }]);
      await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
      await maintenanceSettled(key);
      expect(stored(key)?.idleSummary).toMatchObject({ applied: true });
      if (trimmed) {
        const history = await SessionManager.openAsync({
          agentId: "main",
          sessionKey: key,
          sessionId: stored(key)!.sessionId,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        });
        let last = true;
        const removed = await history.removeTrailingEntriesAsync(() => last && !(last = false));
        expect(removed).toBe(1);
      }
      fx.notes = "write";
      const failed = notesBodies.length;
      await send(key, "Next question", 5_000);
      await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
      await maintenanceSettled(key);
      expect(notesBodies).toHaveLength(failed + 1);
      expect(stored(key)?.memoryFlush).toBeUndefined();
      expect(notesBodies.at(-1)).not.toContain("carried-by-checkpoint");
      expectReusedPrefix(answers[0]!, notesBodies.at(-1)!);
    },
    180_000,
  );

  it.each([
    { reset: "sessions.reset", history: "cached" },
    { reset: "sessions.reset", history: "expired" },
    { reset: "sessions.reset", history: "other model's" },
    { reset: "/new", history: "cached" },
    { reset: "/new", history: "other model's" },
  ] as const)(
    "saves owed notes of the $history history after $reset started the chat over",
    async ({ reset, history }) => {
      await start("memory");
      const key = `agent:main:long-turn-notes-${reset.replace(/\W/gu, "")}-${history.replace(/\W/gu, "")}`;
      fx.notes = "hold";
      fx.summaries = "write";
      await runLongTurn(key, [{ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 }]);
      await until(() => expect(count("notes")).toBe(1));
      const before = answers[0]!;
      const provider = stored(key)!.modelProvider;
      if (history === "expired") {
        await expireHistory(key);
      }
      if (reset === "sessions.reset") {
        await chat.client.request("sessions.reset", { key });
      }
      if (history === "other model's") {
        await chat.client.request("sessions.patch", {
          key,
          model: `${provider}/${OTHER_MODEL}`,
        });
      }
      fx.notes = "write";
      await send(key, reset === "/new" ? "/new A new start" : "A new start", 5_000);
      await until(() => expect(count("notes")).toBe(2));
      await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
      if (history === "other model's") {
        expect(JSON.parse(notesBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
        expect(notesBodies.at(-1)).toContain("First question");
      } else {
        expectReusedPrefix(before, notesBodies.at(-1)!);
      }
      expect(notesBodies.at(-1)).not.toContain("A new start");
      await send(key, "Asked in the new chat", 5_000);
      await maintenanceSettled(key);
      expect(count("notes")).toBe(2);
      for (const body of answers.slice(-2)) {
        expect(body).not.toContain("First question");
        expect(body).not.toContain("carried-by-checkpoint");
      }
    },
    180_000,
  );

  it.each(["is gone", "cannot be read once"] as const)(
    "handles owed notes of a chat that was reset when its history %s",
    async (history) => {
      await start("memory");
      const key = `agent:main:long-turn-reset-${history.replaceAll(" ", "-")}`;
      fx.notes = "hold";
      fx.summaries = "write";
      await runLongTurn(key, [{ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 }]);
      await until(() => expect(count("notes")).toBe(1));
      const { sessionId } = stored(key)!;
      await chat.client.request("sessions.reset", { key });
      fx.notes = "write";
      if (history === "is gone") {
        runOpenClawAgentWriteTransaction(
          ({ db }) =>
            db.prepare("DELETE FROM transcript_events WHERE session_id = ?").run(sessionId),
          { agentId: "main" },
        );
      } else {
        const open = SessionManager.openModelContextAsync.bind(SessionManager);
        let failed = false;
        vi.spyOn(SessionManager, "openModelContextAsync").mockImplementation((...args) => {
          if (!failed && args[0].sessionId === sessionId) {
            failed = true;
            return Promise.reject(new Error("database is locked"));
          }
          return open(...args);
        });
        await send(key, "A new start", 5_000);
        await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
        await maintenanceSettled(key);
        expect(stored(key)?.idleSummary).toMatchObject({ applied: true });
      }
      await send(key, "Asked in the new chat", 5_000);
      await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
      await maintenanceSettled(key);
      expect(count("notes")).toBe(history === "is gone" ? 1 : 2);
      expect(stored(key)?.memoryFlush?.kind).not.toBe("failed");
      await send(key, "Asked again in the new chat", 5_000);
      await maintenanceSettled(key);
      expect(count("notes")).toBe(history === "is gone" ? 1 : 2);
    },
    180_000,
  );

  it("asks for no notes when they are turned off while the turn runs", async () => {
    await start("memory");
    const key = "agent:main:long-turn-notes-turned-off";
    fx.summaries = "write";
    const config = getRuntimeConfig();
    const turnOff = async () => {
      const { defaults } = config.agents!;
      setRuntimeConfigSnapshot({
        ...config,
        agents: {
          ...config.agents,
          defaults: {
            ...defaults,
            compaction: { ...defaults?.compaction, memoryFlush: { enabled: false } },
          },
        },
      });
    };
    try {
      await runLongTurn(key, [
        { size: ABOVE_TRIGGER },
        { size: ABOVE_TRIGGER + 1_000 },
        { size: 5_000, before: turnOff },
      ]);
      await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
      await maintenanceSettled(key);
      expect(compactions(key)).toBe(1);
      expect(count("notes")).toBe(0);
    } finally {
      setRuntimeConfigSnapshot(config);
    }
  }, 180_000);

  it("saves the notes before a one-off command answers, because nothing runs after it", async () => {
    await start("memory");
    const key = "agent:main:long-turn-one-off";
    fx.summaries = "write";
    await send(key, "First question", 1_000);
    await send(key, "Second question", 1_000);
    await maintenanceSettled(key);
    requests.length = 0;
    toolSteps.push({ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 });
    fx.measured = 5_000;
    await agentCommand(
      { message: "Long task", sessionKey: key, deliver: false, oneShotCliRun: true },
      { log: () => {}, error: () => {}, exit: () => {} } as never,
    );
    expect(compactions(key)).toBe(1);
    expect(count("notes")).toBe(1);
    expect(requests.at(-1)).toBe("answer");
    expect(stored(key)?.idleSummary).toBeUndefined();
  }, 180_000);

  it("saves notes once after a long turn that ends before the trigger", async () => {
    await start("memory");
    const key = "agent:main:long-turn-notes-after";
    await runLongTurn(
      key,
      [{ size: ABOVE_EARLY_MARK }, { size: ABOVE_EARLY_MARK + 1_000, before: finishSummary }],
      ABOVE_EARLY_MARK + 2_000,
    );
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await maintenanceSettled(key);
    await reachTrigger(key, "Asked after the long turn");
    expect(count("summary")).toBe(1);
    expect(count("notes")).toBe(1);
  }, 180_000);

  it.each(["during the turn", "after the turn", "as the turn ends"] as const)(
    "saves notes once when the last tool round starts a summary for the size limit that is ready %s",
    async (moment) => {
      await start("memory");
      const key = `agent:main:long-turn-size-${moment.replaceAll(" ", "-")}`;
      vi.spyOn(SessionManager.prototype, "isNearHistoryGuard").mockReturnValue(true);
      fx.summaries = moment === "as the turn ends" ? "write" : "hold";
      const before = { "during the turn": finishSummary, "after the turn": summaryAsked };
      await runLongTurn(
        key,
        [
          { size: 70_000 },
          ...(moment === "as the turn ends"
            ? []
            : [{ size: 72_000, before: before[moment], final: true }]),
        ],
        72_000,
      );
      if (moment === "after the turn") {
        await until(() => expect(stored(key)?.status).toBe("done"));
        await maintenanceSettled(key);
        held.shift()?.();
      }
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
      await maintenanceSettled(key);
      expect(count("summary")).toBe(1);
      expect(count("notes")).toBe(1);
    },
    180_000,
  );

  it("saves notes once when the summary starts while the after-turn step reads the chat", async () => {
    await start("memory");
    const key = "agent:main:long-turn-notes-overlap";
    const starts = vi.mocked(promptCacheKeepWarm.startEarlySummary);
    const startNow = starts.getMockImplementation()!;
    const readNow = sessionEntryReads.withSessionEntryReadOnlyInWorker;
    const afterTurn = Promise.withResolvers<void>();
    let turnStarts = false;
    let holdsRead = false;
    let overlapped = false;
    vi.spyOn(sessionEntryReads, "withSessionEntryReadOnlyInWorker").mockImplementation(
      async (...args) => {
        const holds = holdsRead;
        holdsRead = false;
        const read = await readNow(...args);
        if (holds) {
          await summaryAsked();
          overlapped = true;
        }
        return read;
      },
    );
    starts.mockImplementation((...args) => {
      if (args[3]) {
        turnStarts = true;
        return afterTurn.promise.then(() => startNow(...args));
      }
      if (!turnStarts) {
        return startNow(...args);
      }
      holdsRead = !overlapped;
      const started = startNow(...args);
      holdsRead = false;
      afterTurn.resolve();
      return started;
    });
    await runLongTurn(key, [{ size: ABOVE_EARLY_MARK }], ABOVE_EARLY_MARK + 1_000);
    await until(() => expect(overlapped).toBe(true));
    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await maintenanceSettled(key);
    expect(count("summary")).toBe(1);
    expect(count("notes")).toBe(1);
  }, 180_000);

  it("saves notes once when the long turn ends while its summary is being written", async () => {
    await start("memory");
    const key = "agent:main:long-turn-notes-later";
    await endBeforeSummary(key);
    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await maintenanceSettled(key);
    expect(count("notes")).toBe(1);
    await reachTrigger(key, "Asked before the trigger");
    expect(count("summary")).toBe(1);
    expect(count("notes")).toBe(1);
  }, 180_000);

  it("saves owed notes with the model that answered after a fallback", async () => {
    fx.usesFallback = true;
    await start("memory");
    const key = "agent:main:long-turn-notes-fallback";
    fx.notes = "fail";
    fx.summaries = "write";
    await runLongTurn(key, [{ size: ABOVE_TRIGGER }, { size: ABOVE_TRIGGER + 1_000 }]);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await maintenanceSettled(key);
    fx.notes = "write";
    fx.primaryDown = true;
    requests.length = 0;
    notesBodies.length = 0;
    await send(key, "Next question", 5_000);
    await until(() => expect(stored(key)?.idleSummary).toBeUndefined());
    await maintenanceSettled(key);
    expect(notesBodies.map((body) => JSON.parse(body).model)).toEqual([OTHER_MODEL]);
    expect(requests.slice(requests.indexOf("answer"))).toEqual(["answer", "refused", "notes"]);
    expect(stored(key)?.memoryFlush).toBeUndefined();
  }, 180_000);
});
