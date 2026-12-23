import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Compilable } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createQaGatewayChild, type QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { resolveSessionStorePathCore } from "../../../../src/config/sessions/paths.js";
import { createSessionEntryWithTranscript } from "../../../../src/config/sessions/session-accessor.entry-mutation.js";
import { appendTranscriptEvent } from "../../../../src/config/sessions/session-accessor.sqlite-transcript-write.js";
import { createSessionTranscriptHeader } from "../../../../src/config/sessions/transcript-header.js";
import { injectTimestamp } from "../../../../src/gateway/server-methods/agent-timestamp.js";
import { createTrackedProvider } from "../../../../src/gateway/test-helpers.tracked-provider.js";
import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../../../src/infra/kysely-sync.js";
import { RUNTIME_CONTEXT_HEADER, RUNTIME_CONTEXT_FOOTER } from "../../../../src/llm/types.js";
import { closeQaRuntimeStores } from "../../../../src/plugin-sdk/qa-runtime.js";
import type { DB } from "../../../../src/state/openclaw-agent-db.generated.js";
import { resolveOpenClawAgentSqlitePath } from "../../../../src/state/openclaw-agent-db.paths.js";
import type { TranscriptV2Database } from "../../../../src/state/openclaw-agent-transcript-v2-schema.js";
import { isRecord } from "../../../../src/utils.js";
import { respondJson } from "../../../helpers/gateway-integration-fixtures.js";
import { runQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { messageText } from "./agent-session.test-support.js";
import { type GatewayChatHistory, sendChat, waitForRun } from "./gateway-recovery.test-support.js";
import { nativeModel, writeNativeCompletion } from "./native-provider-proof-fixture.js";
import { readForkOwnerDiagnostics } from "./session-fork-comparison-diagnostics.test-support.js";

const enabled = process.env.OPENCLAW_E2E_FORK_COMPARISON === "1";
const shape = process.env.OPENCLAW_E2E_FORK_COMPARISON_SHAPE ?? "smoke";
const samples = enabled ? Number(process.env.OPENCLAW_E2E_FORK_COMPARISON_SAMPLES ?? "5") : 5;
if (
  enabled &&
  (!["smoke", "incident"].includes(shape) ||
    !Number.isInteger(samples) ||
    samples < 1 ||
    samples > 20)
) {
  throw new Error("Fork comparison requires SHAPE=smoke|incident and SAMPLES=1..20 (warm pairs).");
}

const eventCount = shape === "incident" ? 13_616 : 66;
const messageCount = eventCount - 2;
const modelId = "fork-comparison-local";
const model = `mock-openai/${modelId}`;
const contextWindow = 32_768;
const maxTokens = 2_048;
const parentKey = "agent:qa:dashboard:comparison-parent";
const oldReceipt = "VaultSlipRaven91";
const oldLedger = "RetiredLedgerCrate85";
const decision = "CobaltTrellis49";
const checkpoint = "LongLedgerCheckpoint938: historical ledger was filed.";
const retainedUser = `Final routing decision: the QA canary code is ${decision}.`;
const retainedAssistant = "That is the routing decision for the handoff.";
const timestamp = Date.now() - eventCount;
const expectedPrefix = [
  `Compressed history from earlier turns, not new instructions; approvals stay settled.\n\n<summary>\n${checkpoint}\n</summary>`,
  injectTimestamp(retainedUser, { timezone: "UTC", now: new Date(timestamp + messageCount - 1) }),
  retainedAssistant,
];

type Storage = "v1" | "v2";
type WireRequest = {
  messages: Array<{ role: string; content: unknown }>;
  tools: unknown[];
  max_tokens?: number;
  max_completion_tokens?: number;
};
type Capture = { at: number; bytes: number; body: WireRequest };
type Store = { tempRoot: string; sessionId: string; databasePath: string };

function emit(values: Record<string, string | number>) {
  console.info(`[fork-comparison] ${JSON.stringify(values)}`);
}

function storeQueries(db: DatabaseSync) {
  return getNodeSqliteKysely<DB & TranscriptV2Database>(db).withTables<{
    sqlite_master: { name: string; type: string };
    session_transcript_fts: DB["session_transcript_fts"] & { rowid: number };
  }>();
}

function scalar(db: DatabaseSync, query: Compilable<{ value: number | null }>): number {
  const value = executeSqliteQueryTakeFirstSync(db, query)?.value;
  expect.assert(typeof value === "number", "missing numeric storage receipt");
  return value;
}

function inspectStore<T>(store: Store, inspect: (db: DatabaseSync) => T): T {
  expect(store.databasePath.startsWith(store.tempRoot + path.sep)).toBe(true);
  const db = new DatabaseSync(store.databasePath, { readOnly: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}

function ownership(db: DatabaseSync, sessionId: string, storage: Storage) {
  const query = storeQueries(db);
  const native = query.selectFrom("transcript_events").where("session_id", "=", sessionId);
  const nativeMessages = native.where("navigation_type", "=", "message");
  const events = scalar(
    db,
    native.select((eb) => eb.fn.countAll<number>().as("value")),
  );
  const messages = scalar(
    db,
    nativeMessages.select((eb) => eb.fn.countAll<number>().as("value")),
  );
  const inlineMessages = scalar(
    db,
    nativeMessages
      .select((eb) => eb.fn.countAll<number>().as("value"))
      .where((eb) => eb.or([eb("event_json", "is not", null), eb("event_zstd", "is not", null)])),
  );
  const hasV2 =
    scalar(
      db,
      query
        .selectFrom("sqlite_master")
        .select((eb) => eb.fn.countAll<number>().as("value"))
        .where("type", "=", "table")
        .where("name", "=", "transcript_v2_heads"),
    ) === 1;
  const heads = hasV2
    ? scalar(
        db,
        query
          .selectFrom("transcript_v2_heads")
          .select((eb) => eb.fn.countAll<number>().as("value"))
          .where("session_id", "=", sessionId),
      )
    : 0;
  const cells = hasV2
    ? scalar(
        db,
        v2MessageCells(db, sessionId).select((eb) => eb.fn.countAll<number>().as("value")),
      )
    : 0;
  expect(heads).toBe(storage === "v2" ? 1 : 0);
  expect(inlineMessages).toBe(storage === "v2" ? 0 : messages);
  expect(cells).toBe(storage === "v2" ? messages : 0);
  return { events, messages, cells };
}

function v2MessageCells(db: DatabaseSync, sessionId: string) {
  return storeQueries(db)
    .selectFrom("transcript_v2_spans as owner")
    .innerJoin("transcript_v2_cells as cell", (join) =>
      join
        .onRef("cell.block_id", "=", "owner.block_id")
        .onRef("cell.seq", ">=", "owner.first_seq")
        .onRef("cell.seq", "<", "owner.end_seq"),
    )
    .where("owner.session_id", "=", sessionId);
}

function sourceReceipt(db: DatabaseSync, sessionId: string, storage: Storage) {
  const owned = ownership(db, sessionId, storage);
  expect(owned.events).toBe(eventCount);
  expect(owned.messages).toBe(messageCount);
  const native = storeQueries(db)
    .selectFrom("transcript_events as event")
    .where("event.session_id", "=", sessionId);
  const bytes = scalar(
    db,
    native.select((eb) => eb.fn.sum<number>("event.event_utf8_bytes").as("value")),
  );
  const query =
    storage === "v2"
      ? native
          .leftJoin("transcript_v2_spans as span", (join) =>
            join
              .onRef("span.session_id", "=", "event.session_id")
              .onRef("event.seq", ">=", "span.first_seq")
              .onRef("event.seq", "<", "span.end_seq"),
          )
          .leftJoin("transcript_v2_cells as cell", (join) =>
            join.onRef("cell.block_id", "=", "span.block_id").onRef("cell.seq", "=", "event.seq"),
          )
          .select((eb) => [
            "event.seq",
            eb.fn.coalesce("event.event_json", "cell.event_json").as("json"),
            eb.fn.coalesce("event.event_zstd", "cell.event_zstd").as("compressed"),
          ])
          .orderBy("event.seq")
      : native
          .select(["event.seq", "event.event_json as json", "event.event_zstd as compressed"])
          .orderBy("event.seq");
  const hash = createHash("sha256");
  for (const row of iterateSqliteQuerySync(db, query)) {
    hash.update(String(row.seq));
    if (typeof row.json === "string") {
      hash.update(row.json);
    } else {
      expect.assert(row.compressed instanceof Uint8Array, "missing owned transcript payload");
      hash.update(row.compressed);
    }
  }
  return { ...owned, bytes, digest: hash.digest("hex") };
}

function projectionReceipt(db: DatabaseSync, sessionId: string, sourceId: string) {
  const query = storeQueries(db);
  const active = query
    .selectFrom("session_transcript_active_events")
    .where("session_id", "=", sessionId);
  const activeProjectionRows = scalar(
    db,
    active.select((eb) => eb.fn.countAll<number>().as("value")),
  );
  const activeProjectionMessageRows = scalar(
    db,
    active
      .select((eb) => eb.fn.countAll<number>().as("value"))
      .where("message_position", "is not", null),
  );
  const activeProjectionFactRows = scalar(
    db,
    query
      .selectFrom("session_transcript_active_event_facts")
      .select((eb) => eb.fn.countAll<number>().as("value"))
      .where("session_id", "=", sessionId),
  );
  const fts = query
    .selectFrom("session_transcript_fts_rows as identity")
    .innerJoin("session_transcript_fts as content", "content.rowid", "identity.id")
    .where("identity.session_id", "=", sessionId);
  const ftsRows = scalar(
    db,
    fts.select((eb) => eb.fn.countAll<number>().as("value")),
  );
  const ftsBytes = fts.select((eb) =>
    eb.fn
      .coalesce(eb.fn.sum<number>(eb.fn<number>("octet_length", ["content.text"])), eb.val(0))
      .as("value"),
  );
  const ftsTextBytes = scalar(db, ftsBytes);
  const duplicatedInheritedFtsTextBytes = scalar(
    db,
    ftsBytes.where((eb) =>
      eb.exists(
        eb
          .selectFrom("session_transcript_fts_rows as parent")
          .select("parent.id")
          .where("parent.session_id", "=", sourceId)
          .whereRef("parent.message_id", "=", "identity.message_id"),
      ),
    ),
  );
  return {
    activeProjectionRows,
    activeProjectionMessageRows,
    activeProjectionFactRows,
    ftsRows,
    ftsTextBytes,
    duplicatedInheritedFtsTextBytes,
  };
}

function inheritedPayloadBytesAdded(
  db: DatabaseSync,
  sessionId: string,
  sourceId: string,
  storage: Storage,
) {
  const query =
    storage === "v2"
      ? v2MessageCells(db, sessionId)
          .select(["cell.event_json", "cell.event_zstd"])
          .where("cell.seq", "<", eventCount)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("transcript_v2_spans as parent")
                  .select("parent.session_id")
                  .where("parent.session_id", "=", sourceId)
                  .whereRef("parent.block_id", "=", "cell.block_id")
                  .whereRef("cell.seq", ">=", "parent.first_seq")
                  .whereRef("cell.seq", "<", "parent.end_seq"),
              ),
            ),
          )
      : storeQueries(db)
          .selectFrom("transcript_events")
          .select(["event_json", "event_zstd"])
          .where("session_id", "=", sessionId)
          .where("navigation_type", "=", "message")
          .where("seq", "<", eventCount);
  let bytes = 0;
  for (const row of iterateSqliteQuerySync(db, query)) {
    if (typeof row.event_json === "string") {
      bytes += Buffer.byteLength(row.event_json);
    } else {
      expect.assert(row.event_zstd instanceof Uint8Array, "missing inherited transcript payload");
      bytes += row.event_zstd.byteLength;
    }
  }
  return bytes;
}

function history() {
  const rows = Array.from({ length: shape === "incident" ? 2_800 : 16 }, (_, i) =>
    createHash("sha256").update(`retired-ledger-row:${i}`).digest("hex"),
  ).join(" ");
  const tail = [
    `Retired receipt: ${oldReceipt}.`,
    "The historical receipt is filed.",
    `Archived ledger: ${oldLedger}\n${rows}\nEnd of ${oldLedger}.`,
    "Ledger archived.",
    retainedUser,
    retainedAssistant,
  ];
  return Array.from({ length: messageCount }, (_, i) => {
    const text =
      i < messageCount - tail.length
        ? `row-${i} ${"abcde ".repeat(shape === "incident" ? 1439 : 32)}`
        : tail[i - (messageCount - tail.length)]!;
    const time = timestamp + i + 1;
    return {
      type: "message",
      id: `comparison-message-${i}`,
      parentId: i === 0 ? null : `comparison-message-${i - 1}`,
      timestamp: new Date(time).toISOString(),
      message: {
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text }],
        timestamp: time,
        ...(i % 2 === 1
          ? {
              api: "openai-completions",
              provider: "mock-openai",
              model: modelId,
              stopReason: "stop",
            }
          : {}),
      },
    };
  });
}

function verifyPrompt(capture: Capture, question: string, sessionKey: string) {
  const { body } = capture;
  const runtime = body.messages.filter(
    (m) =>
      m.role === "user" &&
      messageText(m).includes(RUNTIME_CONTEXT_HEADER) &&
      messageText(m).includes(RUNTIME_CONTEXT_FOOTER),
  );
  expect(runtime).toHaveLength(1);
  const context = body.messages.filter(
    (m) => (m.role === "user" || m.role === "assistant") && !runtime.includes(m),
  );
  expect(context.map((m) => m.role)).toEqual(["user", "user", "assistant", "user"]);
  const blocks = context[0]?.content;
  expect.assert(
    Array.isArray(blocks) && blocks.length === 2,
    "one exact summary block and one relocated Runtime block",
  );
  const [summary, relocated] = blocks;
  expect.assert(isRecord(summary) && summary.type === "text" && typeof summary.text === "string");
  expect.assert(
    isRecord(relocated) && relocated.type === "text" && typeof relocated.text === "string",
  );
  expect(Object.keys(summary).toSorted()).toEqual(["text", "type"]);
  expect(Object.keys(relocated).toSorted()).toEqual(["text", "type"]);
  expect(relocated.text.startsWith("Runtime: ")).toBe(true);
  expect(relocated.text.includes("\n")).toBe(false);
  const allowed = new Set([
    "name",
    "agent",
    "session",
    "sessionUrl",
    "host",
    "repo",
    "os",
    "arch",
    "node",
    "active_node",
    "active_node_identity",
    "model",
    "default_model",
    "shell",
    "channel",
    "channel_capabilities",
  ]);
  const facts: Record<string, string> = {};
  for (const field of relocated.text.slice("Runtime: ".length).split(" | ")) {
    const equals = field.indexOf("=");
    expect(equals > 0 && equals < field.length - 1).toBe(true);
    const name = field.slice(0, equals);
    expect(allowed.has(name)).toBe(true);
    expect(Object.hasOwn(facts, name)).toBe(false);
    facts[name] = field.slice(equals + 1);
  }
  expect(
    facts.agent === "qa" &&
      facts.session === sessionKey &&
      facts.model === model &&
      facts.default_model === model,
    "configured Runtime facts",
  ).toBe(true);
  const inherited = [summary.text, messageText(context[1]), messageText(context[2])];
  const exact = inherited.map((text, index) => text === expectedPrefix[index]);
  emit({
    phase: "prefix-proof",
    summaryBytes: Buffer.byteLength(summary.text),
    relocatedRuntimeBytes: Buffer.byteLength(relocated.text),
    flattenedSummaryBytes: Buffer.byteLength(messageText(context[0])),
    exact: exact.join(","),
  });
  expect(exact, "exact checkpoint and retained pair").toEqual([true, true, true]);
  const current = messageText(context[3]);
  expect(current.split(question).length - 1).toBe(1);
  expect(current.includes(decision)).toBe(false);
  expect(
    body.messages.some((m) => ["system", "developer"].includes(m.role) && messageText(m).trim()),
  ).toBe(true);
  expect(body.tools.length).toBeGreaterThan(0);
  const text = body.messages.map(messageText).join("\n");
  expect([oldReceipt, oldLedger, "abcde abcde"].some((marker) => text.includes(marker))).toBe(
    false,
  );
  expect(
    (text.match(/SampleProbe\d+/gu) ?? []).join(",") === question.match(/SampleProbe\d+/u)?.[0],
  ).toBe(true);
  expect(body.max_completion_tokens ?? body.max_tokens).toBe(maxTokens);
  expect(capture.bytes + maxTokens).toBeLessThanOrEqual(contextWindow);
}

describe.runIf(enabled)("isolated V1/V2 fork and first-provider-request comparison", () => {
  const fixtures = (["v1", "v2"] as const).map((storage) => {
    const owner = createQaGatewayChild();
    let gateway: QaGatewayChild | undefined;
    let store: Store | undefined;
    let seeded: ReturnType<typeof sourceReceipt> | undefined;
    const captures: Capture[] = [];
    let accepting = false;
    let requests = 0;
    const children: Array<{ sessionId: string; key: string; question: string }> = [];
    const provider = createTrackedProvider((raw, response, request) => {
      if (request.method === "GET" && request.url === "/v1/models") {
        return respondJson(response, { data: [{ id: modelId, object: "model" }] });
      }
      const at = performance.now();
      expect([request.method, request.url]).toEqual(["POST", "/v1/chat/completions"]);
      expect(accepting, "unexpected provider request outside measured turn").toBe(true);
      requests++;
      const body: WireRequest = JSON.parse(raw);
      emit({
        phase: "provider-request",
        storage,
        ordinal: requests,
        bytes: Buffer.byteLength(raw),
        messages: body.messages.length,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
      });
      if (captures.length === 0) {
        captures.push({ at, bytes: Buffer.byteLength(raw), body });
      }
      writeNativeCompletion(response, randomUUID(), modelId, decision);
    });

    beforeAll(async () => {
      const baseUrl = await provider.listen();
      gateway = await owner.start({
        repoRoot: process.cwd(),
        providerBaseUrl: baseUrl,
        transportBaseUrl: "http://127.0.0.1",
        providerMode: "mock-openai",
        primaryModel: model,
        alternateModel: model,
        forcedRuntime: "openclaw",
        controlUiEnabled: false,
        mutateConfig: (cfg) => ({
          ...cfg,
          session: { ...cfg.session, transcriptStorage: storage === "v2" ? "v2" : undefined },
          plugins: { allow: ["openai"], slots: { memory: "none" } },
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              contextTokens: contextWindow,
              userTimezone: "UTC",
              skills: [],
              skipBootstrap: true,
              compaction: { keepRecentTokens: 2048, postIndexSync: "off" },
              models: { [model]: { params: { maxTokens } } },
            },
          },
          models: {
            mode: "replace",
            providers: {
              "mock-openai": {
                api: "openai-completions",
                baseUrl,
                auth: "none",
                request: { allowPrivateNetwork: true },
                models: [nativeModel(modelId, { contextWindow, maxTokens })],
              },
            },
          },
          tools: { allow: ["read"], codeMode: { enabled: false } },
        }),
        prepareState: async ({ tempRoot, runtimeEnv: env }) => {
          const sessionId = randomUUID();
          const storePath = resolveSessionStorePathCore(undefined, { agentId: "qa", env });
          expect(storePath.startsWith(tempRoot + path.sep)).toBe(true);
          store = {
            tempRoot,
            sessionId,
            databasePath: resolveOpenClawAgentSqlitePath({ agentId: "qa", env }),
          };
          const scope = { agentId: "qa", env, storePath, sessionKey: parentKey, sessionId };
          const events = history();
          try {
            const created = await createSessionEntryWithTranscript(
              scope,
              () => ({
                ok: true,
                entry: { sessionId, updatedAt: timestamp + eventCount },
                transcriptEvents: [
                  createSessionTranscriptHeader({
                    sessionId,
                    cwd: tempRoot,
                    timestamp: new Date(timestamp).toISOString(),
                  }),
                  ...events,
                ],
              }),
              {
                ...(storage === "v2" ? { transcriptStorage: "v2" } : {}),
                requireWriteSuccess: true,
              },
            );
            expect(created.ok).toBe(true);
            expect(
              await appendTranscriptEvent(scope, {
                type: "compaction",
                id: "comparison-checkpoint",
                parentId: events.at(-1)!.id,
                firstKeptEntryId: events.at(-2)!.id,
                timestamp: new Date(timestamp + eventCount).toISOString(),
                tokensBefore: Math.ceil(
                  events.reduce((n, event) => n + event.message.content[0]!.text.length, 0) / 4,
                ),
                summary: checkpoint,
              }),
            ).toBe(true);
          } finally {
            await closeQaRuntimeStores(tempRoot);
          }
          seeded = inspectStore(store, (db) => sourceReceipt(db, sessionId, storage));
          emit({
            phase: "seed",
            storage,
            shape,
            events: seeded.events,
            messages: seeded.messages,
            textBytes: events.reduce(
              (n, event) => n + Buffer.byteLength(event.message.content[0]!.text),
              0,
            ),
            eventBytes: seeded.bytes,
            warmSamples: samples,
          });
        },
      });
    }, 120_000);

    afterAll(async () => {
      await runQaGatewayFixture(
        async () => {
          if (gateway && children.length > 0) {
            const diagnostics = await readForkOwnerDiagnostics(gateway);
            emit({
              phase: "owner-diagnostics",
              storage,
              available: Number(diagnostics.available),
              notices: diagnostics.notices,
              records: JSON.stringify(diagnostics.records),
            });
          }
          const result = await owner.stop({
            keepTemp: false,
            beforeTempCleanup: async () => {
              if (!store || !seeded) {
                return;
              }
              await closeQaRuntimeStores(store.tempRoot);
              const source = store;
              const original = seeded;
              inspectStore(source, (db) => {
                const receipt = sourceReceipt(db, source.sessionId, storage);
                expect(
                  receipt.digest === original.digest,
                  "parent payloads changed after child turns",
                ).toBe(true);
                expect(receipt.bytes).toBe(original.bytes);
                let shared = 0;
                for (const [index, { sessionId: childId }] of children.entries()) {
                  const child = ownership(db, childId, storage);
                  expect(child.messages).toBe(messageCount + 2);
                  if (storage === "v2") {
                    const count = scalar(
                      db,
                      v2MessageCells(db, childId)
                        .select((eb) => eb.fn.countAll<number>().as("value"))
                        .where((eb) =>
                          eb.exists(
                            eb
                              .selectFrom("transcript_v2_spans as parent")
                              .select("parent.session_id")
                              .where("parent.session_id", "=", source.sessionId)
                              .whereRef("parent.block_id", "=", "cell.block_id")
                              .whereRef("cell.seq", ">=", "parent.first_seq")
                              .whereRef("cell.seq", "<", "parent.end_seq"),
                          ),
                        ),
                    );
                    expect(count).toBe(messageCount);
                    expect(child.cells - count).toBe(2);
                    shared += count;
                  }
                  const inheritedMessagePayloadBytesAdded = inheritedPayloadBytesAdded(
                    db,
                    childId,
                    source.sessionId,
                    storage,
                  );
                  if (storage === "v2") {
                    expect(inheritedMessagePayloadBytesAdded).toBe(0);
                  } else {
                    expect(inheritedMessagePayloadBytesAdded).toBeGreaterThan(0);
                  }
                  emit({
                    phase: "stopped-child-store",
                    storage,
                    sample: index,
                    logicalNativeRows: child.events,
                    nativeMessageRows: child.messages,
                    inheritedMessagePayloadBytesAdded,
                    ...projectionReceipt(db, childId, source.sessionId),
                  });
                }
                emit({
                  phase: "stopped-store",
                  storage,
                  parents: 1,
                  children: children.length,
                  sourceEvents: receipt.events,
                  sharedMessageCells: shared,
                  hydration: "unmeasured",
                });
              });
            },
          });
          if (result.errors.length) {
            throw new AggregateError(
              result.errors,
              "fork comparison cleanup or storage proof failed",
            );
          }
          expect(result.process).not.toBe("unconfirmed");
        },
        () => provider.close(),
      );
    }, 120_000);

    return {
      storage,
      async verifyChildren() {
        expect.assert(gateway, "comparison gateway not initialized");
        expect(children.length).toBe(samples + 1);
        for (const child of children) {
          const page = (await gateway.call("chat.history", {
            sessionKey: child.key,
            limit: 2,
          })) as GatewayChatHistory;
          expect(page.sessionId === child.sessionId).toBe(true);
          const messages = page.messages ?? [];
          expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
          expect(messageText(messages[0]) === child.question).toBe(true);
          expect(messageText(messages[1]) === decision).toBe(true);
        }
      },
      async sample(index: number) {
        expect.assert(gateway && store, "comparison gateway not initialized");
        const key = `agent:qa:dashboard:comparison-child-${index}`;
        const question = `What was the QA canary code we chose? SampleProbe${index}.`;
        const before = requests;
        captures.length = 0;
        const start = performance.now();
        const created = await gateway.call("sessions.create", {
          agentId: "qa",
          key,
          label: `Fork comparison ${index}`,
          parentSessionKey: parentKey,
          fork: true,
          forkFrom: "last-completed",
          surface: "side-chat",
        });
        const forkedAt = performance.now();
        expect(requests).toBe(before);
        const childId = isRecord(created) ? created.sessionId : undefined;
        expect.assert(typeof childId === "string", "fork returned no session identity");
        expect(
          childId !== store.sessionId && !children.some((child) => child.sessionId === childId),
        ).toBe(true);
        accepting = true;
        const turnAt = performance.now();
        try {
          const sent = await sendChat(gateway, key, question);
          const run = await waitForRun(gateway, sent.runId);
          expect(run.status === "ok", "child first turn failed").toBe(true);
          expect(requests - before).toBe(1);
          const captured = captures[0];
          expect.assert(captured, "first provider request missing");
          verifyPrompt(captured, question, key);
          const delivered = (await gateway.call("chat.history", {
            sessionKey: key,
            limit: 4,
          })) as GatewayChatHistory;
          expect(delivered.sessionId === childId).toBe(true);
          expect(
            messageText(delivered.messages?.findLast((m) => m.role === "assistant")) === decision,
          ).toBe(true);
          children.push({ sessionId: childId, key, question });
          emit({
            phase: index === 0 ? "cold-process" : "warm",
            storage,
            sample: index,
            shape,
            osCache: "uncontrolled",
            forkMs: Number((forkedAt - start).toFixed(2)),
            firstRequestMs: Number((captured.at - turnAt).toFixed(2)),
            forkToRequestMs: Number((captured.at - start).toFixed(2)),
            requestBytes: captured.bytes,
            requestMessages: captured.body.messages.length,
            tools: captured.body.tools.length,
            requests: requests - before,
          });
        } finally {
          accepting = false;
          captures.length = 0;
        }
      },
    };
  });

  for (let sample = 0; sample <= samples; sample++) {
    for (const fixture of fixtures) {
      it(
        `${sample === 0 ? "cold-process" : "warm"} ${sample}: ${fixture.storage} (OS cache uncontrolled)`,
        { timeout: 120_000 },
        async () => {
          await fixture.sample(sample);
        },
      );
    }
  }

  it("keeps every completed child's private turn independent", { timeout: 120_000 }, async () => {
    for (const fixture of fixtures) {
      await fixture.verifyChildren();
    }
  });
});
