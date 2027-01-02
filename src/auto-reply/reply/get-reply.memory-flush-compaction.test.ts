import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import {
  cacheRunnerConfig,
  providerResponse,
} from "../../agents/embedded-agent-runner.wire.test-support.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { waitForSessionMaintenance } from "../../agents/session-maintenance/coordinator.js";
import * as owedNotes from "../../agents/session-maintenance/owed-notes.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../../agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../../agents/sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { writeTempPlugin } from "../../agents/test-helpers/temp-plugin-extension-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { performGatewaySessionReset } from "../../gateway/session-reset-service.js";
import { loadAndActivateRootPluginRegistry } from "../../plugins/loader.js";
import { clearActivePluginRegistry } from "../../plugins/runtime.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { getReplyFromConfig } from "./get-reply.js";

const api = "openai-completions";
const provider = "openai";
const model = "ledger-model";
const pluginId = "ledger";
const flushMarker = "SAVE-LEDGER-NOTES-NOW";
const sessionKey = "agent:main:dashboard:ledger";

type Kind = "ordinary" | "summary" | "flush";
type Sent = { kind: Kind; records: Set<number> };

beforeEach(async () => {
  await bindSessionMcpRuntimeTestScheduler();
});

afterEach(() => vi.restoreAllMocks());

function classify(body: string): Kind {
  if (body.includes(flushMarker)) {
    return "flush";
  }
  return body.includes(CHECKPOINT_INSTRUCTION_MARKER) ||
    body.includes("context summarization assistant")
    ? "summary"
    : "ordinary";
}

async function withLedgerChat(
  label: string,
  run: (chat: {
    state: OpenClawTestState;
    config: OpenClawConfig;
    storePath: string;
    sent: Sent[];
    compactions: () => number;
    replaced: () => Promise<number[]>;
    respondWith: (hook: (sent: Sent, signal: AbortSignal) => Promise<Response | undefined>) => void;
    finishAfter: (count: number) => void;
    send: (abortSignal?: AbortSignal) => Promise<unknown>;
    maintained: () => Promise<void>;
    entry: (storePath?: string) => NonNullable<ReturnType<typeof loadExactSessionEntry>>["entry"];
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label }, async (state) => {
    await mkdir(state.agentDir(), { recursive: true });
    const plugin = writeTempPlugin({
      dir: state.path("plugins"),
      id: pluginId,
      filename: "index.cjs",
      manifest: {
        kind: "memory",
        activation: { onStartup: true },
        contracts: { tools: ["ledger_page"] },
      },
      body: `module.exports = { id: "ledger", kind: "memory", register(api) {
        api.registerMemoryCapability({ flushPlanResolver: () => ({
          prompt: ${JSON.stringify(flushMarker)}, systemPrompt: "Keep ledger notes.", relativePath: "memory/note.md"
        }) });
        api.registerTool({ name: "ledger_page", label: "Ledger page", description: "Read one ledger page",
          parameters: { type: "object", properties: { page: { type: "number" } }, required: ["page"] },
          execute: async (_id, args) => ({ details: {}, content: [{ type: "text", text:
            "RECORD-" + args.page + "-START " + Array.from({ length: 1100 }, (_, i) => (args.page * 7919 + i * 104729).toString(36)).join(" ")
          }] }) });
      } };`,
    });
    const config = cacheRunnerConfig({
      api,
      provider,
      model,
      apiKey: "synthetic-ledger",
      input: ["text"],
      pluginId,
      pluginDir: path.dirname(plugin),
      workspaceDir: state.workspaceDir,
      contextWindow: 64_000,
      tools: ["read", "write", "ledger_page"],
      modelSettings: { agentRuntime: { id: "openclaw" } },
    });
    config.plugins!.slots = { memory: pluginId };
    config.agents!.defaults!.model = { primary: `${provider}/${model}` };
    config.agents!.entries!.main!.agentDir = state.agentDir();
    withFullRuntimeReplyConfig(config);
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: state.workspaceDir,
      throwOnLoadError: true,
    });
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const sent: Sent[] = [];
    let hook: ((entry: Sent, signal: AbortSignal) => Promise<Response | undefined>) | undefined;
    let finishAt = 1;
    let page = 0;
    const entry = (store = storePath) =>
      expectDefined(
        loadExactSessionEntry({ agentId: "main", storePath: store, sessionKey }),
        "ledger session",
      ).entry;
    const compactions = () => {
      const database = new DatabaseSync(storePath, { readOnly: true });
      try {
        return Number(
          database
            .prepare(
              "SELECT COUNT(*) AS count FROM transcript_events WHERE json_extract(event_json, '$.type') = 'compaction'",
            )
            .get()!.count,
        );
      } finally {
        database.close();
      }
    };
    const replaced = async () => {
      const branch = (
        await SessionManager.openAsync({
          agentId: "main",
          sessionId: entry().sessionId,
          sessionKey,
          storePath,
        })
      ).getBranch();
      const cut = branch.findLast((item) => item.type === "compaction")?.firstKeptEntryId;
      return branch
        .slice(
          0,
          branch.findIndex(({ id }) => id === cut),
        )
        .flatMap((item) =>
          Array.from(JSON.stringify(item).matchAll(/RECORD-(\d+)-START/g), (match) =>
            Number(match[1]),
          ),
        );
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      const request = new Request(url, options);
      const body = await request.text();
      const current: Sent = {
        kind: classify(body),
        records: new Set(
          [...body.matchAll(/RECORD-(\d+)-START/g)].map((match) => Number(match[1])),
        ),
      };
      sent.push(current);
      const replaced = await hook?.(current, request.signal);
      if (replaced) {
        return replaced;
      }
      const index = sent.length;
      const wroteNote = current.kind === "flush" && body.includes("Ledger note body");
      const calls =
        current.kind === "flush" && !wroteNote
          ? [
              {
                id: `call${index}`,
                name: "write",
                args: { path: "memory/note.md", content: "Ledger note body\n" },
              },
            ]
          : current.kind === "ordinary" && compactions() < finishAt && page < 80
            ? [{ id: `call${index}`, name: "ledger_page", args: { page: ++page } }]
            : [];
      const text =
        current.kind === "summary"
          ? [
              checkpointText({ Goal: "Read the ledger." }),
              ...(body.includes("## Lasting facts")
                ? [
                    `\n## Lasting facts\n${[...current.records].map((id) => `- RECORD-${id}-START`).join("\n")}`,
                  ]
                : []),
            ].join("\n")
          : current.kind === "flush"
            ? "NO_REPLY"
            : "Ledger read.";
      const tokens = Math.ceil(body.length / 4);
      const { response } = providerResponse({
        api,
        model,
        id: `resp${index}`,
        messageId: `msg${index}`,
        text,
        calls,
      });
      return new Response(
        (await response.text())
          .replace('"prompt_tokens":1000', `"prompt_tokens":${tokens}`)
          .replace('"total_tokens":1002', `"total_tokens":${tokens + 2}`),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const scheduled: Array<Promise<void>> = [];
    const scheduleOwedNotes = owedNotes.scheduleOwedNotes;
    vi.spyOn(owedNotes, "scheduleOwedNotes").mockImplementation((...args) => {
      const promise = scheduleOwedNotes(...args);
      if (promise) {
        scheduled.push(promise);
      }
      return promise;
    });
    const maintained = async () => {
      await Promise.all(scheduled.splice(0));
      await waitForSessionMaintenance(sessionKey);
    };
    let message = 0;
    try {
      await run({
        state,
        config,
        storePath,
        sent,
        compactions,
        replaced,
        entry,
        maintained,
        respondWith: (next) => {
          hook = next;
        },
        finishAfter: (count) => {
          finishAt = count;
        },
        send: async (abortSignal) =>
          await getReplyFromConfig(
            {
              Body: "Read the whole ledger.",
              BodyForAgent: "Read the whole ledger.",
              SessionKey: sessionKey,
              From: "webchat",
              To: "webchat",
              Provider: "webchat",
              Surface: "webchat",
              ChatType: "direct",
              MessageSid: `ledger-${++message}`,
              CommandAuthorized: true,
            },
            { abortSignal },
            config,
          ),
      });
    } finally {
      await maintained();
      await clearActivePluginRegistry();
    }
  });
}

function createLedgerFollowupRun(
  state: OpenClawTestState,
  config: OpenClawConfig,
  sessionId: string,
) {
  return createTestFollowupRun({
    sessionId,
    sessionKey,
    sessionFile: sessionKey,
    agentId: "main",
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    config,
    provider,
    model,
    messageProvider: undefined,
    senderIsOwner: true,
    timeoutMs: 90_000,
  });
}

function recordsNeverOfferedToNotes(sent: readonly Sent[]): number[][] {
  const offered = new Set(
    sent.flatMap(({ kind, records }) => (kind === "flush" ? [...records] : [])),
  );
  return sent.flatMap(({ kind, records }) =>
    kind === "summary" ? [[...records].filter((id) => !offered.has(id))] : [],
  );
}

const contextOverflow = () =>
  Response.json(
    {
      error: {
        message: "This model's maximum context length is 64000 tokens.",
        code: "context_length_exceeded",
      },
    },
    { status: 400 },
  );

const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new Error("request aborted", { cause: signal.reason }));
    if (signal.aborted) {
      fail();
    } else {
      signal.addEventListener("abort", fail, { once: true });
    }
  });

it(
  "offers the memory flush each record that the compactions of a turn replaced",
  { timeout: 180_000 },
  () =>
    withLedgerChat("flush-each-compaction", async (chat) => {
      const { sent, compactions, entry, finishAfter, maintained, send } = chat;
      finishAfter(2);
      await send();
      const foreground = sent.slice(0, sent.findLastIndex(({ kind }) => kind === "ordinary") + 1);
      expect(compactions()).toBe(2);
      expect(foreground.filter(({ kind }) => kind === "summary")).toHaveLength(2);
      expect(foreground.some(({ kind }) => kind === "flush")).toBe(false);
      expect(foreground.find(({ kind }) => kind === "summary")?.records.size).toBeGreaterThan(0);
      await maintained();
      expect(recordsNeverOfferedToNotes(sent)).toEqual([[], []]);
      expect(entry().idleSummary).toBeUndefined();
      expect(entry().pendingFinalDelivery).toBeDefined();
    }),
);

it(
  "tries a failing memory flush once in a turn with several compactions",
  { timeout: 180_000 },
  () =>
    withLedgerChat(
      "flush-failing",
      async ({ sent, compactions, entry, finishAfter, maintained, respondWith, send }) => {
        finishAfter(3);
        respondWith(async ({ kind }) =>
          kind === "flush"
            ? Response.json({ error: { message: "notes model rejected" } }, { status: 400 })
            : undefined,
        );
        expect(await send()).toMatchObject({ text: "Ledger read." });
        const foreground = sent.slice(0, sent.findLastIndex(({ kind }) => kind === "ordinary") + 1);
        expect(compactions()).toBe(3);
        expect(foreground.flatMap(({ kind }) => (kind === "ordinary" ? [] : [kind]))).toEqual([
          "summary",
          "summary",
          "summary",
        ]);
        await maintained();
        expect(sent.slice(foreground.length).map(({ kind }) => kind)).toEqual(["flush"]);
        expect(entry().idleSummary).toMatchObject({ applied: true, notesOwed: true });
      },
    ),
);

it(
  "saves at most once more after a compaction that fails behind its flush",
  { timeout: 180_000 },
  () =>
    withLedgerChat("flush-repeat", async (chat) => {
      const { sent, compactions, finishAfter, maintained, respondWith, send } = chat;
      finishAfter(2);
      let turn = 1;
      respondWith(async ({ kind }) => {
        if (turn === 1 && kind === "summary" && compactions() === 1) {
          finishAfter(1);
          return Response.json({ error: { message: "summary rejected" } }, { status: 400 });
        }
        return undefined;
      });
      const flushes: number[] = [];
      const compacted: number[] = [];
      for (; turn <= 4; turn += 1) {
        const start = sent.length;
        await send();
        await maintained();
        const kinds = sent.slice(start).map(({ kind }) => kind);
        flushes.push(
          kinds.filter((kind, index) => kind === "flush" && kinds[index - 1] !== "flush").length,
        );
        compacted.push(compactions());
      }
      expect({ compacted, flushes }).toEqual({ compacted: [1, 2, 2, 2], flushes: [1, 1, 0, 0] });
      expect(recordsNeverOfferedToNotes(sent).flat()).toEqual([]);
    }),
);

it(
  "saves notes once in a turn that repeats a failed compaction, and not again for what it read",
  { timeout: 180_000 },
  () =>
    withLedgerChat("flush-repeated-compaction", async (chat) => {
      const { sent, compactions, respondWith, send } = chat;
      let rejectSummaries = true;
      let overflowAt: number | undefined;
      respondWith(async ({ kind, records }) => {
        if (kind === "summary" && rejectSummaries) {
          overflowAt = records.size + 2;
          return Response.json({ error: { message: "summary rejected" } }, { status: 400 });
        }
        if (kind === "ordinary" && records.size === overflowAt) {
          overflowAt = undefined;
          return contextOverflow();
        }
        return undefined;
      });
      const compactionSteps = async () => {
        const start = sent.length;
        await send();
        await chat.maintained();
        return sent
          .slice(start)
          .map(({ kind }) => kind)
          .filter((kind, index, kinds) => kind !== "ordinary" && kind !== kinds[index - 1]);
      };
      expect(await compactionSteps()).toEqual(["summary", "flush", "summary", "summary"]);
      expect(compactions()).toBe(0);
      rejectSummaries = false;
      expect(await compactionSteps()).toEqual(["summary"]);
      expect(compactions()).toBe(1);
      const offered = sent.flatMap(({ kind, records }) => (kind === "flush" ? [...records] : []));
      expect(offered).toEqual(expect.arrayContaining(await chat.replaced()));
    }),
);

it.each([
  { flushedAt: 12, replaced: "records read after the flush", flushes: 1 },
  { flushedAt: 22, replaced: "only records the flush read", flushes: 0 },
  { flushedAt: 20, replaced: "the same records after an overflow", flushes: 0, overflow: true },
])(
  "saves notes $flushes time(s) when a turn after an after-reply flush replaces $replaced",
  { timeout: 180_000 },
  ({ flushedAt, flushes, overflow }) =>
    withLedgerChat("flush-before-compacting-turn", async (chat) => {
      const { state, config, storePath, sent, compactions, entry } = chat;
      let turn = 1;
      chat.respondWith(async ({ kind, records }) => {
        if (kind === "ordinary") {
          chat.finishAfter(turn === 1 && records.size >= flushedAt ? 0 : 1);
        }
        if (turn === 2 && compactions() === 0 && overflow) {
          return kind === "ordinary" ? contextOverflow() : undefined;
        }
        return undefined;
      });
      await chat.send();
      const defaults = config.agents!.defaults!;
      const flushed = await runMemoryFlushIfNeeded({
        cfg: {
          ...config,
          agents: {
            ...config.agents,
            defaults: { ...defaults, compaction: { memoryFlush: { softThresholdTokens: 30_000 } } },
          },
        },
        defaultModel: `${provider}/${model}`,
        sessionEntry: entry(),
        sessionStore: { [sessionKey]: entry() },
        sessionKey,
        storePath,
        resolvedVerboseLevel: "off",
        followupRun: createLedgerFollowupRun(state, config, entry().sessionId),
      });
      expect(flushed.outcome).toBe("completed");
      expect(compactions()).toBe(0);

      turn = 2;
      const start = sent.length;
      await chat.send();
      await chat.maintained();
      expect(compactions()).toBe(1);
      const replaced = await chat.replaced();
      const offered = sent.flatMap(({ kind, records }) => (kind === "flush" ? [...records] : []));
      expect(replaced.length).toBeGreaterThan(0);
      expect(Math.max(...replaced) > flushedAt).toBe(flushes > 0);
      expect(offered).toEqual(expect.arrayContaining(replaced));
      const kinds = sent.slice(start).map(({ kind }) => kind);
      expect(kinds.includes("flush")).toBe(flushes > 0);
      expect(entry().idleSummary).toBeUndefined();
    }),
);

it(
  "flushes the next compaction cycle after a crash between a summary and its count",
  { timeout: 180_000 },
  () =>
    withLedgerChat("flush-after-crash", async (chat) => {
      const { state, config, storePath, sent, compactions, entry, maintained, respondWith, send } =
        chat;
      const crashed = state.path("crashed", "agents", "main", "agent", "openclaw-agent.sqlite");
      await mkdir(path.dirname(crashed), { recursive: true });
      const stop = new AbortController();
      let imaged = false;
      respondWith(async (request, signal) => {
        if (request.kind !== "ordinary" || imaged || compactions() === 0) {
          return undefined;
        }
        const database = new DatabaseSync(storePath);
        database.exec(`VACUUM INTO '${crashed}'`);
        database.close();
        imaged = true;
        queueMicrotask(() => stop.abort(new Error("stop the abandoned turn")));
        return await untilAborted(signal);
      });
      await send(stop.signal).catch(() => undefined);
      expect(imaged).toBe(true);
      const survivor = entry(crashed);
      expect(survivor.idleSummary).toMatchObject({ applied: true, notesOwed: true });
      respondWith(async () => undefined);
      await maintained();
      const before = sent.length;
      const result = await runMemoryFlushIfNeeded({
        cfg: config,
        compactionPending: true,
        recoveryContextTokenBudget: 64_000,
        checkpointTurnId: "next-turn",
        defaultModel: `${provider}/${model}`,
        sessionEntry: survivor,
        sessionStore: { [sessionKey]: survivor },
        sessionKey,
        storePath: crashed,
        resolvedVerboseLevel: "off",
        followupRun: createLedgerFollowupRun(state, config, survivor.sessionId),
      });
      expect({
        outcome: result.outcome,
        requests: sent.slice(before).map(({ kind }) => kind)[0],
      }).toEqual({ outcome: "completed", requests: "flush" });
      const summarized = sent.filter(({ kind }) => kind === "summary");
      expect(summarized[0]?.records.size).toBeGreaterThan(0);
      expect(recordsNeverOfferedToNotes([...summarized, ...sent.slice(before)])).toEqual([[]]);
    }),
);

it(
  "counts a committed compaction when the turn is stopped right after it",
  { timeout: 180_000 },
  () =>
    withLedgerChat("flush-stop", async (chat) => {
      const { sent, compactions, entry, maintained, respondWith, send } = chat;
      const stop = new AbortController();
      let stopped = false;
      respondWith(async (request, signal) => {
        if (request.kind !== "ordinary" || stopped || compactions() === 0) {
          return undefined;
        }
        stopped = true;
        queueMicrotask(() => stop.abort(new Error("Stop")));
        return await untilAborted(signal);
      });
      await send(stop.signal).catch(() => undefined);
      expect(stopped).toBe(true);
      expect(entry().compactionCount).toBe(1);
      await maintained();
      expect(entry().compactionCount).toBe(1);
      expect(entry().idleSummary).toBeUndefined();
      expect(sent.find(({ kind }) => kind === "summary")?.records.size).toBeGreaterThan(0);
      expect(recordsNeverOfferedToNotes(sent)).toEqual([[]]);
    }),
);

it("leaves notes due when the writer of a turn lost access", { timeout: 180_000 }, () =>
  withLedgerChat("flush-access-lost", async (chat) => {
    const { sent, compactions, entry, maintained, respondWith, send } = chat;
    const stop = new AbortController();
    let stopped = false;
    respondWith(async (request, signal) => {
      if (request.kind !== "ordinary" || stopped || compactions() === 0) {
        return undefined;
      }
      stopped = true;
      queueMicrotask(() => stop.abort(createAgentRunDirectAbortError("authority-revoked")));
      return await untilAborted(signal);
    });
    await send(stop.signal).catch(() => undefined);
    await maintained();
    expect(stopped).toBe(true);
    expect(sent.some(({ kind }) => kind === "flush")).toBe(false);
    expect(entry().idleSummary).toMatchObject({ applied: true, notesOwed: true });
    await send();
    await maintained();
    expect(recordsNeverOfferedToNotes(sent)).toEqual([[]]);
    expect(entry().idleSummary).toBeUndefined();
  }),
);

it("keeps a flush out of the chat that /new starts during it", { timeout: 180_000 }, () =>
  withLedgerChat("flush-reset", async ({ entry, respondWith, send }) => {
    let entered: () => void = () => {};
    const flushing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted = false;
    respondWith(async (request, signal) => {
      if (request.kind !== "flush") {
        return undefined;
      }
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      entered();
      return await untilAborted(signal);
    });
    const turn = send().catch(() => undefined);
    await flushing;
    const before = entry();
    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "new",
      commandSource: "gateway:sessions.reset",
      workerPlacementContext: {},
    });
    expect(reset.ok).toBe(true);
    await turn;
    const after = entry();
    expect(aborted).toBe(true);
    expect(after.lifecycleRevision).not.toBe(before.lifecycleRevision);
    expect(after.memoryFlush).toBeUndefined();
    expect(after.idleSummary?.source).toEqual(before.idleSummary?.source);
    expect(after.idleSummary).toMatchObject({ applied: true, notesOwed: true });
  }),
);
