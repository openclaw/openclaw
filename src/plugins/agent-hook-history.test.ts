import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import {
  agentHookHistorySourceField,
  boundAgentHookHistoryEvent,
  type AgentHookHistorySource,
} from "./agent-hook-history.js";
import type { PluginHookAgentContext } from "./hook-agent-context.types.js";
import { createHookRunner } from "./hooks.js";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";
import { PluginInstance } from "./plugin-instance.js";

const messages = [
  { role: "compactionSummary", summary: "earlier", timestamp: 1 },
  ...Array.from({ length: 250 }, (_, index) => ({ role: "user", content: `m${index}` })),
];
const isHistory = (value: unknown): value is NonNullable<PluginHookAgentContext["history"]> =>
  typeof value === "object" && value !== null && "available" in value;
const source = {
  available: true as const,
  readPage: vi.fn(async () => ({ messages: ["page"], totalMessages: 251 })),
};

it("scopes the reader and warns only array consumers", async ({ onTestFinished }) => {
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  onTestFinished(() => {
    warn.mockRestore();
  });
  const pages: unknown[] = [];
  let kept: PluginHookAgentContext["history"];
  const runner = createHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_compaction",
        pluginId: "granted",
        conversationAccessAllowed: true,
        handler: async (event, ctx) => {
          expect(event).toMatchObject({ messages });
          const history: unknown = Reflect.get(Object(ctx), "history");
          kept = isHistory(history) ? history : undefined;
          if (kept?.available) {
            pages.push(...(await kept.readPage({ maxMessages: 10, maxBytes: 4096 })).messages);
          }
        },
      },
      {
        hookName: "before_compaction",
        pluginId: "ungranted",
        handler: (event, ctx) => {
          expect(event).not.toHaveProperty("messages");
          expect(Object.getOwnPropertySymbols(ctx)).toEqual([]);
          const history: unknown = Reflect.get(Object(ctx), "history");
          expect(history).toEqual({ available: false, reason: "conversation-access-required" });
          expect(Object.isFrozen(history)).toBe(true);
        },
      },
      {
        hookName: "before_reset",
        pluginId: "ungranted",
        handler: (event) => {
          expect(event).not.toHaveProperty("messages");
        },
      },
      {
        hookName: "before_prompt_build",
        pluginId: "pages",
        conversationAccessAllowed: true,
        handler: (_, ctx) => {
          expect(Reflect.get(Object(ctx), "history")).toMatchObject({ available: true });
        },
      },
      {
        hookName: "before_prompt_build",
        pluginId: "array-reader",
        handler: (event) => {
          expect(event).toMatchObject({ messages });
        },
      },
      {
        hookName: "llm_output",
        pluginId: "granted",
        conversationAccessAllowed: true,
        handler: (_event, ctx) => {
          expect(Object.getOwnPropertySymbols(ctx)).toEqual([]);
          expect(ctx).not.toHaveProperty("history");
        },
      },
    ]),
    { catchErrors: false },
  );
  const ctx = { sessionKey: "agent:main:main", ...agentHookHistorySourceField(source) };

  await runner.runBeforeCompaction({ messageCount: messages.length, messages }, ctx);
  await runner.runBeforeReset({ reason: "new", messages }, ctx);
  for (let turn = 0; turn < 2; turn++) {
    await runner.runBeforePromptBuild({ prompt: "next", messages }, ctx);
  }
  expect(warn.mock.calls.map(([text]) => String(text))).toEqual([
    expect.stringContaining("Plugin granted:"),
    expect.stringContaining("Plugin array-reader:"),
  ]);
  await runner.runLlmOutput(
    { runId: "run", sessionId: "session", provider: "p", model: "m", assistantTexts: [] },
    ctx,
  );

  expect(pages).toEqual(["page"]);
  expect(source.readPage).toHaveBeenCalledOnce();
  await expect(
    kept?.available ? kept.readPage({ maxMessages: 1, maxBytes: 4096 }) : Promise.resolve(),
  ).rejects.toThrow("only while its handler runs");
});

it("allows draining reads but withholds pages at forced retirement", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  const instance = new PluginInstance("reader");
  const entered = createDeferredCore<AgentHookHistorySource>();
  const finish = createDeferredCore();
  const runner = createHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        pluginId: "reader",
        conversationAccessAllowed: true,
        handler: instance.wrap(async (_event: unknown, ctx: unknown) => {
          const history: unknown = Reflect.get(Object(ctx), "history");
          if (isHistory(history) && history.available) {
            entered.resolve(history);
          } else {
            entered.reject(new Error("Missing active history reader"));
          }
          await finish.promise;
        }),
      },
    ]),
  );
  const page = { messages: ["visible"], totalMessages: 1 };
  const pending = createDeferredCore<typeof page>();
  const readPage = vi.fn(() => pending.promise).mockResolvedValueOnce(page);
  const running = runner.runBeforePromptBuild(
    { prompt: "next", messages: [] },
    { sessionId: "chat", ...agentHookHistorySourceField({ available: true, readPage }) },
  );
  onTestFinished(async () => {
    pending.resolve(page);
    finish.resolve();
    vi.useRealTimers();
    await Promise.allSettled([running, instance.dispose()]);
  });
  const history = await entered.promise;
  const options = { maxMessages: 1, maxBytes: 1024 };
  const disposing = instance.dispose();
  await expect(history.readPage(options)).resolves.toEqual(page);
  const inFlight = history.readPage(options);
  await vi.advanceTimersByTimeAsync(5_000);
  await disposing;
  pending.resolve(page);
  const results = await Promise.allSettled([inFlight, history.readPage(options)]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(readPage).toHaveBeenCalledTimes(2);
});

it("keeps the current cutoff when trimming an invalid first timestamp", () => {
  const now = Date.now();
  const event = boundAgentHookHistoryEvent(
    "before_prompt_build",
    { messages: [{ timestamp: "invalid" }, ...messages] },
    true,
  );
  expect(Reflect.get(event, "contextStartTimestamp")).toBeGreaterThanOrEqual(now);
});

it("keeps an early opt-out and the growing agent_end cursor past 100 messages", () => {
  const chat = [{ role: "user", content: "#nmem-skip" }, ...messages.slice(1, 106)];
  for (const length of [102, 104, 106]) {
    const event = { messages: chat.slice(0, length) };
    expect(boundAgentHookHistoryEvent("agent_end", event).messages).toEqual(event.messages);
  }
});

it("keeps the whole agent_end turn, the newest earlier message and a leading summary", () => {
  const earlier = Array.from({ length: 10_001 }, (_, index) => ({
    role: "assistant",
    content: `e${index}`,
  }));
  const turn = [
    { role: "user", content: "now" },
    ...Array.from({ length: 120 }, (_, index) => ({ role: "toolResult", content: `t${index}` })),
    { role: "user", content: "also check this", __openclaw: { steerTargetRunId: "run" } },
    { role: "user", content: "attachment", __openclaw: { lateMedia: true } },
  ];
  const ended = boundAgentHookHistoryEvent("agent_end", { messages: [...earlier, ...turn] });
  expect(ended.messages).toEqual([...earlier.slice(-100), ...turn]);

  const huge = { role: "assistant", content: "x".repeat(17 * 1024 * 1024) };
  const compacted = boundAgentHookHistoryEvent("before_compaction", {
    messages: [{ role: "user", content: "old" }, huge],
  });
  expect(compacted.messages).toEqual([huge]);

  const summary = { role: "compactionSummary", summary: "earlier" };
  const short = boundAgentHookHistoryEvent("before_compaction", {
    messages: [summary, { role: "user", content: "old" }, huge],
  });
  expect(short.messages).toEqual([summary, huge]);
});
