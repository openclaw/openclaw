import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi, type MockInstance } from "vitest";
import { adoptSuiteGatewayRegistryOwnerForTest } from "../../test/setup-openclaw-runtime.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "../agents/prompt-cache-keep-warm-candidates.js";
import * as promptCacheKeepWarm from "../agents/prompt-cache-keep-warm.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import * as owedNotes from "../agents/session-maintenance/owed-notes.js";
import { CHECKPOINT_SECTIONS } from "../agents/sessions/compaction/checkpoint.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../agents/usage.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { GatewayScheduler } from "../infra/gateway-scheduler.js";
import * as hostMemory from "../infra/host-memory.js";
import { resolveBundledPluginPublicModulePath } from "../test-utils/bundled-plugin-public-surface.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

export const WINDOW = 200_000;
export const BELOW_EARLY_MARK = 120_000;
export const ABOVE_EARLY_MARK = 150_000;
export const ABOVE_TRIGGER = 172_000;
const SUMMARY_REQUEST = "Write the context checkpoint for this session now.";
const NOTES_REQUEST = "Pre-compaction memory flush";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried-by-checkpoint`).join(
  "\n\n",
);

export const OTHER_MODEL = "other-background-model";
export const OTHER_PROVIDER = "other-background-provider";
export const DELEGATE = "Delegate this to helpers";
const helperTask = (index: number) => `Helper task number ${index}`;
export const helperResult = (index: number) =>
  `Full result of helper ${index}, line one.\nLine two.`;

type RequestKind = "answer" | "notes" | "ping" | "refused" | "summary";

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const PAID = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
export const SUMMARY_CHARGE = { cacheRead: expect.closeTo(0.049945, 5) };

type GatewayConfig = {
  helpers?: number;
  plugins?: "memory";
  contextWindow?: number;
  otherWindow?: number;
  usesFallback?: boolean;
  utility?: boolean;
  price?: typeof FREE;
};

const createDefaultFx = () => ({
  memoryNotes: true,
  keepWarm: true,
  helpers: 0,
  measured: 1_000,
  answerText: "Short answer.",
  contextWindow: WINDOW,
  otherWindow: undefined as number | undefined,
  usesFallback: false,
  utility: false,
  fastModeDefault: undefined as "auto" | undefined,
  automatic: true,
  primaryDown: false,
  timeoutSeconds: undefined as number | undefined,
  plugins: undefined as "memory" | undefined,
  retention: "short" as "short" | "none",
  summaries: "hold" as
    | "hold"
    | "write"
    | "fail"
    | "fail once"
    | "break once"
    | "disconnect once"
    | "stall"
    | "too long"
    | "unusable",
  price: FREE,
  outputTokens: 20,
  maxTokens: 4_096,
  background: true,
  countsOutput: false,
  cached: true,
  overflows: 0,
  notes: "write" as "write" | "hold" | "fail",
});

export type ToolStep = {
  size: number;
  calls?: number;
  reads?: true;
  before?: () => Promise<unknown>;
  final?: boolean;
  refuse?: boolean;
};

export function createBackgroundCompactionHarness() {
  const requests: RequestKind[] = [];
  const answers: string[] = [];
  const summaryBodies: string[] = [];
  const notesBodies: string[] = [];
  const summaryKeys: unknown[] = [];
  const answerKeys: unknown[] = [];
  const held: Array<() => void> = [];
  const helperReplies = new Map<number, () => void>();
  const pendingEarlySummaries = new Set<Promise<unknown>>();
  const pendingOwedNotes = new Set<Promise<unknown>>();
  const track = (pending: Set<Promise<unknown>>, work: Promise<unknown>) => {
    pending.add(work);
    const forget = () => pending.delete(work);
    void work.then(forget, forget);
  };

  const maintenanceSettled = async (key: string) => {
    await Promise.all(pendingOwedNotes);
    await waitForSessionMaintenance(key);
  };
  const refused: RequestKind[] = [];
  const toolSteps: ToolStep[] = [];
  const fx = createDefaultFx();
  let acceptingRequests = false;

  const write = (
    response: ServerResponse,
    text: string,
    promptTokens: number,
    ends?: "breaks" | "stalls",
    tool?: { name: string; input: object; calls?: number },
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
          input_tokens: fx.cached ? 10 : promptTokens - 100,
          cache_read_input_tokens: fx.cached ? promptTokens - 110 : 0,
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
    for (let index = 0; index < (tool?.calls ?? 1); index += 1) {
      send("content_block_start", {
        index,
        content_block: tool
          ? { type: "tool_use", id: `toolu_${randomUUID()}`, name: tool.name, input: {} }
          : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index,
        delta: tool
          ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) }
          : { type: "text_delta", text },
      });
      send("content_block_stop", { index });
    }
    send("message_delta", {
      delta: { stop_reason: tool ? "tool_use" : "end_turn" },
      usage: { output_tokens: fx.outputTokens },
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
    configure: (config, model) => {
      if (fx.plugins === "memory") {
        const workerApi = resolveBundledPluginPublicModulePath({
          pluginId: "memory-core",
          artifactBasename: "worker-api.js",
        });
        deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
        setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", path.dirname(path.dirname(workerApi)));
      }
      return {
        ...config,
        ...(fx.helpers > 0 ? { tools: { profile: "coding" as const, toolSearch: false } } : {}),
        agents: {
          ...config.agents,
          defaults: {
            ...config.agents?.defaults,
            ...(fx.fastModeDefault ? { fastModeDefault: fx.fastModeDefault } : {}),
            ...(fx.timeoutSeconds ? { compaction: { timeoutSeconds: fx.timeoutSeconds } } : {}),
            ...(fx.background ? {} : { compaction: { idle: false } }),
            ...(fx.memoryNotes ? {} : { compaction: { memoryFlush: { enabled: false } } }),
            ...(fx.keepWarm ? {} : { promptCacheKeepWarm: false }),
            ...(fx.utility
              ? {
                  utilityModel: {
                    primary: `${model.providerId}/${OTHER_MODEL}`,
                    fallbacks: [model.modelRef],
                  },
                }
              : {}),
            ...(fx.usesFallback
              ? {
                  model: {
                    primary: model.modelRef,
                    fallbacks: [`${model.providerId}/${OTHER_MODEL}`],
                  },
                }
              : {}),
            models: Object.fromEntries(
              [
                model.modelRef,
                `${model.providerId}/${OTHER_MODEL}`,
                `${OTHER_PROVIDER}/${OTHER_MODEL}`,
              ].map((ref) => [ref, { params: { cacheRetention: fx.retention, transport: "sse" } }]),
            ),
          },
        },
        ...(fx.plugins === "memory"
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
          providers: Object.fromEntries(
            [model.providerId, OTHER_PROVIDER].map((provider) => [
              provider,
              {
                ...model.config,
                api: "anthropic-messages",
                baseUrl: model.config.baseUrl.replace(/\/v1\/?$/u, ""),
                models: [model.modelId, OTHER_MODEL].map((id) => ({
                  id,
                  name: id,
                  api: "anthropic-messages" as const,
                  reasoning: false,
                  input: ["text" as const, "image" as const],
                  contextWindow:
                    id === OTHER_MODEL ? (fx.otherWindow ?? fx.contextWindow) : fx.contextWindow,
                  maxTokens: fx.maxTokens,
                  cost: fx.price,
                })),
              },
            ]),
          ),
        },
      };
    },
    respond: async (body, _sessionId, response) => {
      if (!acceptingRequests) {
        chat.errors.push(new Error("stray provider request outside active test case"));
      }
      if (fx.primaryDown && (JSON.parse(body) as { model: string }).model !== OTHER_MODEL) {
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
      if (fx.countsOutput) {
        const { max_tokens: requested } = JSON.parse(body) as { max_tokens: number };
        const kind = body.includes(SUMMARY_REQUEST) ? "summary" : "answer";
        const input = body.includes("carried-by-checkpoint") ? 5_000 : fx.measured;
        if (input + requested > fx.contextWindow) {
          requests.push(kind);
          refused.push(kind);
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: `input length and \`max_tokens\` exceed context limit: ${input} + ${requested} > ${fx.contextWindow}`,
              },
            }),
          );
          return undefined;
        }
      }
      if (body.includes(SUMMARY_REQUEST)) {
        requests.push("summary");
        summaryBodies.push(body);
        summaryKeys.push(response.req.headers["x-api-key"] ?? response.req.headers.authorization);
        if (fx.summaries === "disconnect once") {
          fx.summaries = "write";
          response.destroy();
          return undefined;
        }
        if (
          fx.summaries === "fail" ||
          fx.summaries === "fail once" ||
          fx.summaries === "too long"
        ) {
          const tooLong = fx.summaries === "too long";
          fx.summaries = fx.summaries === "fail once" ? "write" : fx.summaries;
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
        const size = fx.measured;
        if (fx.summaries === "break once") {
          fx.summaries = "write";
          write(response, "", size, "breaks");
          return undefined;
        }
        if (fx.summaries === "stall") {
          write(response, "", size, "stalls");
          return undefined;
        }
        const finish = () =>
          write(
            response,
            fx.summaries === "unusable"
              ? "No sections here."
              : body.includes("## Lasting facts")
                ? [
                    `${CHECKPOINT}\n\n## Lasting facts\n- lasting-fact-from-history`,
                    ...new Set(
                      body.match(
                        body.includes("carried-by-checkpoint")
                          ? /(?<=\\n- )stated-fact-\w+/gu
                          : /stated-fact-\w+/gu,
                      ),
                    ),
                  ].join("\n- ")
                : CHECKPOINT,
            size,
          );
        if (fx.summaries !== "hold") {
          finish();
        } else {
          held.push(finish);
        }
        return undefined;
      }
      if (fx.utility && (JSON.parse(body) as { model: string }).model === OTHER_MODEL) {
        write(response, "Short title.", 100);
        return undefined;
      }
      if (body.includes(NOTES_REQUEST)) {
        requests.push("notes");
        notesBodies.push(body);
        const finish = () => write(response, "NO_REPLY", 1_000);
        if (fx.notes === "fail") {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: "notes refused" },
            }),
          );
        } else if (fx.notes === "hold") {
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
      if (fx.helpers > 0 && !body.includes(DELEGATE)) {
        const index = [1, 2].find((candidate) => body.includes(helperTask(candidate)));
        if (index && toolSteps.length === 0) {
          helperReplies.set(index, () => write(response, helperResult(index), 1_000));
          return undefined;
        }
      }
      if (fx.helpers > 0 && body.includes(DELEGATE)) {
        const calls = body.split('"name":"sessions_spawn","input"').length - 1;
        if (calls < fx.helpers) {
          write(response, "", fx.measured, undefined, {
            name: "sessions_spawn",
            input: { task: helperTask(calls + 1), context: "isolated" },
          });
          return undefined;
        }
        if (!body.includes('"name":"sessions_yield","input"')) {
          write(response, "", fx.measured, undefined, { name: "sessions_yield", input: {} });
          return undefined;
        }
      }
      requests.push("answer");
      answers.push(body);
      answerKeys.push(response.req.headers["x-api-key"] ?? response.req.headers.authorization);
      if (fx.overflows > 0) {
        fx.overflows -= 1;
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
      const step = toolSteps.shift();
      await step?.before?.();
      if (step?.refuse) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "request refused" },
          }),
        );
        return undefined;
      }
      if (step && !step.final) {
        write(response, "", step.size, undefined, {
          ...(fx.helpers > 0 || step.reads
            ? {
                name: "read",
                input: { path: path.resolve("package.json"), offset: answers.length, limit: 100 },
              }
            : { name: "session_status", input: { changesSince: answers.length } }),
          calls: step.calls,
        });
        return undefined;
      }
      write(response, fx.answerText, step?.size ?? fx.measured);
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
    fx.measured = size;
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

  let running: string | undefined;
  let sharedGatewayOwner = false;
  let restarted = false;
  const rawRestart = chat.restart.bind(chat);
  chat.restart = async (...args) => {
    restarted = true;
    await rawRestart(...args);
    if (sharedGatewayOwner) {
      await adoptSuiteGatewayRegistryOwnerForTest();
    }
  };

  const wantedKey = () =>
    `${fx.plugins}/${fx.retention}/${fx.contextWindow}/${fx.timeoutSeconds}/${fx.maxTokens}/${fx.background}/${fx.price.input}/${fx.helpers > 0}/${fx.otherWindow}/${fx.usesFallback}/${fx.utility}/${fx.memoryNotes}/${fx.keepWarm}`;

  const writeDefaultSettings = async () => {
    const agentDir = resolveAgentDir({}, "main");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1_000, enabled: fx.automatic } }),
    );
  };

  const stop = async () => {
    sharedGatewayOwner = false;
    if (running) {
      running = undefined;
      await chat.close();
    }
  };

  /** Starts one shared Gateway in beforeAll so setup-openclaw-runtime preserves its registry across cases. */
  const useSharedGateway = (config: GatewayConfig = {}) => {
    beforeAll(async () => {
      Object.assign(fx, createDefaultFx(), {
        helpers: config.helpers ?? 0,
        plugins: config.plugins,
        contextWindow: config.contextWindow ?? WINDOW,
        otherWindow: config.otherWindow,
        usesFallback: config.usesFallback ?? false,
        utility: config.utility ?? false,
        price: config.price ?? FREE,
      });
      await stop();
      await chat.start();
      running = wantedKey();
      sharedGatewayOwner = true;
      await writeDefaultSettings();
    }, 120_000);
    afterAll(stop, 120_000);
  };

  beforeEach(async () => {
    promptCacheKeepWarmState.candidates.clear();
    promptCacheKeepWarmState.providerBackoffUntil.clear();
    promptCacheKeepWarmState.earlyPausedUntil.clear();
    promptCacheKeepWarmState.held.clear();
    promptCacheKeepWarmState.notedSkips.clear();
    promptCacheKeepWarmState.unreadStores.clear();
    promptCacheKeepWarmState.recoverAtMs = Infinity;
    promptCacheKeepWarmState.recoverUntilMs = 0;
    Object.assign(fx, createDefaultFx());
    refused.length = 0;
    requests.length = 0;
    answers.length = 0;
    summaryBodies.length = 0;
    notesBodies.length = 0;
    summaryKeys.length = 0;
    answerKeys.length = 0;
    compactionPhases.length = 0;
    held.length = 0;
    toolSteps.length = 0;
    helperReplies.clear();
    pendingEarlySummaries.clear();
    pendingOwedNotes.clear();
    const originalStartEarlySummary = promptCacheKeepWarm.startEarlySummary;
    vi.spyOn(promptCacheKeepWarm, "startEarlySummary").mockImplementation((...args) => {
      const promise = originalStartEarlySummary(...args);
      track(pendingEarlySummaries, promise);
      return promise;
    });
    const originalScheduleOwedNotes = owedNotes.scheduleOwedNotes;
    vi.spyOn(owedNotes, "scheduleOwedNotes").mockImplementation((...args) => {
      const promise = originalScheduleOwedNotes(...args);
      if (promise) {
        track(pendingOwedNotes, promise);
      }
      return promise;
    });
    restarted = false;
    acceptingRequests = true;
  }, 120_000);

  afterEach(async ({ task }) => {
    const failed = task.result?.state === "fail" || Boolean(task.result?.errors?.length);
    fx.summaries = "write";
    fx.notes = "write";
    fx.countsOutput = false;
    fx.overflows = 0;
    const cleanupErrors: unknown[] = [];
    const attempt = async (step: () => Promise<void>) => {
      try {
        await step();
      } catch (error) {
        cleanupErrors.push(error);
      }
    };
    await attempt(async () => {
      if (failed) {
        for (const finish of [...held.splice(0), ...helperReplies.values()]) {
          finish();
        }
        helperReplies.clear();
      } else {
        const drainSummaries = () =>
          until(() => {
            for (const finish of [...held.splice(0), ...helperReplies.values()]) {
              finish();
            }
            helperReplies.clear();
            expect(promptCacheKeepWarmState.summaries.size).toBe(0);
            expect(pendingEarlySummaries.size).toBe(0);
          });
        const drainMaintenance = () =>
          vi.waitFor(() => Promise.all([...chats].map((key) => maintenanceSettled(key))), {
            timeout: 30_000,
          });
        await drainSummaries();
        await drainMaintenance();
        await drainSummaries();
        await drainMaintenance();
      }
    });
    acceptingRequests = false;
    chats.clear();
    const shiftedClock = vi.isFakeTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    promptCacheKeepWarmState.recoverAtMs = Infinity;
    promptCacheKeepWarmState.recoverUntilMs = 0;
    const restartNeedsStop = restarted && fx.helpers > 0;
    restarted = false;
    const mustStop = () =>
      failed ||
      cleanupErrors.length > 0 ||
      chat.errors.length > 0 ||
      !sharedGatewayOwner ||
      restartNeedsStop;
    if (shiftedClock && running && !mustStop()) {
      await attempt(() => chat.reconnectClient());
    }
    if (mustStop()) {
      await attempt(stop);
    }
    const chatErrors = chat.errors.splice(0);
    if (cleanupErrors.length > 0) {
      throw cleanupErrors[0];
    }
    expect(chatErrors).toEqual([]);
  }, 120_000);
  afterAll(stop, 120_000);

  /** Reuses the suite's beforeAll Gateway when config matches, or starts a fresh one otherwise. */
  const start = async (selected?: typeof fx.plugins) => {
    fx.plugins = selected;
    const wanted = wantedKey();
    if (running !== wanted) {
      await stop();
      await chat.start();
      running = wanted;
    }
    await writeDefaultSettings();
  };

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
      await chat.reconnectClient();
      vi.spyOn(GatewayScheduler.prototype, "now").mockImplementation(() => vi.getRealSystemTime());
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 245_000 });
    }
    const due = { ...candidate, dueAtMs: 0 };
    promptCacheKeepWarmState.candidates.set(`main\0${key}`, due);
    promptCacheKeepWarmState.recoverAtMs = Infinity;
    vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
    if (alsoDue) {
      alsoDue.dueAtMs = 0;
    }
    const idle = promptCacheKeepWarm
      .runPromptCacheKeepWarm(signal)
      .then(() => promptCacheKeepWarmState.summaries.get(`main\0${key}`)?.idle);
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

  const summaryReady = async (key: string) => {
    await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    await settled();
    await maintenanceSettled(key);
  };
  const lastHeld = (lookups: MockInstance<typeof promptCacheKeepWarmState.held.get>) => {
    const idle = lookups.mock.results.findLast(({ value }) => value)?.value as
      | PromptCacheIdleCompaction
      | undefined;
    expect(idle).toBeDefined();
    return idle!;
  };

  const compact = (sessionKey: string) =>
    chat.client.request("sessions.compact", { key: sessionKey }, { timeoutMs: 120_000 });
  const fillWithSummary = async (sessionKey: string) => {
    fx.summaries = "write";
    await fill(sessionKey, ABOVE_EARLY_MARK);
    await until(() => expect(stored(sessionKey)?.idleSummary).toBeDefined());
    await settled();
    await maintenanceSettled(sessionKey);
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
  const expectReusedPrefix = (chatRequest: string, laterRequest: string) => {
    const read = (body: string) => {
      const request = prefix(body);
      for (const message of request.messages) {
        if (isRecord(message) && typeof message.content === "string") {
          message.content = [{ type: "text", text: message.content }];
        }
      }
      return request;
    };
    const earlier = read(chatRequest);
    const later = read(laterRequest);
    expect(later.tools).toEqual(earlier.tools);
    expect(later.system).toEqual(earlier.system);
    const changed = earlier.messages.findIndex(
      (message, index) => !isDeepStrictEqual(message, later.messages[index]),
    );
    expect(changed, JSON.stringify(later.messages[changed])?.slice(0, 2_000)).toBe(-1);
  };

  const inFlightIdleSummary = async (key: string) => {
    fx.contextWindow = 400_000;
    await start("memory");
    await fill(key, 250_000);
    const { idle } = await runIdleSummary(key);
    await until(() => expect(held).toHaveLength(1));
    return { idle };
  };

  const runWaitForHelpersCase = async (count: 1 | 2, moment: string) => {
    fx.helpers = count;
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
  };

  const runEditedLaterMessageCase = async (edit: "tagged" | "removed", moment: string) => {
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
    fx.summaries = "write";

    await send(key, "Asked at the trigger", 5_000);
    expect(requests).toEqual(["answer", "summary", "answer", "answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked during the summary");
    expect(answers.at(-1)).toContain("Asked with the summary ready");
    expect(compactions(key)).toBe(1);
  };

  const runStaleReadySummaryNotesCase = async (state: "is stale" | "is stale after a restart") => {
    await start("memory");
    const key = `agent:main:notes-again-${state.replaceAll(" ", "-")}`;
    const lookups = vi.spyOn(promptCacheKeepWarmState.held, "get");
    fx.summaries = "write";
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
    const chatRequest = answers.at(-1)!;
    await send(key, "Asked at the trigger", 5_000);
    await until(() => expect(requests).toEqual(["summary", "answer", "notes"]));
    expectReusedPrefix(chatRequest, notesBodies.at(-1)!);
    expect(compactions(key)).toBe(1);
  };

  return {
    fx,
    chat,
    requests,
    answers,
    summaryBodies,
    notesBodies,
    summaryKeys,
    answerKeys,
    held,
    pendingEarlySummaries,
    maintenanceSettled,
    helperReplies,
    refused,
    toolSteps,
    compactionPhases,
    stored,
    compactions,
    send,
    fill,
    until,
    settled,
    start,
    stop,
    useSharedGateway,
    runIdleSummary,
    overlapIdleSummary,
    inFlightIdleSummary,
    summaryReady,
    lastHeld,
    compact,
    fillWithSummary,
    billedSummaries,
    prefix,
    expectReusedPrefix,
    runWaitForHelpersCase,
    runEditedLaterMessageCase,
    runStaleReadySummaryNotesCase,
  };
}
