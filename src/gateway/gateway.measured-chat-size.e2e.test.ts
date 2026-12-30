import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { readWireRequest, writeReply } from "../../test/helpers/fake-model-transports.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { CHECKPOINT_SECTIONS } from "../agents/sessions/compaction/checkpoint.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../agents/test-helpers/agent-message-fixtures.js";
import { createZeroUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { appendTranscriptMessage, loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const WINDOW = 200_000;
const SIDE_REQUEST_CHARS = 10_000;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried-by-checkpoint`).join(
  "\n\n",
);

const OTHER_MODEL = "other-model";
const OFFICIAL_URL = "https://api.openai.com/v1";
const LARGE_TOOL = "large_record_lookup";
const PRIMARY_MODEL = "primary-model";
const requests: Array<"answer" | "refused" | "summary" | "rejected" | "failed summary"> = [];
const answers: string[] = [];
const hooks: {
  assemble?: (messages: AgentMessage[]) => AgentMessage[];
  unavailable?: boolean;
} = {};
Reflect.set(globalThis, "measuredChatSizeTest", hooks);
let agentDefaults: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> = {};
let pluginDir = "";
let measured = 1_000;
let withEngine = false;
let api: "openai-responses" | "anthropic-messages" = "openai-responses";
let withPrimary = false;
let overloaded: string | undefined;
let replies = 0;
let workspaceDir = "";
let route = { provider: "", model: "" };
let fallbackWindow: number | undefined;
let rateLimited = false;
let officialEndpoint = false;
let primaryWindow = WINDOW;
let rateLimits = 0;
let caseNumber = 0;
let summaryFails = false;
let inputLimit = Number.POSITIVE_INFINITY;

const write = (response: ServerResponse, text: string) =>
  writeReply(api, response, { text }, ++replies, { inputTokens: measured });

const chat = createChatFixture("measured-chat-size", {
  configure: (config, mock) => {
    const providerId = officialEndpoint ? "openai" : mock.providerId;
    const modelId = fallbackWindow ? `${mock.modelId}-${caseNumber}` : mock.modelId;
    const model = { ...mock, providerId, modelId, modelRef: `${providerId}/${modelId}` };
    const local = mock.config.baseUrl;
    if (officialEndpoint) {
      const network = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          const target = url.replace(OFFICIAL_URL, local);
          return network(input instanceof Request ? new Request(target, input) : target, init);
        }),
      );
    }
    route = { provider: model.providerId, model: model.modelId };
    const params = { transport: "sse", openaiWsWarmup: false };
    workspaceDir = config.agents?.defaults?.workspace ?? "";
    const otherRef = `${model.providerId}/${OTHER_MODEL}`;
    agentDefaults = {
      ...config.agents?.defaults,
      models: { [model.modelRef]: { params }, ...(fallbackWindow && { [otherRef]: { params } }) },
      ...(fallbackWindow && { model: { primary: model.modelRef, fallbacks: [otherRef] } }),
      ...(withPrimary && {
        model: { primary: `primary/${PRIMARY_MODEL}`, fallbacks: [model.modelRef] },
      }),
    };
    const provider = {
      ...model.config,
      api,
      baseUrl: api === "anthropic-messages" ? local.replace(/\/v1$/u, "") : local,
    };
    const testModel = (id: string, contextWindow: number) => ({
      ...buildOpenAiResponsesTestModel(id, contextWindow, 4_096),
      api,
    });
    return {
      ...config,
      agents: { ...config.agents, defaults: agentDefaults },
      ...((withEngine || officialEndpoint) && {
        plugins: plugins(withEngine ? "short-view" : undefined, withEngine),
      }),
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...provider,
            ...(officialEndpoint && { baseUrl: OFFICIAL_URL }),
            models: [
              testModel(model.modelId, primaryWindow),
              ...(fallbackWindow ? [testModel(OTHER_MODEL, fallbackWindow)] : []),
            ],
          },
          primary: { ...provider, models: [testModel(PRIMARY_MODEL, 5 * WINDOW)] },
        },
      },
    };
  },
  respond: async (body, _sessionId, response) => {
    if (JSON.parse(body).model === overloaded) {
      if (body.length > SIDE_REQUEST_CHARS) {
        requests.push("refused");
      }
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Overloaded", type: "overloaded_error" } }));
      return undefined;
    }
    if (rateLimited && JSON.parse(body).model === route.model) {
      rateLimits += 1;
      response.writeHead(429, { "content-type": "application/json", "retry-after": "600" });
      response.end(
        JSON.stringify({ error: { type: "rate_limit_exceeded", message: "Rate limit" } }),
      );
      return undefined;
    }
    const summary = body.includes(SUMMARY_REQUEST);
    if (body.length > inputLimit || (summary && summaryFails)) {
      const refused = summary ? "failed summary" : "rejected";
      if (requests.at(-1) !== refused) {
        requests.push(refused);
      }
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "Your input exceeds the context window of this model.",
          },
        }),
      );
      return undefined;
    }
    if (summary) {
      requests.push("summary");
      write(response, CHECKPOINT);
      return undefined;
    }
    if (body.length > SIDE_REQUEST_CHARS) {
      requests.push("answer");
      answers.push(body);
    }
    write(response, "Short answer.");
    return undefined;
  },
});

const storePath = () => resolveSessionStorePathCore(undefined, { agentId: "main" });
const stored = (sessionKey: string) =>
  loadSessionEntry({ agentId: "main", sessionKey, storePath: storePath() });
const compactions = (sessionKey: string) => stored(sessionKey)?.compactionCount ?? 0;
const seedHistory = async (
  sessionKey: string,
  turns: number,
  answeredBy: Partial<Parameters<typeof makeAgentAssistantMessage>[0]> = route,
  firstTurn = 0,
) => {
  const older = "detail ".repeat(5_500);
  const scope = {
    agentId: "main",
    sessionId: stored(sessionKey)!.sessionId,
    sessionKey,
    storePath: storePath(),
  };
  for (let turn = 0; turn < turns; turn++) {
    await appendTranscriptMessage(scope, {
      message: makeAgentUserMessage({ content: older, timestamp: Date.now() }),
    });
    await appendTranscriptMessage(scope, {
      message: makeAgentAssistantMessage({
        ...answeredBy,
        content: [{ type: "text", text: `${older}answer-${firstTurn + turn}.` }],
        timestamp: Date.now(),
      }),
    });
  }
  return older.length;
};
const start = async () => {
  await chat.start();
  await writeAgentSettings();
};
const writePlugin = async (id: string, manifest: object, source: string) => {
  pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), `openclaw-${id}-`));
  const files = {
    "package.json": JSON.stringify({
      name: id,
      version: "1.0.0",
      openclaw: { extensions: ["./index.cjs"] },
    }),
    "openclaw.plugin.json": JSON.stringify({
      id,
      activation: { onStartup: true },
      configSchema: { type: "object" },
      ...manifest,
    }),
    "index.cjs": source,
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(pluginDir, name), content);
  }
};
const startWithEngine = async () => {
  await writePlugin(
    "short-view",
    { kind: "context-engine" },
    `module.exports = { id: "short-view", register(api) {
        api.registerContextEngine("short-view", () => {
          if (globalThis.measuredChatSizeTest.unavailable) throw new Error("engine unavailable");
          return {
          info: {
            id: "short-view",
            name: "Short view",
            transcriptSemantics: {
              currentTurnFence: "before-current-turn-entry-v1",
              turnAdvancementIdempotency: "atomic-idempotent-v1",
            },
          },
          ingest: async () => ({ ingested: true }),
          assemble: async ({ messages }) => ({
            messages: globalThis.measuredChatSizeTest.assemble?.(messages) ?? messages,
            estimatedTokens: 0,
          }),
          commitTurn: async () => ({ status: "committed" }),
          compact: async () => ({ ok: true, compacted: false }),
        }; });
    } };`,
  );
  withEngine = true;
  await start();
};
const plugins = (id?: string, engine = false): OpenClawConfig["plugins"] => {
  const ids = [...(id ? [id] : []), ...(officialEndpoint ? ["openai"] : [])];
  return {
    allow: ids,
    load: {
      paths: ids.map((name) => (name === "openai" ? path.resolve("extensions/openai") : pluginDir)),
    },
    slots: { memory: "none", ...(engine && id && { contextEngine: id }) },
    entries: Object.fromEntries(ids.map((name) => [name, { enabled: true }])),
  };
};
const send = (sessionKey: string, text = "What is the state?") =>
  sendChatAndWait(chat.client, sessionKey, `${text} ${"detail ".repeat(1_200)}`);
const writeAgentSettings = async () => {
  const agentDir = resolveAgentDir({}, "main");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      compaction: { keepRecentTokens: 1_000 },
      retry: { provider: { maxRetries: 0 } },
    }),
  );
};

beforeEach(async () => {
  withEngine = false;
  fallbackWindow = undefined;
  rateLimited = false;
  officialEndpoint = false;
  primaryWindow = WINDOW;
  rateLimits = 0;
  caseNumber += 1;
  summaryFails = false;
  inputLimit = Number.POSITIVE_INFINITY;
  withPrimary = false;
  overloaded = undefined;
  api = "openai-responses";
  hooks.assemble = undefined;
  hooks.unavailable = false;
  requests.length = 0;
  answers.length = 0;
}, 120_000);
afterEach(async () => {
  await chat.close();
  vi.unstubAllGlobals();
  if (pluginDir) {
    await fs.rm(pluginDir, { recursive: true, force: true });
    pluginDir = "";
  }
}, 120_000);

it.each([
  { size: "fits", measuredAt: 100_000, turns: 10, expected: ["answer"] },
  { size: "is over the trigger", measuredAt: 172_000, turns: 3, expected: ["summary", "answer"] },
])(
  "uses the measured size of a chat that $size after a restart",
  async ({ measuredAt, turns, expected }) => {
    await start();
    const key = `agent:main:measured-${measuredAt}`;
    measured = 5_000;
    await send(key, "First");
    await seedHistory(key, turns, {
      ...route,
      usage: {
        ...createZeroUsageFixture(),
        input: measuredAt,
        totalTokens: measuredAt,
        contextUsage: { state: "available", promptTokens: measuredAt, totalTokens: measuredAt },
      },
    });
    await waitForSessionMaintenance(key);
    await chat.restart();
    requests.length = 0;
    await send(key, "Second");
    expect(requests).toEqual(expected);
    expect(answers.at(-1)).toContain("Second");
    expect(compactions(key)).toBe(expected.length - 1);
  },
  180_000,
);

it.each([
  { view: "a model switch", older: { model: "previous-model" }, last: { model: "previous-model" } },
  {
    view: "an idle return",
    older: {},
    last: { __openclaw: { contextHandoff: { omitted: 18, idle: true } } },
  },
])(
  "measures the chat again when a restart ends the shortened view of $view",
  async ({ view, older, last }) => {
    await start();
    const key = `agent:main:${view.replaceAll(" ", "-")}`;
    agentDefaults.contextHandoff = { maxBytes: 20_000 };
    await chat.restart();
    measured = 5_000;
    await send(key, "First");
    const messageLength = await seedHistory(key, 9, { ...route, ...older });
    await seedHistory(key, 1, { ...route, ...last });
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    expect(answers.at(-1)!.length).toBeLessThan(messageLength * 5);
    agentDefaults.contextHandoff = { maxBytes: 0 };
    await chat.restart();
    requests.length = 0;
    await send(key, "Third");
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

it.each([
  { size: "still fits", bytes: 400_000, measuredAt: 60_000, expected: ["answer"] },
  { size: "is full", bytes: 160_000, measuredAt: 160_000, expected: ["summary", "answer"] },
])(
  "uses the measured size of an idle return view that $size",
  async ({ bytes, measuredAt, expected }) => {
    await start();
    const key = `agent:main:measured-view-${measuredAt}`;
    agentDefaults.contextHandoff = { maxBytes: bytes };
    await chat.restart();
    measured = 5_000;
    await send(key, "First");
    const messageLength = await seedHistory(key, 9);
    const idleView = { __openclaw: { contextHandoff: { omitted: 18, idle: true } } };
    await seedHistory(key, 1, { ...route, ...idleView });
    measured = measuredAt;
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["answer", "answer"]);
    expect(answers.at(-1)!.length).toBeLessThan(messageLength * 16);
    requests.length = 0;
    await send(key, `Third ${"detail ".repeat(16_000)}`);
    expect(requests).toEqual(expected);
    expect(answers.at(-1)).toContain("Third");
    expect(compactions(key)).toBe(expected.length - 1);
  },
  180_000,
);

it("uses the measured size after several replies and a restart", async () => {
  await start();
  const key = "agent:main:several-replies";
  measured = 5_000;
  await send(key, "First");
  const olderLength = await seedHistory(key, 10, {
    ...route,
    usage: {
      ...createZeroUsageFixture(),
      input: 150_000,
      totalTokens: 150_000,
      contextUsage: { state: "available", promptTokens: 150_000, totalTokens: 150_000 },
    },
  });
  measured = 150_000;
  await send(key, "Second");
  await send(key, "Third");
  await waitForSessionMaintenance(key);
  expect(requests).toEqual(["answer", "answer", "answer"]);
  await chat.restart();
  requests.length = 0;
  await send(key, "Fourth");
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)!.length).toBeGreaterThan(olderLength * 20);
}, 180_000);

it.each([
  { transport: "openai-responses", primaryOnce: "never answered" },
  { transport: "anthropic-messages", primaryOnce: "answered" },
] as const)(
  "keeps a fallback's prompt and measured size when a primary that once $primaryOnce refuses again",
  async ({ transport, primaryOnce }) => {
    api = transport;
    withPrimary = true;
    await start();
    const key = "agent:main:refused-primary";
    measured = 5_000;
    if (primaryOnce === "answered") {
      await send(key, "Before");
      requests.length = 0;
    }
    overloaded = PRIMARY_MODEL;
    await send(key, "First");
    await seedHistory(key, 10, { ...countedBy(route.model, 150_000), api });
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "# Rules\n\nAnswer in one line.\n");
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    if (primaryOnce === "never answered") {
      await chat.restart();
    }
    await send(key, "Third");
    expect(requests).toEqual(["refused", "answer", "refused", "answer", "refused", "answer"]);
    const [first, second, third] = answers
      .slice(-3)
      .map((body) => readWireRequest(api, JSON.parse(body)));
    for (const later of [second!, third!]) {
      expect(later).toMatchObject({ system: first!.system, tools: first!.tools });
      expect(later.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
      expect(later.text).toContain("Answer in one line.");
    }
  },
  180_000,
);

it("measures the chat again when a restart brings older messages back", async () => {
  await start();
  const sessionKey = "agent:main:telegram:direct:1001";
  const channelEnv = ["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"];
  const env = captureEnv(channelEnv);
  onTestFinished(() => env.restore());
  channelEnv.forEach((name) => setTestEnvValue(name, "0"));
  await chat.restart({ channels: { telegram: { enabled: false, dmHistoryLimit: 1 } } });
  measured = 5_000;
  await send(sessionKey, "First");
  const messageLength = await seedHistory(sessionKey, 10);
  await send(sessionKey, "Second");
  await waitForSessionMaintenance(sessionKey);
  await chat.restart({ channels: { telegram: { enabled: false, dmHistoryLimit: 50 } } });
  requests.length = 0;
  const limited = answers.at(-1)!.length;
  await send(sessionKey, "Third");
  expect(limited).toBeLessThan(messageLength * 5);
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(sessionKey)).toBe(1);
}, 180_000);

it("summarizes in front once a context engine restores the whole chat", async () => {
  await startWithEngine();
  const key = "agent:main:engine";
  measured = 5_000;
  await send(key, "First");
  const messageLength = await seedHistory(key, 10);
  hooks.assemble = vi.fn((messages: AgentMessage[]) => messages.slice(-2));
  await send(key, "Second");
  await waitForSessionMaintenance(key);
  expect(hooks.assemble).toHaveBeenCalled();
  expect(requests).toEqual(["answer", "answer"]);
  expect(answers.at(-1)!.length).toBeLessThan(messageLength * 5);

  await chat.restart();
  hooks.assemble = undefined;
  requests.length = 0;
  await send(key, "Third");
  expect(requests).toEqual(["summary", "answer"]);
}, 180_000);

it.each([
  { change: "removes its plugin", next: () => undefined },
  { change: "only deselects it", next: () => plugins("short-view") },
  { change: "cannot start it", next: "unavailable" as const },
])(
  "measures a chat that a context engine shortened when a restart $change",
  async ({ next }) => {
    await startWithEngine();
    const key = "agent:main:engine-removed";
    measured = 5_000;
    await send(key, "First");
    await seedHistory(key, 10);
    hooks.assemble = vi.fn((messages: AgentMessage[]) => messages.slice(-2));
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    expect(hooks.assemble).toHaveBeenCalled();
    expect(requests).toEqual(["answer", "answer"]);
    hooks.unavailable = next === "unavailable";
    await chat.restart(next === "unavailable" ? undefined : { plugins: next() });
    requests.length = 0;
    await send(key, "Third");
    expect(requests).toEqual(["summary", "answer"]);
    expect(answers.at(-1)).toContain("Third");
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

it.each([
  { change: "drops the history limit", next: undefined, expected: ["summary", "answer"] },
  { change: "keeps the history limit", next: "64kb", expected: ["answer"] },
])(
  "after a restart that $change",
  async ({ next, expected }) => {
    await start();
    const compaction = agentDefaults.compaction;
    agentDefaults.compaction = { ...compaction, maxActiveTranscriptBytes: "64kb" };
    await chat.restart();
    const key = "agent:main:history-limit";
    measured = 5_000;
    await send(key, "First");
    const messageLength = await seedHistory(key, 10);
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    expect(answers.at(-1)!.length).toBeLessThan(messageLength * 5);
    agentDefaults.compaction = { ...compaction, maxActiveTranscriptBytes: next };
    await chat.restart();
    requests.length = 0;
    await send(key, "Third");
    expect(requests).toEqual(expected);
    expect(answers.at(-1)).toContain("Third");
    expect(compactions(key)).toBe(expected.length - 1);
  },
  180_000,
);

it.each([
  { change: "allows a tool with a large schema", deny: [], expected: ["summary", "answer"] },
  { change: "keeps the same tools", deny: [LARGE_TOOL], expected: ["answer"] },
])(
  "after a restart that $change",
  async ({ deny, expected }) => {
    await writePlugin(
      "large-tool",
      { contracts: { tools: [LARGE_TOOL] } },
      `module.exports = { id: "large-tool", register(api) {
        api.registerTool({
          name: "${LARGE_TOOL}",
          label: "Large tool",
          description: "Looks up a record. " + "schema ".repeat(35_000),
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "none" }] }),
        });
    } };`,
    );
    await start();
    const tools = { toolSearch: false, deny: [LARGE_TOOL] };
    await chat.restart({ plugins: plugins("large-tool"), tools });
    const key = "agent:main:large-tool";
    measured = 5_000;
    await send(key, "First");
    await seedHistory(key, 4, {
      ...route,
      usage: {
        ...createZeroUsageFixture(),
        input: 150_000,
        totalTokens: 150_000,
        contextUsage: { state: "available", promptTokens: 150_000, totalTokens: 150_000 },
      },
    });
    await waitForSessionMaintenance(key);
    expect(answers.at(-1)).not.toContain(LARGE_TOOL);
    await chat.restart({ tools: { ...tools, deny } });
    requests.length = 0;
    await send(key, "Second");
    expect(requests).toEqual(expected);
    expect(answers.at(-1)!.includes(LARGE_TOOL)).toBe(deny.length === 0);
  },
  180_000,
);

const expectWholeHistory = (kept: boolean, turns = 10) => {
  const sent = Array.from({ length: turns }, (_, turn) =>
    answers.at(-1)!.includes(`answer-${turn}.`),
  );
  expect(sent.every(Boolean)).toBe(kept);
};

const countedBy = (model: string, tokens: number) => ({
  ...route,
  model,
  usage: {
    ...createZeroUsageFixture(),
    input: tokens,
    totalTokens: tokens,
    contextUsage: { state: "available" as const, promptTokens: tokens, totalTokens: tokens },
  },
});

it.each([
  { chat: "that fits", tokens: 100_000, expected: ["answer"] },
  {
    chat: "that fits, on another endpoint",
    tokens: 100_000,
    official: false,
    expected: ["summary", "answer"],
  },
  {
    chat: "that is full",
    tokens: 172_000,
    turns: 4,
    primary: 400_000,
    expected: ["summary", "answer"],
  },
  {
    chat: "too large for its window",
    tokens: 100_000,
    window: 120_000,
    expected: ["summary", "answer"],
  },
  {
    chat: "last counted in a shortened view",
    tokens: 20_000,
    marked: true,
    expected: ["summary", "answer"],
  },
])(
  "after a rate limit, a fallback of the same provider takes over a chat $chat",
  async ({ tokens, window, primary, marked, official = true, turns = 10, expected }) => {
    officialEndpoint = official;
    primaryWindow = primary ?? WINDOW;
    fallbackWindow = window ?? WINDOW;
    await start();
    const key = `agent:main:fallback-${caseNumber}`;
    measured = 5_000;
    await send(key, "First");
    const view = { __openclaw: { contextHandoff: { omitted: 18 } } };
    await seedHistory(key, 1, { ...countedBy(route.model, tokens), ...(marked && view) });
    await seedHistory(key, turns - 1, countedBy(route.model, tokens), 1);
    await waitForSessionMaintenance(key);
    requests.length = 0;
    rateLimited = true;
    await send(key, "Second");
    expect(requests).toEqual(expected);
    expect(rateLimits).toBeGreaterThan(0);
    expect(JSON.parse(answers.at(-1)!).model).toBe(OTHER_MODEL);
    expect(answers.at(-1)).toContain("Second");
    expectWholeHistory(expected.length === 1, turns);
    expect(compactions(key)).toBe(expected.length - 1);
  },
  180_000,
);

it.each([
  { next: "refuses again", expected: ["refused", "answer"] },
  { next: "is asked again after a restart", restart: true, expected: ["answer"] },
])(
  "keeps the size counted by a primary that answered once after its fallback and $next",
  async ({ restart, expected }) => {
    officialEndpoint = true;
    fallbackWindow = WINDOW;
    await start();
    const key = `agent:main:returned-primary-${caseNumber}`;
    measured = 5_000;
    await send(key, "First");
    overloaded = route.model;
    await send(key, "Second");
    await seedHistory(key, 10, countedBy(OTHER_MODEL, 150_000));
    overloaded = undefined;
    measured = 150_000;
    await send(key, "Third");
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["answer", "refused", "answer", "answer"]);
    requests.length = 0;
    if (restart) {
      await chat.restart();
    } else {
      overloaded = route.model;
    }
    await send(key, "Fourth");
    expect(requests).toEqual(expected);
    expect(JSON.parse(answers.at(-1)!).model).toBe(restart ? route.model : OTHER_MODEL);
    expect(answers.at(-1)).toContain("Fourth");
    expectWholeHistory(true);
  },
  180_000,
);

it("after a context engine is removed, a newly chosen model measures the whole chat", async () => {
  officialEndpoint = true;
  fallbackWindow = WINDOW;
  await startWithEngine();
  const key = "agent:main:engine-switch";
  measured = 5_000;
  await send(key, "First");
  await seedHistory(key, 10);
  hooks.assemble = vi.fn((messages: AgentMessage[]) => messages.slice(-2));
  await send(key, "Second");
  await waitForSessionMaintenance(key);
  expect(hooks.assemble).toHaveBeenCalled();
  await chat.restart({ plugins: plugins() });
  await chat.client.request("sessions.patch", { key, model: `${route.provider}/${OTHER_MODEL}` });
  requests.length = 0;
  await send(key, "Third");
  expect(requests).toEqual(["summary", "answer"]);
  expect(JSON.parse(answers.at(-1)!).model).toBe(OTHER_MODEL);
  expect(compactions(key)).toBe(1);
}, 180_000);

it.each([
  { view: "the whole chat", expected: ["answer"] },
  { view: "a shortened view", marked: true, expected: ["summary", "answer"] },
])(
  "after a restart, a chat another model once answered from $view",
  async ({ marked, expected }) => {
    fallbackWindow = WINDOW;
    await start();
    const key = "agent:main:returned";
    measured = 5_000;
    await send(key, "First");
    const view = { __openclaw: { contextHandoff: { omitted: 18 } } };
    await seedHistory(key, 1, { ...countedBy(OTHER_MODEL, 20_000), ...(marked && view) });
    await seedHistory(key, 9, countedBy(route.model, 100_000), 1);
    await waitForSessionMaintenance(key);
    await chat.restart();
    requests.length = 0;
    await send(key, "Second");
    expect(requests).toEqual(expected);
    expect(JSON.parse(answers.at(-1)!).model).toBe(route.model);
    expect(answers.at(-1)).toContain("Second");
    expectWholeHistory(expected.length === 1);
    expect(compactions(key)).toBe(expected.length - 1);
  },
  180_000,
);

it.each([
  { next: "another model whose summary works", other: true, expected: ["summary", "answer"] },
  {
    next: "another model whose summary fails too",
    other: true,
    fails: true,
    expected: ["failed summary", "answer"],
  },
  { next: "the same model after a restart", expected: ["summary", "answer"] },
])(
  "after a failed summary shortened the request, $next answers",
  async ({ other, fails = false, expected }) => {
    officialEndpoint = true;
    fallbackWindow = WINDOW;
    await start();
    const key = `agent:main:shortened-request-${caseNumber}`;
    measured = 5_000;
    await send(key, "First");
    await seedHistory(key, 14);
    inputLimit = WINDOW * 4;
    summaryFails = true;
    measured = 60_000;
    requests.length = 0;
    await send(key, "Second");
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["failed summary", "answer"]);
    expect(JSON.parse(answers.at(-1)!).model).toBe(route.model);
    if (other) {
      await chat.client.request("sessions.patch", {
        key,
        model: `${route.provider}/${OTHER_MODEL}`,
      });
    } else {
      await chat.restart();
    }
    summaryFails = fails;
    requests.length = 0;
    await send(key, "Third");
    expect(requests).toEqual(expected);
    expect(JSON.parse(answers.at(-1)!).model).toBe(other ? OTHER_MODEL : route.model);
    expect(answers.at(-1)).toContain("Third");
  },
  180_000,
);

it("answers after a switch when an older version saved a shortened reply without its mark", async () => {
  officialEndpoint = true;
  fallbackWindow = WINDOW;
  await start();
  const key = `agent:main:unmarked-reply-${caseNumber}`;
  measured = 5_000;
  await send(key, "First");
  await seedHistory(key, 14, countedBy(route.model, 60_000));
  inputLimit = WINDOW * 4;
  summaryFails = true;
  await chat.client.request("sessions.patch", { key, model: `${route.provider}/${OTHER_MODEL}` });
  requests.length = 0;

  await send(key, "Second");

  expect(requests).toEqual(["rejected", "failed summary", "answer"]);
  expect(JSON.parse(answers.at(-1)!).model).toBe(OTHER_MODEL);
  expect(answers.at(-1)).toContain("Second");
}, 180_000);
