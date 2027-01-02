import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { isLiveTestEnabled, logLiveProgress } from "../agents/live-test-helpers.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const apiKey = process.env.OPENAI_API_KEY?.trim();
const enabled =
  isLiveTestEnabled() && isTruthyEnvValue(process.env.OPENCLAW_LIVE_BACKGROUND_COMPACTION);
const describeLive = enabled && apiKey ? describe : describe.skip;
const MODEL = process.env.OPENCLAW_LIVE_BACKGROUND_MODEL || "gpt-6-luna";
const OTHER_MODEL = process.env.OPENCLAW_LIVE_BACKGROUND_OTHER_MODEL || "gpt-6.1-terra";
const WINDOW = Number(process.env.OPENCLAW_LIVE_BACKGROUND_WINDOW || 100_000);
const TRIGGER = Math.floor(Math.min(WINDOW * 0.85, WINDOW - 20_000));
const NEAR_TRIGGER = TRIGGER - Math.floor(Math.min(60_000, WINDOW * 0.15) * 0.6);
const CHUNK = WINDOW > 200_000 ? 1_500 : 500;
const TURN_TIMEOUT_MS = 600_000;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";

type Sent = {
  kind: "answer" | "summary" | "ping";
  model: string;
  startedAt: number;
  endedAt?: number;
  status?: number;
  usage?: { input: number; cached: number; output: number };
};
const sent: Sent[] = [];
const firstText = new Map<string, number>();
let background = true;
let workspace = "";

const chat = createChatFixture("background-compaction-live", {
  onEvent: (event) => {
    const payload = event.payload as { runId?: string; state?: string } | undefined;
    if (
      event.event === "chat" &&
      payload?.runId &&
      (payload.state === "delta" || payload.state === "final") &&
      !firstText.has(payload.runId)
    ) {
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
const recorded = new WeakSet<Request>();
let transportHost: ReturnType<typeof getAiTransportHost> | undefined;
const observe = () => {
  transportHost ??= getAiTransportHost();
  const host = transportHost;
  configureAiTransportHost({
    ...host,
    buildModelFetch: (...args) => {
      const fetchModel = host.buildModelFetch(...args) ?? globalThis.fetch;
      return async (input, init) => {
        if (input instanceof Request && recorded.has(input)) {
          return fetchModel(input, init);
        }
        const request = new Request(input, init);
        recorded.add(request);
        const body = await request.clone().text();
        const parsed = JSON.parse(body) as { model: string; input?: unknown[] };
        const record: Sent = {
          kind: body.includes('"prewarm"')
            ? "ping"
            : JSON.stringify(parsed.input?.slice(-2) ?? "").includes(SUMMARY_REQUEST)
              ? "summary"
              : "answer",
          model: parsed.model,
          startedAt: Date.now(),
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
const early = () => promptCacheKeepWarmState.summaries;
const until = (check: () => void, timeout = 180_000) =>
  vi.waitFor(check, { timeout, interval: 100 });
const ready = async (key: string) => {
  const underPressure = isMemoryPressureHigh();
  try {
    await until(() => {
      expect(early().size).toBe(0);
      expect(stored(key)?.idleSummary).toBeDefined();
    });
  } catch (error) {
    report("no summary", {
      key,
      underPressure,
      paused: [...promptCacheKeepWarmState.providerBackoffUntil.keys()],
      size: size(key),
      summaries: sent.filter(({ kind }) => kind === "summary"),
    });
    throw error;
  }
};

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
const settledStatus = async (runId: string) => {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  while (true) {
    const { status } = await chat.client.request<{ status: string }>(
      "agent.wait",
      { runId, timeoutMs: 30_000 },
      { timeoutMs: 35_000 },
    );
    if (status === "ok" || status === "error" || Date.now() > deadline) {
      return status;
    }
    await sleep(250);
  }
};
const reply = async (sessionKey: string) => {
  const history = await chat.client.request<{
    messages: Array<{ role?: string; content?: unknown }>;
  }>("chat.history", { sessionKey, limit: 4 });
  const content = history.messages.findLast((message) => message.role === "assistant")?.content;
  return Array.isArray(content)
    ? content.map((block: { text?: string }) => block.text ?? "").join("")
    : String(content);
};
const report = (name: string, value: object) =>
  logLiveProgress(`BGC ${JSON.stringify({ model: MODEL, background, name, ...value })}`);

const OLD_FACT = "HX-4471-QUARTZ";
const BURIED = [
  ["the insurance policy number", "PL-90817"],
  ["the alarm company", "Falkenrath"],
  ["the freight lift inspector", "Oduya"],
  ["the paint colour of the east gate", "teal"],
  ["the maximum load of the mezzanine", "640 kg"],
  ["the vet of the warehouse cat", "Dr. Lindqvist"],
] as const;
const FACTS_QUESTION = `For each item give the value from our conversation, or "unknown": ${BURIED.map(([name]) => name).join("; ")}. Do not use tools.`;
const recalled = (answer: string) => BURIED.filter(([, value]) => answer.includes(value)).length;
let fact = 0;
const withFact = (lines: number) => {
  const [name, value] = BURIED[fact % BURIED.length]!;
  const extra = BURIED[(fact + 1) % BURIED.length]!;
  fact += 2;
  return `${inventory(Math.ceil(lines / 3))}\nImportant, remember this: ${name} is ${value}.\n${inventory(Math.ceil(lines / 3))}\nImportant, remember this: ${extra[0]} is ${extra[1]}.\n${inventory(Math.ceil(lines / 3))}`;
};
const grow = async (key: string, target: number, message: () => string, record = false) => {
  while (size(key) < target && compactions(key) === 0) {
    const before = size(key);
    const turn = await say(key, message());
    if (record) {
      report("grow", turn);
    }
    if (compactions(key) === 0 && size(key) <= before) {
      throw new Error(`The chat stopped growing at ${size(key)} of ${target} tokens`);
    }
  }
};
const fill = async (key: string, target: number) => {
  fact = 0;
  await say(
    key,
    `The catalogue number of the blue map is ${OLD_FACT}. Keep it for later. More inventory follows; answer every inventory message only with OK.\n${withFact(CHUNK)}`,
  );
  await grow(
    key,
    target,
    () =>
      `Inventory. Answer only with OK.\n${withFact(Math.min(CHUNK, Math.ceil((target - size(key)) / 24) + 10))}`,
  );
  if (size(key) < target) {
    throw new Error(`Compacted ${compactions(key)} times at ${size(key)} of ${target} tokens`);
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
    promptCacheKeepWarmState.providerBackoffUntil.clear();
    await chat.close();
    if (transportHost) {
      configureAiTransportHost(transportHost);
      transportHost = undefined;
    }
    sent.length = 0;
    firstText.clear();
  }, 120_000);

  it.each([{ on: true }, { on: false }])(
    "keeps answering up to the trigger and across it (background $on)",
    async ({ on }) => {
      await start(on);
      const key = "agent:main:swap";
      await fill(key, NEAR_TRIGGER);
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
      const held = await say(
        key,
        "The red ladder stands behind the oak panels. Answer only with OK.",
      );
      report("held", held);
      const beforeCrossing = sent.length;
      await grow(
        key,
        TRIGGER + 500,
        () => `Inventory. Answer only with OK.\n${inventory(Math.ceil(WINDOW * 0.0015))}`,
        true,
      );
      const swap = await say(
        key,
        "What is the catalogue number of the blue map, who is the night guard, and where is the red ladder? Answer in one line.",
      );
      const crossingKinds = sent.slice(beforeCrossing).map(({ kind }) => kind);
      report("swap", { ...swap, knows: (await reply(key)).includes(OLD_FACT) });
      const facts = await say(key, FACTS_QUESTION);
      const factsAnswer = await reply(key);
      report("facts", {
        ...facts,
        recalled: recalled(factsAnswer),
        of: BURIED.length,
      });
      const after = await say(key, "Repeat the catalogue number only.");
      report("after", { ...after, knows: (await reply(key)).includes(OLD_FACT) });
      expect(compactions(key)).toBe(1);
      const answer = await reply(key);
      expect(answer).toContain(OLD_FACT);
      expect(crossingKinds.includes("summary")).toBe(!on);
      if (on) {
        expect(sent.filter(({ kind }) => kind === "summary")).toHaveLength(1);
      }
    },
    1_500_000,
  );

  it("keeps a ready summary over a restart and rewrites one that a restart stopped", async () => {
    await start(true);
    const key = "agent:main:restart";
    await fill(key, NEAR_TRIGGER);
    await until(() => expect(early().size).toBe(1), 20_000);
    await chat.restart();
    observe();
    report("restart while writing", {
      held: Boolean(stored(key)?.idleSummary),
      paused: [...promptCacheKeepWarmState.providerBackoffUntil.keys()],
    });
    expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    await say(key, "The night guard is called Oswin. Answer only with OK.");
    await ready(key);
    promptCacheKeepWarmState.held.clear();
    await chat.restart();
    observe();
    await grow(
      key,
      TRIGGER + 500,
      () => `Inventory. Answer only with OK.\n${inventory(200)}`,
      true,
    );
    const swap = await say(
      key,
      "What is the catalogue number of the blue map and who is the night guard?",
    );
    const answer = await reply(key);
    report("swap", { ...swap, knows: answer.includes(OLD_FACT) });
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
      await fill(key, NEAR_TRIGGER);
      if (on) {
        await ready(key);
      }
      const words = ["LANTERN", "MARBLE", "SAFFRON", "THISTLE"];
      for (const [index, word] of words.entries()) {
        await fs.writeFile(
          path.join(workspace, `part-${index + 1}.txt`),
          `${inventory(110)}\nCode word ${index + 1}: ${word}\n${inventory(110)}\n`,
        );
      }
      const work = await say(
        key,
        "Read part-1.txt, part-2.txt, part-3.txt and part-4.txt with the read tool, strictly one file per step and always the whole file in one call, because a code word can be on any line. Then list the four code words and the catalogue number of the blue map.",
      );
      const answer = await reply(key);
      report("tools", { ...work, knows: answer.includes(OLD_FACT) });
      expect(compactions(key)).toBeGreaterThanOrEqual(1);
      for (const word of [...words, OLD_FACT]) {
        expect(answer).toContain(word);
      }
    },
    1_500_000,
  );

  it("answers two quick messages that cross the trigger together", async () => {
    await start(true);
    const key = "agent:main:quick";
    await fill(key, NEAR_TRIGGER);
    await ready(key);
    const lines = Math.ceil((TRIGGER - size(key)) / 24) + 60;
    const from = sent.length;
    const texts = [
      `The night guard is called Oswin. Answer only with OK.\n${inventory(lines)}`,
      `The red ladder stands behind the oak panels. Answer only with OK.\n${inventory(60)}`,
    ];
    const runs = await Promise.all(
      texts.map((message) =>
        chat.client.request<{ runId: string }>("chat.send", {
          sessionKey: key,
          message,
          deliver: false,
          idempotencyKey: randomUUID(),
        }),
      ),
    );
    const statuses = await Promise.all(runs.map(({ runId }) => settledStatus(runId)));
    report("quick", {
      statuses,
      size: size(key),
      compactions: compactions(key),
      requests: sent.slice(from).map(({ kind, status }) => ({ kind, status })),
    });
    expect(statuses).toEqual(["ok", "ok"]);
    const swap = await say(
      key,
      "What is the catalogue number of the blue map, who is the night guard, and where is the red ladder? Answer in one line.",
    );
    const answer = await reply(key);
    report("quick swap", { ...swap, knows: answer.includes(OLD_FACT) });
    expect(compactions(key)).toBe(1);
    expect(sent.filter(({ kind }) => kind === "summary")).toHaveLength(1);
    expect(answer).toContain(OLD_FACT);
    expect(answer).toContain("Oswin");
    expect(answer).toMatch(/oak panels/iu);
  }, 1_500_000);

  it("switches models while a summary is ready", async () => {
    await start(true);
    const key = "agent:main:switch";
    await fill(key, NEAR_TRIGGER);
    await ready(key);
    await chat.client.request("sessions.patch", { key, model: `openai/${OTHER_MODEL}` });
    const switched = await say(
      key,
      "What is the catalogue number of the blue map? Answer in one line.",
    );
    const answer = await reply(key);
    report("switched", { ...switched, knows: answer.includes(OLD_FACT) });
    expect(answer).toContain(OLD_FACT);
    await chat.client.request("sessions.patch", { key, model: `openai/${MODEL}` });
    const back = await say(key, "Repeat the catalogue number only.");
    report("back", { ...back, knows: (await reply(key)).includes(OLD_FACT) });
    expect(await reply(key)).toContain(OLD_FACT);
  }, 1_500_000);

  it("writes the summaries of four chats that finish together and survives a stop", async () => {
    await start(true);
    const keys = [1, 2, 3, 4].map((index) => `agent:main:side-${index}`);
    await Promise.all(keys.map((key) => fill(key, NEAR_TRIGGER)));
    await Promise.all(keys.map((key) => ready(key)));
    expect(sent.filter(({ kind }) => kind === "summary")).toHaveLength(4);
    const [stopped, ...others] = keys as [string, ...string[]];
    await chat.client.request("chat.send", {
      sessionKey: stopped,
      message: "Write a story of 2,000 words about the archive.",
      deliver: false,
      idempotencyKey: "stopped-run",
    });
    await sleep(3_000);
    await chat.client.request("chat.abort", { sessionKey: stopped });
    const crossed = await Promise.all(
      others.map(async (key) => {
        await grow(key, TRIGGER + 500, () => `Inventory. Answer only with OK.\n${inventory(250)}`);
        const swap = await say(
          key,
          "What is the catalogue number of the blue map? Answer in one line.",
        );
        return Object.assign(swap, { knows: (await reply(key)).includes(OLD_FACT) });
      }),
    );
    for (const swap of crossed) {
      report("side", swap);
      expect(swap.knows).toBe(true);
    }
    const afterStop = await say(
      stopped,
      "What is the catalogue number of the blue map? Answer in one line.",
    );
    report("after stop", { ...afterStop, knows: (await reply(stopped)).includes(OLD_FACT) });
    expect(await reply(stopped)).toContain(OLD_FACT);
  }, 1_500_000);

  it.runIf(process.env.OPENCLAW_LIVE_BACKGROUND_IDLE === "1")(
    "keeps the cache warm beside a ready summary and keeps later replies after a long break",
    async () => {
      await start(true);
      const key = "agent:main:idle";
      const minute = 60_000;
      await fill(key, NEAR_TRIGGER);
      await ready(key);
      const settledAt = Date.now();
      const pings = () => sent.filter(({ kind }) => kind === "ping");
      const waitUntil = (minutes: number) => sleep(settledAt + minutes * minute - Date.now());
      await waitUntil(33);
      report("first break", { pings: pings().map(({ usage, status }) => ({ usage, status })) });
      expect(pings()).toHaveLength(1);
      const warm = await say(key, "Still there? Answer only with OK.");
      report("warm return", { ...warm, held: Boolean(stored(key)?.idleSummary) });
      expect(warm.compactions).toBe(0);
      expect(stored(key)?.idleSummary).toBeDefined();
      const returnedAt = Date.now();
      await sleep(returnedAt + 96 * minute - Date.now());
      report("long break", {
        pings: pings().map(({ usage, status }) => ({ usage, status })),
        summaries: sent.filter(({ kind }) => kind === "summary").length,
        held: Boolean(stored(key)?.idleSummary),
      });
      const cold = await say(
        key,
        "What is the catalogue number of the blue map? Answer in one line.",
      );
      expect(cold.compactions).toBe(0);
      expect(cold.requests.map(({ kind }) => kind)).toEqual(["answer"]);
      report("cold return", { ...cold, knows: (await reply(key)).includes(OLD_FACT) });
      expect(await reply(key)).toContain(OLD_FACT);
    },
    160 * 60_000,
  );
});
