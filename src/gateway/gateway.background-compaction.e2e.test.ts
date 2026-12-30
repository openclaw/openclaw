import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../agents/prompt-cache-keep-warm-candidates.js";
import {
  runPromptCacheKeepWarm,
  startEarlySummary,
  takeCompactionSummary,
} from "../agents/prompt-cache-keep-warm.js";
import * as sessionFork from "../agents/session-fork-run.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { CHECKPOINT_SECTIONS } from "../agents/sessions/compaction/checkpoint.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../agents/usage.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import * as hostMemory from "../infra/host-memory.js";
import { loadSessionCostSummary } from "../infra/session-cost-usage.js";
import { getBackgroundWorkSnapshot } from "../process/background-work.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const WINDOW = 200_000;
const BELOW_EARLY_MARK = 120_000;
const ABOVE_EARLY_MARK = 150_000;
const ABOVE_TRIGGER = 172_000;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const NOTES_REQUEST = "Pre-compaction memory flush";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried-by-checkpoint`).join(
  "\n\n",
);

const OTHER_MODEL = "other-background-model";
const DELEGATE = "Delegate this to helpers";
const helperTask = (index: number) => `Helper task number ${index}`;
const helperResult = (index: number) => `Full result of helper ${index}, line one.\nLine two.`;

type RequestKind = "answer" | "notes" | "ping" | "refused" | "summary";
const requests: RequestKind[] = [];
const answers: string[] = [];
const summaryBodies: string[] = [];
const held: Array<() => void> = [];
const helperReplies = new Map<number, () => void>();
let helpers = 0;
let measured = 1_000;
let answerText = "Short answer.";
let contextWindow = WINDOW;
let otherWindow: number | undefined;
let usesFallback = false;
let primaryDown = false;
let timeoutSeconds: number | undefined;
let plugins: "memory" | undefined;
let retention: "short" | "none" = "short";
let summaries:
  | "hold"
  | "write"
  | "fail"
  | "fail once"
  | "break once"
  | "stall"
  | "too long"
  | "unusable" = "hold";
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PAID = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
let price = FREE;
let outputTokens = 20;
let maxTokens = 4_096;
let background = true;
let countsOutput = false;
const refused: RequestKind[] = [];
let cached = true;
let overflows = 0;
let notes: "write" | "hold" | "fail" = "write";
const notesModels: string[] = [];

const write = (
  response: ServerResponse,
  text: string,
  promptTokens: number,
  ends?: "breaks" | "stalls",
  tool?: { name: string; input: object },
) => {
  const send = (type: string, data: object = {}) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", {
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model: "background-model",
      content: [],
      usage: {
        input_tokens: cached ? 10 : promptTokens - 100,
        cache_read_input_tokens: cached ? promptTokens - 110 : 0,
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
        output_tokens: 0,
      },
    },
  });
  if (ends === "stalls") {
    return;
  }
  if (ends === "breaks") {
    send("error", { error: { type: "api_error", message: "reply broke off" } });
    response.end();
    return;
  }
  send("content_block_start", {
    index: 0,
    content_block: tool
      ? { type: "tool_use", id: `toolu_${randomUUID()}`, name: tool.name, input: {} }
      : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) }
      : { type: "text_delta", text },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn" },
    usage: { output_tokens: outputTokens },
  });
  send("message_stop");
  response.end();
};

const compactionPhases: unknown[] = [];

const chat = createChatFixture("background-compaction", {
  onEvent: ({ payload }) => {
    if (isRecord(payload) && payload.stream === "compaction" && isRecord(payload.data)) {
      compactionPhases.push(payload.data.phase);
    }
  },
  configure: (config, model) => ({
    ...config,
    ...(helpers > 0 ? { tools: { profile: "coding" as const, toolSearch: false } } : {}),
    agents: {
      ...config.agents,
      defaults: {
        ...config.agents?.defaults,
        ...(timeoutSeconds ? { compaction: { timeoutSeconds } } : {}),
        ...(background ? {} : { compaction: { idle: false } }),
        ...(usesFallback
          ? {
              model: {
                primary: model.modelRef,
                fallbacks: [`${model.providerId}/${OTHER_MODEL}`],
              },
            }
          : {}),
        models: Object.fromEntries(
          [model.modelRef, `${model.providerId}/${OTHER_MODEL}`].map((ref) => [
            ref,
            { params: { cacheRetention: retention, transport: "sse" } },
          ]),
        ),
      },
    },
    ...(plugins === "memory"
      ? {
          plugins: {
            allow: ["memory-core"],
            load: { paths: [path.resolve("extensions/memory-core")] },
            slots: { memory: "memory-core" },
            entries: { "memory-core": { enabled: true } },
          },
        }
      : {}),
    models: {
      mode: "replace",
      providers: {
        [model.providerId]: {
          ...model.config,
          api: "anthropic-messages",
          baseUrl: model.config.baseUrl.replace(/\/v1\/?$/u, ""),
          models: [model.modelId, OTHER_MODEL].map((id) => ({
            id,
            name: id,
            api: "anthropic-messages" as const,
            reasoning: false,
            input: ["text" as const],
            contextWindow: id === OTHER_MODEL ? (otherWindow ?? contextWindow) : contextWindow,
            maxTokens,
            cost: price,
          })),
        },
      },
    },
  }),
  respond: async (body, _sessionId, response) => {
    if (primaryDown && (JSON.parse(body) as { model: string }).model !== OTHER_MODEL) {
      requests.push("refused");
      response.writeHead(404, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          type: "error",
          error: { type: "not_found_error", message: "model not found" },
        }),
      );
      return undefined;
    }
    if (countsOutput) {
      const { max_tokens: requested } = JSON.parse(body) as { max_tokens: number };
      const kind = body.includes(SUMMARY_REQUEST) ? "summary" : "answer";
      const input = body.includes("carried-by-checkpoint") ? 5_000 : measured;
      if (input + requested > contextWindow) {
        requests.push(kind);
        refused.push(kind);
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: `input length and \`max_tokens\` exceed context limit: ${input} + ${requested} > ${contextWindow}`,
            },
          }),
        );
        return undefined;
      }
    }
    if (body.includes(SUMMARY_REQUEST)) {
      requests.push("summary");
      summaryBodies.push(body);
      if (summaries === "fail" || summaries === "fail once" || summaries === "too long") {
        const tooLong = summaries === "too long";
        summaries = summaries === "fail once" ? "write" : summaries;
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: tooLong ? "prompt is too long: 201000 tokens > 200000" : "summary refused",
            },
          }),
        );
        return undefined;
      }
      const size = measured;
      if (summaries === "break once") {
        summaries = "write";
        write(response, "", size, "breaks");
        return undefined;
      }
      if (summaries === "stall") {
        write(response, "", size, "stalls");
        return undefined;
      }
      const finish = () =>
        write(response, summaries === "unusable" ? "No sections here." : CHECKPOINT, size);
      if (summaries !== "hold") {
        finish();
      } else {
        held.push(finish);
      }
      return undefined;
    }
    if (body.includes(NOTES_REQUEST)) {
      requests.push("notes");
      notesModels.push((JSON.parse(body) as { model: string }).model);
      const finish = () => write(response, "NO_REPLY", 1_000);
      if (notes === "fail") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "notes refused" },
          }),
        );
      } else if (notes === "hold") {
        held.push(finish);
      } else {
        finish();
      }
      return undefined;
    }
    if ((JSON.parse(body) as { max_tokens: number }).max_tokens === 0) {
      requests.push("ping");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: `msg_${randomUUID()}`,
          type: "message",
          role: "assistant",
          model: "background-model",
          content: [],
          stop_reason: "max_tokens",
          usage: { input_tokens: 10, cache_read_input_tokens: 119_990, output_tokens: 0 },
        }),
      );
      return undefined;
    }
    if (helpers > 0 && !body.includes(DELEGATE)) {
      const index = [1, 2].find((candidate) => body.includes(helperTask(candidate)));
      if (index) {
        helperReplies.set(index, () => write(response, helperResult(index), 1_000));
        return undefined;
      }
    }
    if (helpers > 0 && body.includes(DELEGATE)) {
      const calls = body.split('"name":"sessions_spawn","input"').length - 1;
      if (calls < helpers) {
        write(response, "", measured, undefined, {
          name: "sessions_spawn",
          input: { task: helperTask(calls + 1), context: "isolated" },
        });
        return undefined;
      }
      if (!body.includes('"name":"sessions_yield","input"')) {
        write(response, "", measured, undefined, { name: "sessions_yield", input: {} });
        return undefined;
      }
    }
    requests.push("answer");
    answers.push(body);
    if (overflows > 0) {
      overflows -= 1;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: 201000 tokens > 200000 maximum",
          },
        }),
      );
      return undefined;
    }
    write(response, answerText, measured);
    return undefined;
  },
});

const stored = (sessionKey: string) =>
  loadSessionEntry({
    agentId: "main",
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  });
const compactions = (sessionKey: string) => stored(sessionKey)?.compactionCount ?? 0;
const chats = new Set<string>();
const send = (sessionKey: string, text: string, size: number) => {
  measured = size;
  chats.add(sessionKey);
  return sendChatAndWait(
    chat.client,
    sessionKey,
    `${text} ${"detail ".repeat(1_200)}`,
    AbortSignal.timeout(120_000),
  );
};
const fill = async (sessionKey: string, size: number) => {
  await send(sessionKey, "First question", 1_000);
  await send(sessionKey, "Second question", 1_000);
  requests.length = 0;
  await send(sessionKey, "Third question", size);
};
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });
const settled = () => until(() => expect(promptCacheKeepWarmState.summaries.size).toBe(0));

beforeEach(async () => {
  promptCacheKeepWarmState.candidates.clear();
  promptCacheKeepWarmState.providerBackoffUntil.clear();
  promptCacheKeepWarmState.earlyPausedUntil.clear();
  promptCacheKeepWarmState.held.clear();
  summaries = "hold";
  notes = "write";
  outputTokens = 20;
  maxTokens = 4_096;
  background = true;
  countsOutput = false;
  refused.length = 0;
  cached = true;
  price = FREE;
  plugins = undefined;
  contextWindow = WINDOW;
  otherWindow = undefined;
  usesFallback = false;
  primaryDown = false;
  timeoutSeconds = undefined;
  retention = "short";
  requests.length = 0;
  answers.length = 0;
  summaryBodies.length = 0;
  overflows = 0;
  compactionPhases.length = 0;
  held.length = 0;
  helpers = 0;
  answerText = "Short answer.";
  helperReplies.clear();
}, 120_000);
let running: string | undefined;
const stop = async () => {
  if (running) {
    running = undefined;
    await chat.close();
  }
};
afterEach(async () => {
  vi.restoreAllMocks();
  summaries = "write";
  notes = "write";
  await until(() => {
    for (const finish of [...held.splice(0), ...helperReplies.values()]) {
      finish();
    }
    helperReplies.clear();
    expect(promptCacheKeepWarmState.summaries.size).toBe(0);
  });
  await Promise.all([...chats].map((key) => waitForSessionMaintenance(key)));
  chats.clear();
  const shiftedClock = vi.isFakeTimers();
  vi.useRealTimers();
  if (plugins || shiftedClock || helpers > 0) {
    await stop();
  }
}, 120_000);
afterAll(stop, 120_000);

/** Cases without plugins share one Gateway. */
const start = async (selected?: typeof plugins) => {
  plugins = selected;
  const wanted = `${plugins}/${retention}/${contextWindow}/${timeoutSeconds}/${maxTokens}/${background}/${price.input}/${helpers > 0}/${otherWindow}/${usesFallback}`;
  if (running !== wanted) {
    await stop();
    await chat.start();
    running = wanted;
  }
  const agentDir = resolveAgentDir({}, "main");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }),
  );
};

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

it.each([
  [1, "without a restart"],
  [2, "without a restart"],
  [2, "with a restart before the trigger"],
] as const)(
  "summarizes behind a turn that waits for %i helper(s) and keeps their results in full %s",
  async (count, moment) => {
    helpers = count;
    await start();
    const key = `agent:main:waits-for-${count}-${moment.replaceAll(" ", "-")}`;
    await send(key, "First question", 1_000);
    await send(key, "Second question", 1_000);
    requests.length = 0;
    await send(key, DELEGATE, ABOVE_EARLY_MARK);
    await until(() => expect(helperReplies.size).toBe(count));
    await until(() => expect(requests).toEqual(["summary"]));
    expect(held).toHaveLength(1);

    for (let index = 1; index <= count; index += 1) {
      helperReplies.get(index)!();
      helperReplies.delete(index);
    }
    await until(() => {
      for (let index = 1; index <= count; index += 1) {
        expect(answers.at(-1)).toContain(JSON.stringify(helperResult(index)).slice(1, -1));
      }
    });
    expect(held).toHaveLength(1);
    expect(answers.at(-1)).toContain("First question");

    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    expect(compactions(key)).toBe(0);
    if (moment === "with a restart before the trigger") {
      await chat.restart();
      promptCacheKeepWarmState.held.clear();
    }

    await send(key, "Asked at the trigger", 5_000);
    const applied = answers.at(-1)!;
    expect(applied).toContain("carried-by-checkpoint");
    for (let index = 1; index <= count; index += 1) {
      expect(applied.split(JSON.stringify(helperResult(index)).slice(1, -1))).toHaveLength(2);
    }
    expect(requests.filter((kind) => kind === "summary")).toHaveLength(1);
    expect(compactions(key)).toBe(1);
    expect(chat.errors).toEqual([]);
  },
  180_000,
);

it("summarizes behind a turn that ends without a visible reply", async () => {
  await start();
  const key = "agent:main:ends-silently";
  answerText = "NO_REPLY";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(requests).toEqual(["answer", "summary"]));

  answerText = "Short answer.";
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

it("saves no notes after a silent turn without an early summary", async () => {
  background = false;
  await start("memory");
  answerText = "NO_REPLY";
  await fill("agent:main:silent-notes", ABOVE_TRIGGER);

  answerText = "Short answer.";
  for (const text of ["First question", "Second question"]) {
    await send("agent:main:visible-notes", text, 1_000);
  }
  await send("agent:main:visible-notes", "Third question", ABOVE_TRIGGER);
  await until(() => expect(requests.at(-1)).toBe("notes"));
  expect(requests).toEqual(["answer", "answer", "answer", "answer", "notes"]);
}, 180_000);

it("summarizes behind a turn once when that summary fails, and the helper still reports back", async () => {
  helpers = 1;
  summaries = "fail";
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
  await until(() => expect(answers.at(-1)).toContain(JSON.stringify(helperResult(1)).slice(1, -1)));
  expect(answers.at(-1)).toContain("First question");
  expect(compactions(key)).toBe(0);
}, 180_000);

it.each([
  ["tagged", "while it was written"],
  ["tagged", "once it was ready"],
  ["removed", "while it was written"],
  ["removed", "once it was ready"],
  ["tagged", "before a restart"],
  ["tagged", "once it was ready after a restart"],
] as const)(
  "applies the summary after a later message was %s %s",
  async (edit, moment) => {
    await start();
    if (moment === "once it was ready after a restart") {
      await chat.restart();
    }
    const key = `agent:main:later-${edit}-${moment.replaceAll(" ", "-")}`;
    const editLatest = async () => {
      const { sessionId, idleSummary } = stored(key)!;
      const target = {
        agentId: "main",
        sessionKey: key,
        sessionId,
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      const manager = await SessionManager.openAsync(target);
      const before = manager.getTranscriptSnapshotVersion()?.generation;
      if (edit === "removed") {
        await manager.appendCustomMessageEntryAsync("openclaw.sessions_yield", "Waiting.", false);
        const removed = await manager.removeTrailingEntriesAsync(
          (entry) => entry.type === "custom_message",
        );
        expect(removed).toBe(1);
      } else {
        const latest = manager
          .getBranch()
          .findLast((entry) => entry.type === "message" && entry.message.role === "user");
        const anchor = await readActiveTranscriptEntryAnchorAsync({
          ...target,
          entryId: latest!.id,
        });
        await rewritePreparedTranscriptMessageAtAnchor(anchor!, (message) => ({
          ...(message as object),
          __openclaw: { steerTargetRunId: randomUUID() },
        }));
      }
      const after = (await SessionManager.openAsync(target)).getTranscriptSnapshotVersion();
      expect(after?.generation).not.toBe(before);
      if (idleSummary) {
        await until(() =>
          expect(stored(key)?.idleSummary?.source.generation).toBe(after?.generation),
        );
      }
    };
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    await send(key, "Asked during the summary", ABOVE_EARLY_MARK);
    if (moment === "while it was written") {
      await editLatest();
    }
    held.shift()?.();
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    if (moment !== "while it was written") {
      await editLatest();
    }
    if (moment === "before a restart") {
      await chat.restart();
      promptCacheKeepWarmState.held.clear();
    }
    summaries = "write";

    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer", "answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked during the summary");
    expect(answers.at(-1)).toContain("Asked with the summary ready");
    expect(compactions(key)).toBe(1);
  },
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
  summaries = "write";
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
  summaries = "fail";
  await fill(key, ABOVE_TRIGGER);
  await until(() => expect(requests).toContain("summary"));
  await settled();
  summaries = "write";
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("keeps other chats going when the provider refuses one early summary as too long", async () => {
  await start();
  const key = "agent:main:too-long";
  summaries = "too long";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
  await settled();
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  summaries = "write";
  const other = "agent:main:other";
  await fill(other, ABOVE_EARLY_MARK);
  await until(() => expect(stored(other)?.idleSummary).toBeDefined());
  requests.length = 0;
  await send(key, "Next question", ABOVE_TRIGGER);
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer", "summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("keeps other chats going when the provider refuses one idle summary as too long", async () => {
  contextWindow = 400_000;
  await start();
  const key = "agent:main:idle-too-long";
  summaries = "too long";
  await fill(key, 250_000);
  const { idle } = await runIdleSummary(key);
  await idle;
  expect(requests).toEqual(["answer", "summary"]);
  expect([...promptCacheKeepWarmState.providerBackoffUntil.keys()]).toEqual([]);
  expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1);
}, 180_000);

it("answers the next message as before when the provider counts the output against the window", async () => {
  const run = async (enabled: boolean) => {
    background = enabled;
    maxTokens = 32_000;
    countsOutput = false;
    summaries = "write";
    await start();
    const key = `agent:main:counts-output-${enabled}`;
    await send(key, "First question", 1_000);
    await send(key, "Second question", 1_000);
    requests.length = 0;
    refused.length = 0;
    countsOutput = true;
    await send(key, "Third question", 168_000);
    measured = 169_000;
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
  };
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

it("leaves a summary that no longer fits beside the history to the next request", async () => {
  await start();
  const key = "agent:main:no-room";
  summaries = "write";
  outputTokens = 4_000;
  await fill(key, WINDOW - 8_500);
  await waitForSessionMaintenance(key);
  await settled();
  expect(requests).toEqual(["answer"]);
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  outputTokens = 20;
  await send(key, "Asked without room", 5_000);
  expect(requests).toEqual(["answer", "summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("does not ask again after each reply when the summary was unusable", async () => {
  await start();
  const key = "agent:main:unusable";
  summaries = "unusable";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
  await settled();
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  summaries = "write";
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
  summaries = "unusable";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1));
  await settled();
  await waitForSessionMaintenance(key);
  await chat.client.request("sessions.reset", { key });
  summaries = "write";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
}, 180_000);

it("applies a summary that was ready before a restart", async () => {
  await start();
  const key = "agent:main:restarted";
  summaries = "write";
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

it("writes the summary while the host is short of memory", async () => {
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  await start();
  const key = "agent:main:pressure";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
}, 180_000);

it("counts the reply itself when it checks for an early summary", async () => {
  await start();
  outputTokens = 4_000;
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
  summaries = "write";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  await chat.client.request("sessions.reset", { key });
  await send(key, "A new start", ABOVE_TRIGGER);
  expect(answers.at(-1)).not.toContain("carried-by-checkpoint");
  expect(answers.at(-1)).not.toContain("First question");
}, 180_000);

it("saves notes after the reply so the request at the trigger waits for nothing", async () => {
  await start("memory");
  const key = "agent:main:notes";
  summaries = "write";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(requests.toSorted()).toEqual(["answer", "notes", "summary"]));
  await settled();
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("keeps a summary over a restart only after its notes are saved", async () => {
  await start("memory");
  const key = "agent:main:notes-before-restart";
  summaries = "write";
  notes = "hold";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  await settled();
  expect(requests).toEqual(["answer", "summary", "notes"]);
  expect(stored(key)?.idleSummary).toBeUndefined();
  notes = "write";
  held.shift()?.();
  await waitForSessionMaintenance(key);
  expect(stored(key)?.idleSummary).toBeDefined();
  await chat.restart();
  promptCacheKeepWarmState.held.clear();
  requests.length = 0;
  await send(key, "Asked after the restart", ABOVE_TRIGGER);
  await until(() => expect(requests).toEqual(["answer", "notes"]));
  await waitForSessionMaintenance(key);
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("saves notes that a restart stopped before it replaces the history", async () => {
  await start("memory");
  const key = "agent:main:notes-stopped";
  summaries = "write";
  notes = "hold";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  await settled();
  notes = "write";
  await chat.restart();
  promptCacheKeepWarmState.held.clear();
  expect(stored(key)?.idleSummary).toBeUndefined();
  requests.length = 0;
  await send(key, "Asked after the restart", ABOVE_EARLY_MARK);
  await until(() =>
    expect({
      requests: requests.toSorted(),
      stored: Boolean(stored(key)?.idleSummary),
    }).toEqual({
      requests: ["answer", "notes", "summary"],
      stored: true,
    }),
  );
}, 180_000);

it("tries the notes once for a summary that several replies waited beside", async () => {
  await start("memory");
  const key = "agent:main:notes-tried-once";
  notes = "fail";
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
  notes = "fail";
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
  summaries = "write";
  notes = "fail";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
  await waitForSessionMaintenance(key);
  notes = "write";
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

it("stores the summary once failed notes are given up for this compaction", async () => {
  await start("memory");
  const key = "agent:main:notes-given-up";
  summaries = "write";
  notes = "fail";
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
  notes = "write";
  await send(key, "Asked after the restart", ABOVE_TRIGGER);
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("keeps the normal notes timing when no early summary can be written", async () => {
  retention = "none";
  await start("memory");
  const key = "agent:main:uncached";
  await fill(key, ABOVE_EARLY_MARK);
  await send(key, "Next question", ABOVE_EARLY_MARK);
  await sleep(2_000);
  expect(requests).toEqual(["answer", "answer"]);
  expect(stored(key)?.memoryFlush?.compactionCount).toBeUndefined();
}, 180_000);

it("applies the summary when the chat returns after the cache expired", async () => {
  await start();
  const key = "agent:main:cold";
  const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
  summaries = "write";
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

it("writes the summary and saves notes at the limit that a larger reply reserve sets", async () => {
  summaries = "write";
  await start("memory");
  const key = "agent:main:reserve";
  await fs.writeFile(
    path.join(resolveAgentDir({}, "main"), "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 1_000, reserveTokens: 50_000 } }),
  );
  await fill(key, 130_000);
  await until(() => expect(requests.toSorted()).toEqual(["answer", "notes", "summary"]));
}, 180_000);

it("summarizes in front of the request when the early summary is still queued", async () => {
  await start();
  const slow = "agent:main:slow";
  const key = "agent:main:queued";
  await fill(slow, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  await fill(key, ABOVE_TRIGGER);
  await until(() => expect(promptCacheKeepWarmState.summaries.size).toBe(2));
  summaries = "write";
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
  summaries = "unusable";
  held.shift()?.();
  summaries = "hold";
  await until(() => {
    expect(held).toHaveLength(1);
    expect(getBackgroundWorkSnapshot().queuedCount).toBe(1);
  });
  summaries = "write";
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
  summaries = "unusable";
  held.shift()?.();
  summaries = "hold";
  await until(() => expect(held).toHaveLength(2));
  for (const finish of held.splice(0)) {
    finish();
  }
  await next;
  expect(requests).toEqual(["summary", "summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

/** Runs keep-warm for a settled chat at the moment its idle summary is due. */
const runIdleSummary = async (
  key: string,
  alsoDue?: { dueAtMs: number },
  signal = AbortSignal.timeout(120_000),
) => {
  const candidate = await vi.waitFor(() => {
    const found = promptCacheKeepWarmState.candidates.get(`main\0${key}`);
    expect(found).toBeDefined();
    return found!;
  });
  const { sessionId } = stored(key)!;
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  const reply = (
    await SessionManager.openAsync({ agentId: "main", sessionKey: key, sessionId, storePath })
  )
    .getEntries()
    .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  if (reply?.type !== "message" || reply.message.role !== "assistant") {
    throw new Error("The chat has no reply");
  }
  const { provider, model } = reply.message;
  await patchSessionEntryCore({ agentId: "main", sessionKey: key, storePath }, () => ({
    promptCacheKeepWarm: {
      anchorEntryId: reply.id,
      provider,
      model,
      lastPingAt: Date.now() - (vi.isFakeTimers() ? 245_000 : 0),
      pings: 2,
    },
  }));
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 245_000 });
  }
  const due = { ...candidate, dueAtMs: 0 };
  promptCacheKeepWarmState.candidates.set(`main\0${key}`, due);
  promptCacheKeepWarmState.recoverAtMs = Infinity;
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  if (alsoDue) {
    alsoDue.dueAtMs = 0;
  }
  const idle = runPromptCacheKeepWarm(signal).then(
    () => promptCacheKeepWarmState.summaries.get(`main\0${key}`)?.idle,
  );
  // The Gateway's own pass must not take the same chat.
  due.dueAtMs = Infinity;
  return { idle };
};

/** Leaves an idle summary at the provider and an early one that waits for it. */
const overlapIdleSummary = async (key: string) => {
  await fill(key, 250_000);
  const { idle } = await runIdleSummary(key);
  await until(() => expect(held).toHaveLength(1));
  await send(key, "Asked during the idle summary", 300_000);
  await until(() =>
    expect(promptCacheKeepWarmState.summaries.get(`main\0${key}`)?.early).toBe(true),
  );
  return { idle };
};

it("uses an idle summary that a new message arrived beside", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-overlap";
  const { idle } = await overlapIdleSummary(key);
  held.shift()?.();
  await idle;
  await until(() =>
    expect({
      requests: requests.toSorted(),
      early: promptCacheKeepWarmState.summaries.size,
      stored: Boolean(stored(key)?.idleSummary),
    }).toEqual({
      requests: ["answer", "answer", "notes", "summary"],
      early: 0,
      stored: true,
    }),
  );
  await send(key, "Asked with the summary ready", 345_000);
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)).toContain("Asked during the idle summary");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("stops an idle summary that an early one waits for when the chat starts over", async () => {
  contextWindow = 400_000;
  await start();
  const key = "agent:main:idle-overlap-reset";
  const { idle } = await overlapIdleSummary(key);
  await chat.client.request("sessions.reset", { key });
  await idle;
  await settled();
  expect(held).toHaveLength(1);
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  expect(stored(key)?.idleSummary).toBeUndefined();
}, 180_000);

it("gives up a silent summary for its own chat only", async () => {
  timeoutSeconds = 2;
  await start();
  const key = "agent:main:silent";
  await fill(key, ABOVE_TRIGGER);
  await until(() => expect(held).toHaveLength(1));
  await settled();
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  expect(promptCacheKeepWarmState.earlyPausedUntil.size).toBe(1);
  summaries = "write";
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

const summaryReady = async (key: string) => {
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  await settled();
  await waitForSessionMaintenance(key);
};
const lastHeld = (lookups: MockInstance<typeof promptCacheKeepWarmState.held.get>) => {
  const idle = lookups.mock.results.findLast(({ value }) => value)?.value as
    | PromptCacheIdleCompaction
    | undefined;
  expect(idle).toBeDefined();
  return idle!;
};

it.each(["is stale", "is stale after a restart"])(
  "saves notes again when the ready summary %s",
  async (state) => {
    await start("memory");
    const key = `agent:main:notes-again-${state.replaceAll(" ", "-")}`;
    const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
    summaries = "write";
    await fill(key, ABOVE_EARLY_MARK);
    await summaryReady(key);
    await send(key, "Asked with the summary ready", ABOVE_TRIGGER);
    await sleep(2_000);
    await settled();
    if (state === "is stale after a restart") {
      await chat.restart();
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      await patchSessionEntryCore({ agentId: "main", sessionKey: key, storePath }, (entry) => ({
        idleSummary: entry.idleSummary && {
          ...entry.idleSummary,
          result: { ...entry.idleSummary.result, firstKeptEntryId: "not-in-this-history" },
        },
      }));
      promptCacheKeepWarmState.held.clear();
    } else {
      lastHeld(lookups).result.firstKeptEntryId = "not-in-this-history";
    }
    requests.length = 0;
    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["notes", "summary", "answer"]);
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

it("saves the notes that failed beside an idle summary before it applies it", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-notes-failed";
  summaries = "write";
  notes = "fail";
  await fill(key, 250_000);
  const { idle } = await runIdleSummary(key);
  await idle;
  await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
  await waitForSessionMaintenance(key);
  await send(key, "Asked with the summary ready", 345_000);
  await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 2 }));
  await waitForSessionMaintenance(key);
  notes = "write";
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["notes", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("saves notes that a restart stopped beside an idle summary before it replaces the history", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-notes-stopped";
  summaries = "write";
  notes = "hold";
  await fill(key, 250_000);
  const { idle } = await runIdleSummary(key);
  await idle;
  await until(() => expect(held).toHaveLength(1));
  expect(stored(key)?.idleSummary).toBeUndefined();
  notes = "write";
  vi.useRealTimers();
  markGatewayRestartDraining();
  await chat.restart();
  promptCacheKeepWarmState.held.clear();
  requests.length = 0;
  await send(key, "Asked after the restart", 330_000);
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  expect(requests).toEqual(["answer", "summary", "notes"]);
  await send(key, "Asked with the summary ready", 345_000);
  requests.length = 0;
  await send(key, "Asked at the trigger", 5_000);
  expect(requests).toEqual(["answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("saves notes again when an early summary replaces an idle one", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:early-replaces";
  summaries = "write";
  await fill(key, 160_000);
  requests.length = 0;
  const { idle } = await runIdleSummary(key);
  await idle;
  await until(() => expect(requests).toEqual(["summary", "notes"]));
  await summaryReady(key);
  requests.length = 0;
  await send(key, "Asked much later", 300_000);
  await until(() => expect(requests).toEqual(["answer", "summary", "notes"]));
  await summaryReady(key);
}, 180_000);

it("saves notes again when an idle summary replaces the early one", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-replaces";
  summaries = "write";
  await fill(key, 300_000);
  await summaryReady(key);
  await send(key, "Asked with the summary ready", 310_000);
  await sleep(2_000);
  await settled();
  requests.length = 0;
  const { idle } = await runIdleSummary(key);
  await idle;
  await until(() => expect(requests).toEqual(["summary", "notes"]));
  await summaryReady(key);
}, 180_000);

it("saves notes again with a second early summary", async () => {
  await start("memory");
  const key = "agent:main:second-notes";
  const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
  summaries = "write";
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
  summaries = "write";
  notes = "fail";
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
  expect(requests).toEqual(["summary", "answer"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("sends no more pings after a summary that missed the cache", async () => {
  await start();
  const key = "agent:main:cache-miss";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  expect(promptCacheKeepWarmState.candidates.has(`main\0${key}`)).toBe(true);
  cached = false;
  held.shift()?.();
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  await settled();
  expect(promptCacheKeepWarmState.candidates.get(`main\0${key}`)?.dueAtMs).toBe(Infinity);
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
  summaries = "fail";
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
  await fill("agent:main:second-in-line", ABOVE_EARLY_MARK);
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
  held.shift()?.();
  await settled();
  expect(requests).toEqual([]);
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  setRuntimeConfigSnapshot(config);
}, 180_000);

it("saves notes once when the chat reaches the trigger during the summary", async () => {
  await start("memory");
  const key = "agent:main:notes-once";
  await fill(key, ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  measured = 5_000;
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
  await waitForSessionMaintenance(key);
  expect(requests.toSorted()).toEqual(["answer", "answer", "notes", "summary"]);
  expect(compactions(key)).toBe(1);
  expect(stored(key)?.memoryFlush?.compactionCount).toBe(0);
}, 180_000);

const compact = (sessionKey: string) =>
  chat.client.request("sessions.compact", { key: sessionKey }, { timeoutMs: 120_000 });
const fillWithSummary = async (sessionKey: string) => {
  summaries = "write";
  await fill(sessionKey, ABOVE_EARLY_MARK);
  await until(() => expect(stored(sessionKey)?.idleSummary).toBeDefined());
  await settled();
  await waitForSessionMaintenance(sessionKey);
  requests.length = 0;
};
const billedSummaries = async (sessionKey: string) => {
  const manager = await SessionManager.openAsync({
    agentId: "main",
    sessionKey,
    sessionId: stored(sessionKey)!.sessionId,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  });
  return manager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE
        ? [entry.data]
        : [],
    );
};
/** The parts of a request that must repeat for the provider to read them from its cache. */
const prefix = (body: string) => {
  const { system, tools, messages } = JSON.parse(
    JSON.stringify(JSON.parse(body), (name, value: unknown) =>
      name === "cache_control" ? undefined : value,
    ),
  ) as { system: unknown; tools: unknown; messages: unknown[] };
  return { system, tools, messages };
};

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

it.each(["rpc", "command"])(
  "compacts on request from the cached history (%s)",
  async (route) => {
    price = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
    await start();
    const key = `agent:main:manual-cached-${route}`;
    summaries = "write";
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

it.each(["on request", "after a rejected message"])(
  "compacts with the summary that is being written, %s",
  async (trigger) => {
    await start();
    const key = `agent:main:joins-${trigger.replaceAll(" ", "-")}`;
    await fill(key, ABOVE_EARLY_MARK);
    await until(() => expect(held).toHaveLength(1));
    requests.length = 0;
    overflows = trigger === "on request" ? 0 : 1;
    const work = trigger === "on request" ? compact(key) : send(key, "Asked past the limit", 5_000);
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
  overflows = 1;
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

const SUMMARY_CHARGE = { cacheRead: expect.closeTo(0.049945, 5) };

it("records a cached summary reply that broke off", async () => {
  price = PAID;
  await start();
  const key = "agent:main:manual-broken";
  await fill(key, 100_000);
  await waitForSessionMaintenance(key);
  summaries = "break once";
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
    price = PAID;
    await start();
    const sessionKey = `agent:main:manual-stopped-${moment.replaceAll(" ", "-")}`;
    await fill(sessionKey, 100_000);
    await waitForSessionMaintenance(sessionKey);
    const stalls = moment === "while it arrives";
    summaries = stalls ? "stall" : "hold";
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
      summaries = "unusable";
      held.shift()?.();
      summaries = "hold";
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

it("writes no cached summary for a compaction that pays with another profile", async () => {
  await start();
  const sessionKey = "agent:main:manual-profile";
  summaries = "write";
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

it("compacts on request after the cached summary failed", async () => {
  await start();
  const key = "agent:main:manual-retry";
  await fill(key, 100_000);
  await waitForSessionMaintenance(key);
  summaries = "fail once";
  expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
  expect(requests).toEqual(["answer", "summary", "summary"]);
  expect(compactions(key)).toBe(1);
}, 180_000);

it("compacts on request within its timeout while another chat's summary is running", async () => {
  timeoutSeconds = 9;
  await start();
  const key = "agent:main:manual-queued";
  await fill(key, 100_000);
  await waitForSessionMaintenance(key);
  await fill("agent:main:manual-other", ABOVE_EARLY_MARK);
  await until(() => expect(held).toHaveLength(1));
  summaries = "write";
  expect(await compact(key)).toMatchObject({ ok: true, compacted: true });
  expect(held).toHaveLength(1);
}, 180_000);

const inFlightIdleSummary = async (key: string) => {
  contextWindow = 400_000;
  await start("memory");
  await fill(key, 250_000);
  const { idle } = await runIdleSummary(key);
  await until(() => expect(held).toHaveLength(1));
  return { idle };
};

it("stops an idle summary when the chat starts over", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-reset";
  const other = "agent:main:idle-reset-other";
  await fill(other, 120_000);
  const waiting = promptCacheKeepWarmState.candidates.get(`main\0${other}`)!;
  waiting.dueAtMs = Infinity;
  await fill(key, 250_000);
  requests.length = 0;
  const { idle } = await runIdleSummary(key);
  await until(() => expect(held).toHaveLength(1));
  waiting.dueAtMs = 0;
  const ping = runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
  waiting.dueAtMs = Infinity;
  await ping;
  expect(requests).toEqual(["summary", "ping"]);
  await chat.client.request("sessions.reset", { key });
  await idle;
  expect(held).toHaveLength(1);
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  expect(stored(key)?.idleSummary).toBeUndefined();
}, 180_000);

it("stops an idle summary for a chat that started over just before it was sent", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-reset-before-send";
  await fill(key, 250_000);
  const original = sessionFork.runSessionFork;
  const fork = vi
    .spyOn(sessionFork, "runSessionFork")
    .mockImplementationOnce(async (params, settle) => {
      await chat.client.request("sessions.reset", { key });
      return await original(params, settle);
    });
  const { idle } = await runIdleSummary(key);
  let ended = false;
  void idle.finally(() => (ended = true));
  await until(() =>
    expect({ forks: fork.mock.calls.length, ended }).toEqual({ forks: 1, ended: true }),
  );
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  expect(stored(key)?.idleSummary).toBeUndefined();
}, 180_000);

it("stops an idle summary when background summaries are turned off while it is written", async () => {
  const key = "agent:main:idle-turned-off";
  const { idle } = await inFlightIdleSummary(key);
  const config = getRuntimeConfig();
  setRuntimeConfigSnapshot({
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents?.defaults, compaction: { idle: false } },
    },
  });
  try {
    await runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
    await idle;
    expect(held).toHaveLength(1);
    await sleep(2_000);
    await waitForSessionMaintenance(key);
    expect(requests).not.toContain("notes");
    expect(stored(key)?.idleSummary).toBeUndefined();
  } finally {
    setRuntimeConfigSnapshot(config);
  }
}, 180_000);

it("applies the running idle summary when a message reaches the trigger", async () => {
  const key = "agent:main:idle-and-turn";
  const { idle } = await inFlightIdleSummary(key);
  summaries = "write";
  measured = 5_000;
  requests.length = 0;
  compactionPhases.length = 0;
  const next = sendChatAndWait(
    chat.client,
    key,
    `Asked at the trigger ${"detail ".repeat(60_000)}`,
    AbortSignal.timeout(120_000),
  );
  await until(() => expect(compactionPhases).toEqual(["start"]));
  await sleep(1_000);
  expect(requests).not.toContain("summary");
  held.shift()?.();
  await next;
  await idle;
  expect(requests).not.toContain("summary");
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("recovers a rejected message with the idle summary that is being written", async () => {
  const key = "agent:main:idle-and-rejected";
  const { idle } = await inFlightIdleSummary(key);
  summaries = "write";
  requests.length = 0;
  overflows = 1;
  const next = send(key, "Asked past the limit", 5_000);
  await until(() => expect(overflows).toBe(0));
  await sleep(2_000);
  expect(requests).not.toContain("summary");
  held.shift()?.();
  await next;
  await idle;
  expect(requests).not.toContain("summary");
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(answers.at(-1)).toContain("Asked past the limit");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("still stops an idle summary on a reset after a compaction stopped waiting for it", async () => {
  const key = "agent:main:idle-joined-then-stopped";
  const { idle } = await inFlightIdleSummary(key);
  const summary = promptCacheKeepWarmState.summaries.get(`main\0${key}`);
  const stopped = new AbortController();
  const joined = startEarlySummary(
    { ...promptCacheKeepWarmState.candidates.get(`main\0${key}`)! },
    stopped.signal,
    { route: summary!.route, authProfileId: undefined, onUsage: () => {} },
  );
  await until(() => expect(summary?.early).toBe(true));
  stopped.abort();
  await joined;
  expect(promptCacheKeepWarmState.summaries.get(`main\0${key}`)).toBe(summary);
  expect(summary?.early).toBeUndefined();
  let ended = false;
  void idle.finally(() => (ended = true));
  await chat.client.request("sessions.reset", { key });
  await until(() => expect(ended).toBe(true));
  expect(promptCacheKeepWarmState.summaries.size).toBe(0);
}, 180_000);

it.each(["right after the switch", "after a reply from the new model"])(
  "stops the previous model's idle summary when it compacts on request, %s",
  async (moment) => {
    const key = `agent:main:idle-other-model-${moment.replaceAll(" ", "-")}`;
    const { idle } = await inFlightIdleSummary(key);
    let ended = false;
    void idle.finally(() => (ended = true));
    summaries = "write";
    const { provider } = promptCacheKeepWarmState.summaries.get(`main\0${key}`)!.route;
    await chat.client.request("sessions.patch", { key, model: `${provider}/${OTHER_MODEL}` });
    if (moment !== "right after the switch") {
      await send(key, "Asked on the new model", 250_000);
    }
    requests.length = 0;
    const work = compact(key);
    await until(() => expect(requests).toEqual(["summary"]));
    expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(await work).toMatchObject({ ok: true, compacted: true });
    await until(() => expect(ended).toBe(true));
    expect(held).toHaveLength(1);
    expect(requests).toEqual(["summary"]);
    expect(compactions(key)).toBe(1);
    expect(stored(key)?.idleSummary).toBeUndefined();
  },
  180_000,
);

const TASKS = Array.from({ length: 14 }, (_, index) => `Task number ${index + 1} of the plan`);
/** Selects the other model and returns the one that answered so far. */
const switchModel = async (key: string) => {
  const { modelProvider, model } = stored(key)!;
  await chat.client.request("sessions.patch", { key, model: `${modelProvider}/${OTHER_MODEL}` });
  return { ref: `${modelProvider}/${model}`, model };
};
/** The text is as large as the reported size: another model's report is not reused. */
const fillTasks = async (key: string, size: number) => {
  answerText = Array.from({ length: Math.ceil(((size / 1.2 - 32_000) * 4) / 37) }, () =>
    randomUUID(),
  ).join("\n");
  await send(key, TASKS[0]!, 1_000);
  answerText = "Short answer.";
  for (const task of TASKS.slice(1, -1)) {
    await send(key, task, 1_000);
  }
  await send(key, TASKS.at(-1)!, size);
  requests.length = 0;
  answers.length = 0;
};
const missingTasks = (body: string) => TASKS.filter((task) => !body.includes(`${task} `));

it("sends another model every message of a chat that fits", async () => {
  summaries = "write";
  await start();
  const key = "agent:main:switch-fits";
  await fillTasks(key, 60_000);
  await switchModel(key);

  await send(key, "Asked on the new model", 60_000);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(missingTasks(answers.at(-1)!)).toEqual([]);
  await send(key, "Asked again on the new model", 60_000);
  expect(missingTasks(answers.at(-1)!)).toEqual([]);
  expect(requests).toEqual(["answer", "answer"]);
  expect(compactions(key)).toBe(0);
}, 180_000);

it("returns to the first model without a summary when nothing was sent in between", async () => {
  contextWindow = 1_000_000;
  summaries = "write";
  await start();
  const key = "agent:main:switch-back";
  await fillTasks(key, 300_000);
  const previous = await switchModel(key);
  await chat.client.request("sessions.patch", { key, model: previous.ref });

  await send(key, "Asked on the first model again", 300_000);
  expect(requests).toEqual(["answer"]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: previous.model });
  expect(missingTasks(answers.at(-1)!)).toEqual([]);
  expect(compactions(key)).toBe(0);
}, 180_000);

it("sends the whole large chat when the previous model writes no summary", async () => {
  contextWindow = 1_000_000;
  summaries = "fail";
  await start();
  const key = "agent:main:switch-refused";
  await fillTasks(key, 300_000);
  await switchModel(key);

  await send(key, "Asked on the new model", 300_000);
  expect(requests).toEqual(["summary", "answer"]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(missingTasks(answers.at(-1)!)).toEqual([]);
  expect(compactions(key)).toBe(0);
}, 180_000);

it("summarizes with the previous model when the chat does not fit the new one", async () => {
  contextWindow = 1_000_000;
  otherWindow = 100_000;
  summaries = "write";
  await start();
  const key = "agent:main:switch-smaller";
  await fillTasks(key, 150_000);
  const previous = await switchModel(key);

  await send(key, "Asked on the new model", 20_000);
  expect(requests).toEqual(["summary", "answer"]);
  expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: previous.model });
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it.each(["with a ready summary", "without one"])(
  "hands the chat to a fallback %s and drops nothing",
  async (summary) => {
    const ready = summary === "with a ready summary";
    contextWindow = ready ? 400_000 : 1_000_000;
    usesFallback = true;
    summaries = "write";
    await start();
    const key = `agent:main:fallback-${summary.replaceAll(" ", "-")}`;
    await fillTasks(key, 310_000);
    if (ready) {
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    }
    const written = summaryBodies.length;
    primaryDown = true;

    await send(key, "Asked while the first model is down", 20_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(summaryBodies).toHaveLength(written);
    expect(compactions(key)).toBe(ready ? 1 : 0);
    if (ready) {
      expect(answers.at(-1)).toContain("carried-by-checkpoint");
    } else {
      expect(missingTasks(answers.at(-1)!)).toEqual([]);
    }
  },
  180_000,
);

it("summarizes with a fallback that the chat does not fit", async () => {
  contextWindow = 1_000_000;
  otherWindow = 100_000;
  usesFallback = true;
  summaries = "write";
  await start();
  const key = "agent:main:fallback-smaller";
  await fillTasks(key, 150_000);
  primaryDown = true;

  await send(key, "Asked while the first model is down", 20_000);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("has the previous model save notes and summarize a large chat it hands over", async () => {
  contextWindow = 1_000_000;
  summaries = "write";
  await start("memory");
  const key = "agent:main:switch-large-notes";
  await fillTasks(key, 300_000);
  const previous = await switchModel(key);
  notesModels.length = 0;

  await send(key, "Asked on the new model", 20_000);
  expect(requests).toEqual(["summary", "notes", "answer"]);
  expect(notesModels).toEqual([previous.model]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it("has the previous model summarize a large chat before another model answers", async () => {
  contextWindow = 1_000_000;
  summaries = "write";
  await start();
  const key = "agent:main:switch-large";
  await fillTasks(key, 300_000);
  const previous = await switchModel(key);
  expect(requests).toEqual([]);

  await send(key, "Asked on the new model", 20_000);
  expect(requests).toEqual(["summary", "answer"]);
  expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: previous.model });
  expect(missingTasks(summaryBodies.at(-1)!)).toEqual([]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(answers.at(-1)).toContain("Asked on the new model");
  expect(compactions(key)).toBe(1);

  await send(key, "Asked again on the new model", 20_000);
  expect(requests).toEqual(["summary", "answer", "answer"]);
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(chat.errors).toEqual([]);
}, 180_000);

it.each(["in the same pass", "in a later pass"])(
  "pings another chat while an idle summary is written, %s",
  async (pass) => {
    contextWindow = 400_000;
    await start("memory");
    const key = `agent:main:idle-beside-${pass.replaceAll(" ", "-")}`;
    const other = `${key}-other`;
    await fill(key, 250_000);
    await fill(other, 120_000);
    const waiting = promptCacheKeepWarmState.candidates.get(`main\0${other}`)!;
    waiting.dueAtMs = Infinity;
    requests.length = 0;
    const samePass = pass === "in the same pass";
    const { idle } = await runIdleSummary(key, samePass ? waiting : undefined);
    await until(() => expect(held).toHaveLength(1));
    let later: Promise<number> | undefined;
    if (!samePass) {
      waiting.dueAtMs = 0;
      later = runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
    }
    await until(() => expect(requests.toSorted()).toEqual(["ping", "summary"]));
    expect(held).toHaveLength(1);
    held.shift()?.();
    await Promise.all([idle, later]);
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  },
  180_000,
);

it("stops an idle summary on shutdown", async () => {
  contextWindow = 400_000;
  await start("memory");
  const key = "agent:main:idle-shutdown";
  await fill(key, 250_000);
  const shutdown = new AbortController();
  const { idle } = await runIdleSummary(key, undefined, shutdown.signal);
  await until(() => expect(held).toHaveLength(1));
  requests.length = 0;
  shutdown.abort();
  await idle;
  expect(held).toHaveLength(1);
  expect(promptCacheKeepWarmState.summaries.size).toBe(0);
  expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
  expect(stored(key)?.idleSummary).toBeUndefined();
  await waitForSessionMaintenance(key);
  expect(requests).toEqual([]);
}, 180_000);

it("compacts on request at once while another chat's idle summary is written", async () => {
  const other = "agent:main:idle-holds-the-queue";
  const key = "agent:main:manual-beside-idle";
  contextWindow = 400_000;
  await start("memory");
  await fill(key, 100_000);
  const answered = prefix(answers.at(-1)!);
  await waitForSessionMaintenance(key);
  promptCacheKeepWarmState.candidates.get(`main\0${key}`)!.dueAtMs = Infinity;
  await fill(other, 250_000);
  const { idle } = await runIdleSummary(other);
  await until(() => expect(held).toHaveLength(1));
  summaries = "write";
  requests.length = 0;
  summaryBodies.length = 0;
  const work = compact(key);
  await vi.waitFor(() => expect(requests).toContain("summary"), { timeout: 10_000, interval: 20 });
  expect(await work).toMatchObject({ ok: true, compacted: true });
  const summary = prefix(summaryBodies[0]!);
  expect(summary.system).toEqual(answered.system);
  expect(summary.tools).toEqual(answered.tools);
  expect(summary.messages.slice(0, answered.messages.length)).toEqual(answered.messages);
  expect(compactions(key)).toBe(1);
  expect(held).toHaveLength(1);
  held.shift()?.();
  await idle;
  await until(() => expect(stored(other)?.idleSummary).toBeDefined());
}, 180_000);

it("writes an early summary while another chat's idle summary is written", async () => {
  const other = "agent:main:idle-beside-early";
  const key = "agent:main:early-beside-idle";
  contextWindow = 400_000;
  await start();
  await fill(key, 100_000);
  promptCacheKeepWarmState.candidates.get(`main\0${key}`)!.dueAtMs = Infinity;
  await fill(other, 250_000);
  const { idle } = await runIdleSummary(other);
  await until(() => expect(held).toHaveLength(1));
  await send(key, "Asked beside the idle summary", 300_000);
  await until(() => expect(held).toHaveLength(2));
  for (const finish of held.splice(0)) {
    finish();
  }
  await idle;
  await until(() => expect(stored(key)?.idleSummary).toBeDefined());
  await until(() => expect(stored(other)?.idleSummary).toBeDefined());
}, 180_000);

it.each(["ends in time", "outlasts the cache"])(
  "writes one idle summary at a time when the first one %s",
  async (first) => {
    contextWindow = 400_000;
    await start("memory");
    const key = `agent:main:idle-first-${first.replaceAll(" ", "-")}`;
    const second = `${key}-second`;
    await fill(second, 250_000);
    await fill(key, 250_000);
    promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs = Infinity;
    const { idle } = await runIdleSummary(key);
    await until(() => expect(held).toHaveLength(1));
    requests.length = 0;
    const waiting = await runIdleSummary(second);
    await waiting.idle;
    expect(requests).toEqual([]);
    const next = promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs - Date.now();
    expect(next).toBeGreaterThan(0);
    expect(next).toBeLessThanOrEqual(15_000);
    if (first === "outlasts the cache") {
      vi.setSystemTime(Date.now() + 60_000);
    }
    summaries = "write";
    held.shift()?.();
    await idle;
    await waitForSessionMaintenance(key);
    requests.length = 0;
    promptCacheKeepWarmState.candidates.get(`main\0${second}`)!.dueAtMs = 0;
    await runPromptCacheKeepWarm(AbortSignal.timeout(120_000));
    await promptCacheKeepWarmState.summaries.get(`main\0${second}`)?.idle;
    await waitForSessionMaintenance(second);
    expect(requests.includes("summary")).toBe(first === "ends in time");
    expect(Boolean(stored(second)?.idleSummary)).toBe(first === "ends in time");
  },
  180_000,
);
