import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { CHECKPOINT_SECTIONS } from "../agents/sessions/compaction/checkpoint.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../agents/test-helpers/agent-message-fixtures.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { appendTranscriptMessage, loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const WINDOW = 200_000;
const ABOVE_SOFT_LIMIT = 172_000;
const OVER_LIMIT = 195_500;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried-by-checkpoint`).join(
  "\n\n",
);

type HeldSummary = { body: string; response: ServerResponse; finish: () => void };
const requests: Array<"answer" | "notes" | "summary"> = [];
const answers: string[] = [];
const held: HeldSummary[] = [];
const summaryBodies: string[] = [];
const hooks: {
  afterCompaction?: () => Promise<void>;
  beforePrompt?: () => object;
  replySending?: (payload: { text?: string; isCompactionNotice?: boolean }) => void;
} = {};
Reflect.set(globalThis, "afterReplyCompactionTest", hooks);
let agentDefaults: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> = {};
let onAnswer: (() => void) | undefined;
let pluginDir = "";
let fixedOutput: number | undefined;
let measured = 1_000;
let toolRounds: number[] = [];
let memory = false;
let route = { provider: "", model: "" };
let summaries: "hold" | "write" | "fail" = "hold";

const writeCompletion = (
  response: ServerResponse,
  delta: object,
  inputTokens: number,
  finishReason = "stop",
) => {
  const chunk = (content: object, finish: string | null, usage?: object) =>
    `data: ${JSON.stringify({
      id: `chatcmpl_${randomUUID()}`,
      object: "chat.completion.chunk",
      created: 0,
      model: route.model,
      choices: [{ index: 0, delta: content, finish_reason: finish }],
      usage,
    })}\n\n`;
  const usage = {
    prompt_tokens: inputTokens,
    completion_tokens: 20,
    total_tokens: inputTokens + 20,
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finishReason, usage)}data: [DONE]\n\n`,
  );
};
const write = (response: ServerResponse, text: string, inputTokens: number) =>
  fixedOutput
    ? writeCompletion(response, { content: text }, inputTokens)
    : writeOpenAiResponsesText(response, {
        text,
        messageId: `msg_${randomUUID()}`,
        responseId: `resp_${randomUUID()}`,
        usage: { input_tokens: inputTokens, output_tokens: 20, total_tokens: inputTokens + 20 },
      });

const chat = createChatFixture("after-reply-compaction", {
  configure: (config, model) => {
    route = { provider: model.providerId, model: model.modelId };
    const testModel = buildOpenAiResponsesTestModel(model.modelId, WINDOW, 4_096);
    const api = fixedOutput ? "openai-completions" : "openai-responses";
    const params = {
      transport: "sse",
      openaiWsWarmup: false,
      ...(fixedOutput ? { extra_body: { max_tokens: fixedOutput } } : {}),
    };
    agentDefaults = { ...config.agents?.defaults, models: { [model.modelRef]: { params } } };
    return {
      ...config,
      agents: { ...config.agents, defaults: agentDefaults },
      ...(memory
        ? {
            plugins: {
              allow: ["memory-core", "compaction-gate"],
              load: { paths: [path.resolve("extensions/memory-core"), pluginDir] },
              slots: { memory: "memory-core" },
              entries: {
                "memory-core": { enabled: true },
                "compaction-gate": { enabled: true, hooks: { allowConversationAccess: true } },
              },
            },
          }
        : {}),
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...model.config,
            api,
            models: [{ ...testModel, api }],
          },
        },
      },
    };
  },
  respond: async (body, _sessionId, response) => {
    if (body.includes("Pre-compaction memory flush") && !body.includes(SUMMARY_REQUEST)) {
      requests.push("notes");
      write(response, "NO_REPLY", 1_000);
      return undefined;
    }
    if (!body.includes(SUMMARY_REQUEST)) {
      requests.push("answer");
      answers.push(body);
      onAnswer?.();
      const toolRound = toolRounds.shift();
      if (toolRound === undefined) {
        write(response, "Short answer.", measured);
        return undefined;
      }
      const call = {
        index: 0,
        id: `call_${randomUUID()}`,
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) },
      };
      writeCompletion(response, { tool_calls: [call] }, toolRound, "tool_calls");
      return undefined;
    }
    requests.push("summary");
    summaryBodies.push(body);
    if (summaries === "fail") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "summary refused" } }));
      return undefined;
    }
    const finish = () => write(response, CHECKPOINT, measured);
    if (summaries === "write") {
      finish();
    } else {
      held.push({ body, response, finish });
    }
    return undefined;
  },
});

const storePath = () => resolveSessionStorePathCore(undefined, { agentId: "main" });
const stored = (sessionKey: string) =>
  loadSessionEntry({ agentId: "main", sessionKey, storePath: storePath() });
const compactions = (sessionKey: string) => stored(sessionKey)?.compactionCount ?? 0;
const seedHistory = async (sessionKey: string, turns: number, answeredBy = route) => {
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
const startWithMemory = async () => {
  await chat.close();
  pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-compaction-gate-"));
  const id = "compaction-gate";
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
    }),
    "index.cjs": `module.exports = { id: "${id}", register(api) {
      api.on("after_compaction", () => globalThis.afterReplyCompactionTest.afterCompaction?.());
      api.on("before_prompt_build", () => globalThis.afterReplyCompactionTest.beforePrompt?.());
      api.on("reply_payload_sending", (event) => globalThis.afterReplyCompactionTest.replySending?.(event.payload));
    } };`,
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(pluginDir, name), content);
  }
  memory = true;
  await chat.start();
  await writeAgentSettings({ keepRecentTokens: 1_000 });
};
const send = (sessionKey: string, text = "What is the state?") =>
  sendChatAndWait(chat.client, sessionKey, `${text} ${"detail ".repeat(1_200)}`);
const fill = async (sessionKey: string, size = ABOVE_SOFT_LIMIT) => {
  measured = 1_000;
  await send(sessionKey);
  await send(sessionKey);
  measured = size;
  requests.length = 0;
  await send(sessionKey);
};
const writeAgentSettings = async (compaction: {
  enabled?: boolean;
  keepRecentTokens?: number;
  reserveTokens?: number;
}) => {
  const agentDir = resolveAgentDir({}, "main");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ compaction }));
};
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });

beforeEach(async () => {
  summaries = "hold";
  memory = false;
  fixedOutput = undefined;
  toolRounds = [];
  onAnswer = undefined;
  hooks.afterCompaction = undefined;
  hooks.beforePrompt = undefined;
  hooks.replySending = undefined;
  summaryBodies.length = 0;
  await chat.start();
  await writeAgentSettings({ keepRecentTokens: 1_000 });
}, 120_000);
afterEach(async () => {
  for (const { response } of held.splice(0)) {
    response.destroy();
  }
  await chat.close();
  if (pluginDir) {
    await fs.rm(pluginDir, { recursive: true, force: true });
    pluginDir = "";
  }
}, 120_000);

it("answers first, yields the summary to a new message and commits it when idle", async () => {
  const key = "agent:main:long";
  await fill(key);
  await until(() => expect(held).toHaveLength(1));
  expect(requests).toEqual(["answer", "summary"]);

  await send(key, "Second question");
  expect(requests.slice(0, 3)).toEqual(["answer", "summary", "answer"]);
  expect(held[0]?.response.destroyed).toBe(true);
  expect(compactions(key)).toBe(0);
  expect(answers.at(-1)).not.toContain("carried-by-checkpoint");

  await until(() => expect(held).toHaveLength(2));
  held[1]?.finish();
  await until(() => expect(compactions(key)).toBe(1));
  measured = 5_000;
  await send(key, "Third question");
  expect(requests).toEqual(["answer", "summary", "answer", "summary", "answer"]);
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(answers.at(-1)).toContain("Second question");
  expect(chat.errors).toEqual([]);
}, 120_000);

it("answers first after a restart during the summary and keeps using the stored size", async () => {
  const key = "agent:main:restarted";
  await fill(key);
  await until(() => expect(held).toHaveLength(1));
  await chat.restart();
  expect(compactions(key)).toBe(0);
  measured = OVER_LIMIT;
  await send(key, "After the restart");
  expect(requests.slice(0, 3)).toEqual(["answer", "summary", "answer"]);
  await until(() => expect(held).toHaveLength(2));

  await chat.restart();
  summaries = "write";
  requests.length = 0;
  measured = 5_000;
  await send(key, "Measured before the restart");
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 120_000);

it("answers after a failed summary and summarizes first once the request cannot fit", async () => {
  const key = "agent:main:failed";
  summaries = "fail";
  await fill(key);
  await until(() => expect(requests).toContain("summary"));
  await waitForSessionMaintenance(key);
  requests.length = 0;
  measured = OVER_LIMIT;
  await send(key, "After the failure");
  expect(requests[0]).toBe("answer");
  await until(() => expect(requests).toContain("summary"));
  await waitForSessionMaintenance(key);
  expect(compactions(key)).toBe(0);

  summaries = "write";
  requests.length = 0;
  measured = 5_000;
  await send(key, "Over the limit");
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 120_000);

it.each([
  { chatName: "opted-out", settings: { enabled: false, keepRecentTokens: 1_000 } },
  { chatName: "inside-the-recent-tail", settings: { keepRecentTokens: 100_000 } },
])(
  "keeps an $chatName chat as it is after replies",
  async ({ chatName, settings }) => {
    const key = `agent:main:${chatName}`;
    await writeAgentSettings(settings);
    summaries = "write";
    await fill(key);
    await waitForSessionMaintenance(key);
    await send(key, "Next question");
    await waitForSessionMaintenance(key);
    expect(requests).toEqual(["answer", "answer"]);
    expect(compactions(key)).toBe(0);
  },
  120_000,
);

it("saves notes and then summarizes at a larger agent reserve", async () => {
  await startWithMemory();
  await writeAgentSettings({ keepRecentTokens: 1_000, reserveTokens: 40_000 });
  const key = "agent:main:larger-reserve";
  summaries = "write";
  await fill(key, 161_000);
  await until(() => expect(compactions(key)).toBe(1));
  expect(requests).toEqual(["answer", "notes", "summary"]);
}, 180_000);

it("settles a stored summary before the next message goes on", async () => {
  await startWithMemory();
  const key = "agent:main:settled";
  const entered = createDeferred();
  const release = createDeferred();
  hooks.afterCompaction = async () => {
    entered.resolve();
    await release.promise;
  };
  summaries = "write";
  await fill(key);
  await entered.promise;
  expect(requests).toEqual(["answer", "notes", "summary"]);
  expect(compactions(key)).toBe(0);

  let beforeAnswer: ReturnType<typeof stored>;
  onAnswer = () => (beforeAnswer ??= stored(key));
  hooks.afterCompaction = undefined;
  requests.length = 0;
  const next = send(key, "Sent during the bookkeeping");
  await delay(1_000);
  release.resolve();
  await next;
  expect(beforeAnswer).toMatchObject({ compactionCount: 1, totalTokensFresh: true });
  expect(beforeAnswer?.totalTokens).toBeLessThan(ABOVE_SOFT_LIMIT / 2);
  await until(() => expect(requests).toEqual(["answer", "notes", "summary"]));
  await until(() => expect(compactions(key)).toBe(2));
}, 180_000);

it("leaves room for the output limit that the background summary really sends", async () => {
  await chat.close();
  fixedOutput = 70_000;
  await chat.start();
  await writeAgentSettings({ keepRecentTokens: 1_000 });
  const key = "agent:main:fixed-output";
  summaries = "write";
  measured = 1_000;
  await send(key, "First");
  await seedHistory(key, 6);
  measured = ABOVE_SOFT_LIMIT;
  requests.length = 0;
  await send(key, "Second");
  await until(() => expect(compactions(key)).toBe(1));
  expect(requests).toEqual(["answer", "summary"]);
  const body = summaryBodies[0]!;
  expect(JSON.parse(body)).toMatchObject({ max_tokens: fixedOutput });
  const tokensPerByte = ABOVE_SOFT_LIMIT / answers.at(-1)!.length;
  expect(body.length * tokensPerByte + fixedOutput).toBeLessThanOrEqual(WINDOW);
}, 180_000);

it("summarizes between tool rounds once the output limit no longer fits", async () => {
  await chat.close();
  fixedOutput = 24_000;
  await chat.start();
  await writeAgentSettings({ keepRecentTokens: 1_000 });
  await fs.writeFile(path.join(agentDefaults.workspace!, "note.txt"), "A short note.");
  const key = "agent:main:tool-rounds";
  summaries = "write";
  measured = 1_000;
  await send(key, "First");
  await seedHistory(key, 6);
  requests.length = 0;
  toolRounds = [175_000, 179_000];
  await send(key, "Second");
  expect(requests).toEqual(["answer", "answer", "summary", "answer"]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ max_tokens: fixedOutput });
  expect(compactions(key)).toBe(1);
}, 180_000);

it.each([
  { prompt: "replaced", hook: { systemPrompt: "Only this instruction." }, answersFirst: false },
  { prompt: "tool-limited", hook: { toolsAllow: ["read"] }, answersFirst: false },
  { prompt: "extended", hook: { appendSystemContext: "Added by a hook." }, answersFirst: true },
])(
  "keeps workspace files a hook left out away from the summary ($prompt prompt)",
  async ({ prompt, hook, answersFirst }) => {
    await startWithMemory();
    const marker = "workspace-file-marker";
    await fs.writeFile(path.join(agentDefaults.workspace!, "AGENTS.md"), `# Rules\n${marker}\n`);
    hooks.beforePrompt = () => hook;
    const key = `agent:main:${prompt}-prompt`;
    const order = () => requests.filter((request) => request !== "notes");
    summaries = "write";
    await fill(key);
    if (answersFirst) {
      await until(() => expect(compactions(key)).toBe(1));
    }
    await waitForSessionMaintenance(key);
    expect(answers.at(-1)?.includes(marker)).toBe(prompt !== "replaced");
    expect(order()).toEqual(answersFirst ? ["answer", "summary"] : ["answer"]);

    measured = 5_000;
    await send(key, "Next question");
    expect(order()).toEqual(["answer", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
    expect(summaryBodies).toHaveLength(1);
    for (const content of [marker, "- write: Write files"]) {
      expect(answers.at(-1)?.includes(content)).toBe(answers.at(-2)?.includes(content));
      expect(summaryBodies[0]?.includes(content)).toBe(answers.at(-1)?.includes(content));
    }
  },
  180_000,
);

it.each([
  { notifyUser: true, sent: ["🧹 Compacting context...", "🧹 Compaction complete"] },
  { notifyUser: false, sent: [] },
])(
  "keeps the summary and its notices in front only for chats that asked (notifyUser $notifyUser)",
  async ({ notifyUser, sent }) => {
    await startWithMemory();
    agentDefaults.compaction = { ...agentDefaults.compaction, notifyUser };
    await chat.restart();
    const notices: Array<string | undefined> = [];
    hooks.replySending = ({ text, isCompactionNotice }) => {
      if (isCompactionNotice) {
        notices.push(text);
      }
    };
    const key = `agent:main:notify-${notifyUser}`;
    const order = () => requests.filter((request) => request !== "notes");
    summaries = "write";
    await fill(key);
    if (!notifyUser) {
      await until(() => expect(compactions(key)).toBe(1));
    }
    await waitForSessionMaintenance(key);
    expect(order()).toEqual(notifyUser ? ["answer"] : ["answer", "summary"]);

    measured = 5_000;
    await send(key, "Next question");
    expect(order()).toEqual(["answer", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
    expect(notices).toEqual(sent);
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
    summaries = "write";
    requests.length = 0;
    await send(key, "Third");
    expect(requests).toEqual(["summary", "answer"]);
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

it("stops the summary for a message sent through the agent method", async () => {
  const key = "agent:main:agent-method";
  await fill(key);
  await until(() => expect(held).toHaveLength(1));
  const { runId } = await chat.client.request<{ runId: string }>("agent", {
    sessionKey: key,
    message: "Sent through the agent method",
    idempotencyKey: randomUUID(),
  });
  const result = await chat.client.request<{ status: string }>(
    "agent.wait",
    { runId, timeoutMs: 20_000 },
    { timeoutMs: 25_000 },
  );
  expect(result.status).toBe("ok");
  expect(requests.slice(0, 3)).toEqual(["answer", "summary", "answer"]);
  expect(held[0]?.response.destroyed).toBe(true);
  expect(compactions(key)).toBe(0);
}, 120_000);

it("measures the chat again when a restart brings older messages back", async () => {
  const sessionKey = "agent:main:telegram:direct:1001";
  const channelEnv = ["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"];
  const env = captureEnv(channelEnv);
  onTestFinished(() => env.restore());
  channelEnv.forEach((name) => setTestEnvValue(name, "0"));
  await chat.restart({ telegram: { enabled: false, dmHistoryLimit: 1 } });
  measured = 5_000;
  await send(sessionKey, "First");
  const messageLength = await seedHistory(sessionKey, 10);
  await send(sessionKey, "Second");
  await waitForSessionMaintenance(sessionKey);
  await chat.restart({ telegram: { enabled: false, dmHistoryLimit: 50 } });
  summaries = "write";
  requests.length = 0;
  const limited = answers.at(-1)!.length;
  await send(sessionKey, "Third");
  expect(limited).toBeLessThan(messageLength * 5);
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(sessionKey)).toBe(1);
}, 180_000);

it("finishes the summary after the client disconnects and leaves sub-agent chats alone", async () => {
  const subagent = "agent:main:subagent:worker";
  await fill(subagent);
  const key = "agent:main:closed-tab";
  await fill(key);
  await until(() => expect(held).toHaveLength(1));
  await disconnectGatewayClient(chat.client);
  held[0]?.finish();
  await until(() => expect(compactions(key)).toBe(1));
  expect(compactions(subagent)).toBe(0);
  expect(requests).toEqual(["answer", "summary"]);
}, 120_000);

it("summarizes one chat at a time while other chats keep answering", async () => {
  const keys = ["a", "b", "c", "d"].map((name) => `agent:main:burst-${name}`);
  for (const key of keys) {
    measured = 1_000;
    await send(key);
    await send(key);
  }
  measured = ABOVE_SOFT_LIMIT;
  requests.length = 0;
  await Promise.all(keys.map((key) => send(key, key)));
  await until(() => expect(held).toHaveLength(1));
  const waiting = keys.find((key) => !held[0]?.body.includes(key)) ?? "";
  requests.length = 0;
  await send(waiting, "Sent while waiting for its turn");
  expect(requests).toEqual(["answer"]);
  for (let done = 0; done < keys.length; done += 1) {
    await until(() => expect(held).toHaveLength(done + 1));
    measured = 1_000;
    await send("agent:main:short");
    expect(held).toHaveLength(done + 1);
    held[done]?.finish();
  }
  await until(() => expect(keys.map(compactions)).toEqual([1, 1, 1, 1]));
}, 120_000);
