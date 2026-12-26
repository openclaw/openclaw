import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { isLiveTestEnabled, logLiveProgress } from "../agents/live-test-helpers.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const apiKey = process.env.OPENAI_API_KEY?.trim();
const describeLive = isLiveTestEnabled() && apiKey ? describe : describe.skip;
const MODEL = process.env.OPENCLAW_LIVE_BACKGROUND_MODEL || "gpt-6-luna";
const OTHER_MODEL = process.env.OPENCLAW_LIVE_BACKGROUND_OTHER_MODEL || "gpt-6.1-terra";
const WINDOW = 100_000;
const TRIGGER = 80_000;
const TURN_TIMEOUT_MS = 240_000;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";

type Sent = {
  kind: "answer" | "summary";
  model: string;
  startedAt: number;
  endedAt?: number;
  status?: number;
  prefix: string;
  carriesCheckpoint: boolean;
  usage?: { input: number; cached: number; output: number };
};
const sent: Sent[] = [];
const firstText = new Map<string, number>();
let background = true;
let workspace = "";

const chat = createChatFixture("background-compaction-live", {
  onEvent: (event) => {
    const payload = event.payload as { runId?: string; state?: string } | undefined;
    if (event.event === "chat" && payload?.runId && !firstText.has(payload.runId)) {
      firstText.set(payload.runId, Date.now());
    }
  },
  configure: (config) => {
    workspace = String(config.agents?.defaults?.workspace);
    const definition = (id: string) => ({
      id,
      name: id,
      api: "openai-responses" as const,
      reasoning: true,
      input: ["text" as const],
      contextWindow: WINDOW,
      maxTokens: 8_192,
      cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    });
    return {
      ...config,
      agents: {
        ...config.agents,
        defaults: {
          ...config.agents?.defaults,
          model: { primary: `openai/${MODEL}` },
          models: Object.fromEntries(
            [MODEL, OTHER_MODEL].map((id) => [`openai/${id}`, { params: { transport: "sse" } }]),
          ),
          thinkingDefault: "low",
          compaction: { idle: background, memoryFlush: { enabled: false } },
        },
      },
      plugins: { allow: ["openai"], slots: { memory: "none" } },
      tools: { allow: ["read"], fs: { workspaceOnly: true } },
      models: {
        mode: "replace",
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
            models: [definition(MODEL), definition(OTHER_MODEL)],
          },
        },
      },
    };
  },
});

const readUsage = async (response: Response, record: Sent) => {
  const text = await response.text();
  record.endedAt = Date.now();
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith("data:") || !line.includes('"response.completed"')) {
      continue;
    }
    const { usage } = JSON.parse(line.slice(5)).response;
    record.usage = {
      input: usage?.input_tokens ?? 0,
      cached: usage?.input_tokens_details?.cached_tokens ?? 0,
      output: usage?.output_tokens ?? 0,
    };
  }
};
const observe = () => {
  const host = getAiTransportHost();
  configureAiTransportHost({
    ...host,
    buildModelFetch: (...args) => {
      const fetchModel = host.buildModelFetch(...args) ?? globalThis.fetch;
      return async (input, init) => {
        const request = new Request(input, init);
        const body = await request.clone().text();
        const parsed = JSON.parse(body) as { model: string; input?: unknown[] };
        const record: Sent = {
          kind: JSON.stringify(parsed.input?.slice(-2) ?? "").includes(SUMMARY_REQUEST)
            ? "summary"
            : "answer",
          model: parsed.model,
          startedAt: Date.now(),
          prefix: JSON.stringify(parsed.input?.slice(0, 4) ?? ""),
          carriesCheckpoint: body.includes("## Next") || body.includes("checkpoint of the earlier"),
        };
        sent.push(record);
        const response = await fetchModel(request);
        record.status = response.status;
        if (!response.body) {
          return response;
        }
        const [forRun, forTest] = response.body.tee();
        void readUsage(new Response(forTest), record).catch(() => {});
        return new Response(forRun, response);
      };
    },
  });
};

const NAMES = ["Mira", "Tomas", "Ines", "Kofi", "Lena", "Arjun", "Sofia", "Emil"];
const GOODS = ["brass hinges", "oak panels", "copper pipes", "glass jars", "steel bolts", "maps"];
let line = 0;
const inventory = (lines: number) =>
  Array.from({ length: lines }, () => {
    line += 1;
    const pick = (list: string[], step: number) => list[(line * step) % list.length];
    return `Shelf ${1_000 + line}: ${(line * 7_919) % 983} ${pick(GOODS, 5)}, counted by ${pick(NAMES, 3)} on day ${(line * 31) % 365}.`;
  }).join("\n");

const stored = (sessionKey: string) =>
  loadSessionEntry({
    agentId: "main",
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  });
const size = (sessionKey: string) => stored(sessionKey)?.totalTokens ?? 0;
const compactions = (sessionKey: string) => stored(sessionKey)?.compactionCount ?? 0;
const early = () => promptCacheKeepWarmState.early;
const until = (check: () => void, timeout = 180_000) =>
  vi.waitFor(check, { timeout, interval: 100 });
const ready = (key: string) =>
  until(() => {
    expect(early().size).toBe(0);
    expect(stored(key)?.idleSummary).toBeDefined();
  });

async function say(sessionKey: string, message: string) {
  const from = sent.length;
  const startedAt = Date.now();
  const runId = await sendChatAndWait(chat.client, sessionKey, message, TURN_TIMEOUT_MS);
  const result = {
    firstMs: (firstText.get(runId) ?? Date.now()) - startedAt,
    totalMs: Date.now() - startedAt,
    size: size(sessionKey),
    compactions: compactions(sessionKey),
    requests: sent.slice(from).map(({ kind, status, usage }) => ({ kind, status, usage })),
  };
  return result;
}
const reply = async (sessionKey: string) => {
  const history = await chat.client.request<{
    messages: Array<{ role?: string; content?: unknown }>;
  }>("chat.history", { sessionKey, limit: 4 });
  return JSON.stringify(history.messages.findLast((message) => message.role === "assistant"));
};
const report = (name: string, value: object) =>
  logLiveProgress(`BGC ${JSON.stringify({ model: MODEL, background, name, ...value })}`);

const OLD_FACT = "HX-4471-QUARTZ";
const fill = async (key: string, target: number) => {
  await say(
    key,
    `The archive door code is ${OLD_FACT}. Keep it for later. More inventory follows; answer every inventory message only with OK.\n${inventory(500)}`,
  );
  while (size(key) < target) {
    const missing = target - size(key);
    await say(
      key,
      `Inventory. Answer only with OK.\n${inventory(Math.min(500, Math.ceil(missing / 24) + 10))}`,
    );
  }
};
const start = async (withBackground: boolean) => {
  background = withBackground;
  await chat.start();
  const agentDir = resolveAgentDir({}, "main");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 6_000 } }),
  );
  observe();
};

describeLive("background compaction with a real model", () => {
  afterEach(async () => {
    await chat.close();
    sent.length = 0;
    firstText.clear();
  }, 120_000);

  it.each([{ on: true }, { on: false }])(
    "keeps answering up to the trigger and across it (background $on)",
    async ({ on }) => {
      await start(on);
      const key = "agent:main:swap";
      await fill(key, 71_000);
      const during = await say(key, "The night guard is called Oswin. Answer only with OK.");
      if (on) {
        await ready(key);
      }
      const summary = sent.find(({ kind }) => kind === "summary");
      report("summary", {
        ms: summary?.endedAt ? summary.endedAt - summary.startedAt : undefined,
        usage: summary?.usage,
      });
      report("during", during);
      const held = await say(key, "The spare key hangs behind the blue map. Answer only with OK.");
      report("held", held);
      while (size(key) < TRIGGER + 500 && compactions(key) === 0) {
        report("grow", await say(key, `Inventory. Answer only with OK.\n${inventory(150)}`));
      }
      const swap = await say(
        key,
        "What is the archive door code, who is the night guard, and where is the spare key? Answer in one line.",
      );
      report("swap", { ...swap, reply: await reply(key) });
      const after = await say(key, "Repeat the door code only.");
      report("after", { ...after, reply: await reply(key) });
      expect(compactions(key)).toBe(1);
      const answer = await reply(key);
      expect(answer).toContain(OLD_FACT);
      if (on) {
        expect(sent.filter(({ kind }) => kind === "summary")).toHaveLength(1);
      }
    },
    1_500_000,
  );

  it("keeps a ready summary over a restart and rewrites one that a restart stopped", async () => {
    await start(true);
    const key = "agent:main:restart";
    await fill(key, 71_000);
    await until(() => expect(early().size).toBe(1), 20_000);
    await chat.restart();
    observe();
    report("restart while writing", { held: Boolean(stored(key)?.idleSummary) });
    await say(key, "The night guard is called Oswin. Answer only with OK.");
    await ready(key);
    promptCacheKeepWarmState.held.clear();
    await chat.restart();
    observe();
    while (size(key) < TRIGGER + 500 && compactions(key) === 0) {
      report("grow", await say(key, `Inventory. Answer only with OK.\n${inventory(200)}`));
    }
    const swap = await say(key, "What is the archive door code and who is the night guard?");
    const answer = await reply(key);
    report("swap", { ...swap, reply: answer });
    expect(swap.requests.map(({ kind }) => kind)).toEqual(["answer"]);
    expect(compactions(key)).toBe(1);
    expect(answer).toContain(OLD_FACT);
    expect(answer).toContain("Oswin");
  }, 1_500_000);

  it.each([{ on: true }, { on: false }])(
    "crosses the trigger between tool calls (background $on)",
    async ({ on }) => {
      await start(on);
      const key = "agent:main:tools";
      await fill(key, 71_000);
      if (on) {
        await ready(key);
      }
      const words = ["LANTERN", "MARBLE", "SAFFRON", "THISTLE"];
      for (const [index, word] of words.entries()) {
        await fs.writeFile(
          path.join(workspace, `part-${index + 1}.txt`),
          `${inventory(130)}\nCode word ${index + 1}: ${word}\n`,
        );
      }
      const work = await say(
        key,
        "Read part-1.txt, part-2.txt, part-3.txt and part-4.txt with the read tool, strictly one file per step. Then list the four code words and the archive door code.",
      );
      const answer = await reply(key);
      report("tools", { ...work, reply: answer });
      expect(compactions(key)).toBeGreaterThanOrEqual(1);
      for (const word of [...words, OLD_FACT]) {
        expect(answer).toContain(word);
      }
    },
    1_500_000,
  );

  it("switches models while a summary is ready", async () => {
    await start(true);
    const key = "agent:main:switch";
    await fill(key, 71_000);
    await ready(key);
    await chat.client.request("sessions.patch", { key, model: `openai/${OTHER_MODEL}` });
    const switched = await say(key, "What is the archive door code? Answer in one line.");
    const answer = await reply(key);
    report("switched", { ...switched, reply: answer });
    expect(answer).toContain(OLD_FACT);
    await chat.client.request("sessions.patch", { key, model: `openai/${MODEL}` });
    const back = await say(key, "Repeat the door code only.");
    report("back", { ...back, reply: await reply(key) });
    expect(await reply(key)).toContain(OLD_FACT);
  }, 1_500_000);

  it("writes four summaries side by side and survives a stop", async () => {
    await start(true);
    const keys = [1, 2, 3, 4].map((index) => `agent:main:side-${index}`);
    await Promise.all(keys.map((key) => fill(key, 71_000)));
    await Promise.all(keys.map((key) => ready(key)));
    expect(sent.filter(({ kind }) => kind === "summary")).toHaveLength(4);
    const [stopped, ...others] = keys as [string, ...string[]];
    await chat.client.request("chat.send", {
      sessionKey: stopped,
      message: "Write a story of 2,000 words about the archive.",
      deliver: false,
      idempotencyKey: "stopped-run",
    });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await chat.client.request("chat.abort", { sessionKey: stopped });
    const crossed = await Promise.all(
      others.map(async (key) => {
        while (size(key) < TRIGGER + 500 && compactions(key) === 0) {
          await say(key, `Inventory. Answer only with OK.\n${inventory(250)}`);
        }
        const swap = await say(key, "What is the archive door code? Answer in one line.");
        return { ...swap, reply: await reply(key) };
      }),
    );
    for (const swap of crossed) {
      report("side", swap);
      expect(swap.reply).toContain(OLD_FACT);
    }
    const afterStop = await say(stopped, "What is the archive door code? Answer in one line.");
    report("after stop", { ...afterStop, reply: await reply(stopped) });
    expect(await reply(stopped)).toContain(OLD_FACT);
  }, 1_500_000);
});
