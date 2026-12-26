import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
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
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried-by-checkpoint`).join(
  "\n\n",
);

const LARGE_TOOL = "large_record_lookup";
const requests: Array<"answer" | "summary"> = [];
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
let promptCacheKey = false;
let route = { provider: "", model: "" };

const write = (response: Parameters<typeof writeOpenAiResponsesText>[0], text: string) =>
  writeOpenAiResponsesText(response, {
    text,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
    usage: { input_tokens: measured, output_tokens: 20, total_tokens: measured + 20 },
  });

const chat = createChatFixture("measured-chat-size", {
  configure: (config, model) => {
    route = { provider: model.providerId, model: model.modelId };
    const params = { transport: "sse", openaiWsWarmup: false };
    agentDefaults = { ...config.agents?.defaults, models: { [model.modelRef]: { params } } };
    return {
      ...config,
      agents: { ...config.agents, defaults: agentDefaults },
      ...(withEngine
        ? {
            plugins: {
              allow: ["short-view"],
              load: { paths: [pluginDir] },
              slots: { memory: "none", contextEngine: "short-view" },
              entries: { "short-view": { enabled: true } },
            },
          }
        : {}),
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...model.config,
            models: [
              {
                ...buildOpenAiResponsesTestModel(model.modelId, WINDOW, 4_096),
                ...(promptCacheKey ? { compat: { supportsPromptCacheKey: true } } : {}),
              },
            ],
          },
        },
      },
    };
  },
  respond: async (body, _sessionId, response) => {
    if (body.includes(SUMMARY_REQUEST)) {
      requests.push("summary");
      write(response, CHECKPOINT);
      return undefined;
    }
    requests.push("answer");
    answers.push(body);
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
        content: [{ type: "text", text: older }],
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
const plugins = (id: string): OpenClawConfig["plugins"] => ({
  allow: [id],
  load: { paths: [pluginDir] },
  slots: { memory: "none" },
  entries: { [id]: { enabled: true } },
});
const send = (sessionKey: string, text = "What is the state?") =>
  sendChatAndWait(chat.client, sessionKey, `${text} ${"detail ".repeat(1_200)}`);
const writeAgentSettings = async () => {
  const agentDir = resolveAgentDir({}, "main");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }),
  );
};

beforeEach(async () => {
  withEngine = false;
  promptCacheKey = false;
  hooks.assemble = undefined;
  hooks.unavailable = false;
  requests.length = 0;
  answers.length = 0;
}, 120_000);
afterEach(async () => {
  await chat.close();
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

it("answers directly when old tool results are cleared after a restart", async () => {
  promptCacheKey = true;
  await start();
  agentDefaults.contextPruning = { mode: "cache-ttl", ttl: "1s" };
  await chat.restart();
  const key = "agent:main:cleared-tool-results";
  measured = 5_000;
  await send(key, "First");
  const scope = {
    agentId: "main",
    sessionId: stored(key)!.sessionId,
    sessionKey: key,
    storePath: storePath(),
  };
  for (let index = 0; index < 20; index++) {
    const id = `call_${index}`;
    await appendTranscriptMessage(scope, {
      message: makeAgentAssistantMessage({
        ...route,
        content: [{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } }],
        stopReason: "toolUse",
        timestamp: Date.now(),
      }),
    });
    await appendTranscriptMessage(scope, {
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        content: [{ type: "text", text: "record ".repeat(2_200) }],
        isError: false,
        timestamp: Date.now(),
      },
    });
  }
  const measuredAt = 172_000;
  await seedHistory(key, 3, {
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
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)!.length).toBeLessThan(250_000);
  expect(compactions(key)).toBe(0);
}, 180_000);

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
