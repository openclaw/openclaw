import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import * as msg from "../../../packages/agent-core/src/harness/compaction/shard-fixtures.test-support.js";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { readCacheTtlCheckpoint } from "../../agents/embedded-agent-runner/cache-ttl-checkpoint.js";
import { SessionManagerNavigation } from "../../agents/sessions/session-manager-navigation.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  captureSqliteDatabaseAdmissions,
  trackSqliteDatabaseAdmissionWorker,
} from "../../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../../infra/sqlite-worker-operation-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadTranscriptEventsSync,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { mutateSqliteSessionAtMessage } from "./session-accessor.sqlite-message-cut.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptContextSeed,
  readSessionTranscriptModelContext,
} from "./session-accessor.sqlite-model-context.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import type { SessionTranscriptModelContext } from "./session-history-read.types.js";
import type {
  CompactedContextWorkerInput,
  CompactedContextWorkerResult,
} from "./session-model-context-compacted.test-support.js";
import * as pages from "./session-model-context-pages.js";
import { MODEL_CONTEXT_PAGE_SIZE } from "./session-model-context-pages.js";
import { collectSessionPendingBackgroundResultRequests } from "./session-model-context-read.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { createTranscriptEventInserter, transcriptEventJsonSql } from "./transcript-payload.js";

it.each([false, true])(
  "refreshes compressed legacy tool facts before repeat reads (assistant=%s)",
  (oldAssistant) =>
    withOpenClawTestState({ label: "midturn-legacy-navigation" }, async (state) => {
      const scope = {
        agentId: "main",
        sessionId: "midturn",
        sessionKey: "agent:main:midturn",
        storePath: state.statePath("transcript.sqlite"),
      };
      await importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: scope.sessionId, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: scope.sessionId });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            const message = (id: string, value: unknown) =>
              add(id, { type: "message", message: value });
            message("user", msg.user("Original request"));
            for (const [i, text] of [
              "pending-result",
              "consumed-result",
              "last-result",
            ].entries()) {
              message(
                "call-" + i,
                Object.assign(
                  msg.assistant([msg.toolCall("read", {}, "tool-" + i)], { stopReason: "toolUse" }),
                  oldAssistant
                    ? { __openclaw: { upstreamUserText: "private assistant ".repeat(4000) } }
                    : {},
                ),
              );
              message(
                "result-" + i,
                msg.toolResult(text, {
                  toolCallId: "tool-" + i,
                  details: {
                    ...(i === 0 ? { status: "running" } : {}),
                    hidden: "private result ".repeat(4000),
                  },
                }),
              );
            }
            add("checkpoint", {
              type: "compaction",
              firstKeptEntryId: "user",
              summary: "summary",
              tokensBefore: 100,
              details: { readFiles: [], modifiedFiles: [], consumedBeforeEntryId: "call-2" },
            });
          },
        },
      ]);
      const original = loadTranscriptEventsSync(scope);
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          expect(
            db
              .prepare(
                "SELECT count(*) AS n FROM transcript_events WHERE session_id=? AND event_zstd IS NOT NULL AND navigation_json IS NOT NULL",
              )
              .get(scope.sessionId),
          ).toEqual({ n: oldAssistant ? 6 : 3 });
          db.prepare(
            "UPDATE transcript_events SET navigation_json=json_remove(navigation_json, '$.model.message.api', '$.model.message.responseId', '$.model.message.turnId', '$.model.message.details.status') WHERE session_id=?",
          ).run(scope.sessionId);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
      const request = { limits: { maxBytes: 100000, maxEvents: 6 } };
      for (const result of await readWorker({
        scope,
        requests: [request, request, { mode: "messages" }],
      })) {
        expect(result.json).toContain("Original request");
        expect(result.json).toContain("pending-result");
        expect(result.json).toContain("last-result");
        expect(result.json).not.toContain("consumed-result");
      }
      expect(loadTranscriptEventsSync(scope)).toEqual(original);
    }),
);

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, timestamp, cwd: "/synthetic" };

function readMessages(scope: CompactedContextWorkerInput["scope"]) {
  return readSessionTranscriptContextMessages(scope, (messages, sessionHeader, version) => ({
    messages: [...messages],
    header: sessionHeader,
    version,
  }));
}

async function readWorker(
  input: CompactedContextWorkerInput,
  afterRead?: (index: number) => Promise<void>,
  afterNavigationPinned?: () => void,
): Promise<CompactedContextWorkerResult> {
  const options = toDatabaseOptions(resolveSqliteTranscriptScope(input.scope));
  const record = captureSqliteDatabaseAdmissions().find((entry) => entry.location === options.path);
  assert(record);
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  relay.bindDatabaseAuthority({
    databasePath: record.location,
    databaseIdentity: { ...record.physicalIdentity, databasePath: record.location },
    assertAccess() {},
    acquireSchema() {
      throw new Error("Read-only fixture must not acquire schema custody");
    },
  });
  const navigationPause = afterNavigationPinned
    ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    : undefined;
  const register = `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register();`;
  const worker = new Worker(
    new URL("./session-model-context-compacted.test-support.ts", import.meta.url),
    {
      workerData: { ...input, admissionPort: relay.port, navigationPause: navigationPause?.buffer },
      transferList: [relay.port],
      execArgv: ["--import", `data:text/javascript,${encodeURIComponent(register)}`],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const exited = once(worker, "exit");
  exited.catch(() => {});
  try {
    const results: CompactedContextWorkerResult = [];
    for (let index = 0; index < input.requests.length; index++) {
      let [result] = await once(worker, "message");
      if (result === "navigation-pinned") {
        assert(navigationPause && afterNavigationPinned);
        afterNavigationPinned();
        const finished = once(worker, "message");
        Atomics.store(navigationPause, 0, 1);
        Atomics.notify(navigationPause, 0);
        [result] = await finished;
      }
      results.push(result as CompactedContextWorkerResult[number]);
      await afterRead?.(index);
      worker.postMessage(undefined, []);
    }
    await exited;
    return results;
  } finally {
    await worker.terminate();
    await relay.finish();
  }
}

const importedCases = [
  "opaque-keep",
  "blank-parent",
  "cycle",
  "unindexed-cycle",
  "side-cycle",
] as const;
const cases = [
  "compaction",
  "prefix-rewrite",
  "unscoped-write",
  "snapshot-rewrite",
  "sibling-rewrite",
  "prior-reset",
  "reset",
  "reset-in-place",
  "reset-placed",
  "reset-side-thinking",
  "reset-order",
  "reset-malformed-prefix",
  "branch",
  "pending",
  "placed",
  "restart",
  "missing-facts",
  "excluded-prefix",
  "stale",
  "prefix-model",
  "legacy-artifact-model",
  ...importedCases,
  "fence",
  "fence-reset",
  "fence-forward",
  "fence-leaf",
  "fence-order",
  "fence-cycle",
  "anchor",
  "no-boundary",
  "forward-thinking-warm",
  "forward-thinking-append",
  "forward-thinking-leaf",
] as const;
it.each(cases)("preserves exact model bytes for %s and bounds eligible navigation", (kind) =>
  withOpenClawTestState({ label: `compacted-model-${kind}` }, async (state) => {
    const scopeFor = (sessionId: string) => ({
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath: state.statePath("transcript.sqlite"),
    });
    const scope = scopeFor(kind);
    const rewriteTarget = kind === "sibling-rewrite" ? scopeFor("sibling") : scope;
    let rewritePrefix = false;
    const forward = kind.startsWith("forward-thinking");
    const imported = importedCases.some((scenario) => scenario === kind);
    const malformed = kind === "reset-malformed-prefix";
    const seed = (target = scope) =>
      importSqliteSessionRowsBatch([
        {
          ...target,
          entry: { sessionId: target.sessionId, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: target.sessionId });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            const message = (id: string, value: Record<string, unknown>) =>
              add(id, { type: "message", message: value });
            if (kind === "fence-cycle") {
              parentId = "ancestor";
              message("ancestor", { role: "user", content: "Cyclic ancestor", timestamp: 0 });
              message("kept", { role: "user", content: "Keep this question", timestamp: 1 });
              message("answer", {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: "Answer",
                timestamp: 1,
              });
              add("boundary", {
                type: "compaction",
                firstKeptEntryId: "kept",
                summary: "Earlier conversation",
                tokensBefore: 10000,
              });
              message("latest", { role: "user", content: "Continue", timestamp: 2 });
              return;
            }
            if (imported) {
              if (kind === "unindexed-cycle" || kind === "side-cycle") {
                if (kind === "side-cycle") {
                  add("side", {
                    type: "custom",
                    appendMode: "side",
                    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                    data: { afterEntryId: null, resultEntryIds: [] },
                  });
                } else {
                  append({ type: "session_info", name: "Imported", timestamp });
                }
                parentId = "ancestor";
                message("ancestor", { role: "user", content: "Cyclic ancestor", timestamp: 0 });
              }
              if (kind === "cycle") {
                parentId = "kept";
              }
              message("kept", { role: "user", content: "Keep this question", timestamp: 1 });
              if (kind === "opaque-keep") {
                add("metadata", { type: "session_info", name: 42 });
              }
              add("boundary", {
                type: "compaction",
                firstKeptEntryId: parentId,
                summary: "Earlier conversation",
                tokensBefore: 10000,
              });
              if (kind !== "cycle") {
                add("model", { type: "model_change", provider: "openai", modelId: "synthetic" });
                if (kind === "blank-parent") {
                  parentId = "";
                }
                message("latest", { role: "user", content: "Continue", timestamp: 2 });
              }
              return;
            }
            add("thinking", { type: "thinking_level_change", thinkingLevel: "high" });
            for (let turn = 0; turn < 80; turn++) {
              message(`user-${turn}`, {
                role: "user",
                content: `Question ${turn}`,
                timestamp: turn,
              });
              message(`assistant-${turn}`, {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                timestamp: turn,
                content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: {} }],
                providerReplay: {
                  type: "openai-responses-compaction",
                  replayIndex: 0,
                  id: "synthetic-checkpoint",
                },
              });
              if (turn === 79) {
                message("synthetic-result", {
                  role: "toolResult",
                  toolCallId: `call-${turn}`,
                  toolName: "read",
                  timestamp: turn,
                  content: [{ type: "text", text: "Missing result" }],
                  isError: true,
                  details: { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true },
                });
              }
              message(`result-${turn}`, {
                role: "toolResult",
                toolCallId: `call-${turn}`,
                toolName: "read",
                timestamp: turn,
                content: [
                  { type: "text", text: (turn % 2 ? "synthetic\0" : "synthetic").repeat(2048) },
                  { type: "image", data: "a".repeat(256), mimeType: "image/png" },
                ],
                details: { private: "not-model-input" },
              });
              if (kind === "excluded-prefix" && turn < 70) {
                message(`excluded-${turn}`, {
                  role: "user",
                  content: `Excluded ${turn}`,
                  excludeFromContext: true,
                  timestamp: turn,
                });
              }
              if (turn === 1 && (kind === "pending" || kind.endsWith("placed") || rewritePrefix)) {
                message("pending-result", {
                  role: "assistant",
                  provider: "openclaw",
                  model: "automation-result",
                  excludeFromContext: true,
                  openclawModelPlacement: "pending",
                  content: [{ type: "text", text: "Accepted background result" }],
                  timestamp: 1,
                });
              }
              if (turn === 1 && (kind === "restart" || kind === "excluded-prefix")) {
                add("restart", {
                  type: "custom",
                  customType: "openclaw.system-prompt",
                  data: { restart: true },
                });
              }
              if (turn === 2 && kind === "excluded-prefix") {
                message("settled", {
                  role: "assistant",
                  provider: "openclaw",
                  model: "automation-result",
                  excludeFromContext: true,
                  openclawModelPlacement: "pending",
                  content: [{ type: "text", text: "Settled background result" }],
                  timestamp: 2,
                });
                add("settled-placement", {
                  type: "custom",
                  customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                  data: { afterEntryId: parentId, resultEntryIds: ["settled"] },
                });
              }
              if (turn === 1 && kind === "branch") {
                append({
                  type: "message",
                  id: "abandoned",
                  parentId,
                  appendMode: "side",
                  timestamp,
                  message: { role: "user", content: "Abandoned branch", timestamp: 1 },
                });
              }
              if (turn === 77 && (kind === "fence-forward" || kind === "fence-leaf" || forward)) {
                append({
                  type: "message",
                  id: "side-p",
                  parentId: kind === "fence-leaf" ? "leaf-p" : "forward-p",
                  appendMode: "side",
                  timestamp,
                  message: { role: "assistant", content: "Side note", timestamp: 77 },
                });
                message("ordinary-p", { role: "user", content: "Ordinary", timestamp: 77 });
                parentId = "side-p";
              }
              if (turn === 30 && kind === "reset-side-thinking") {
                append({
                  type: "thinking_level_change",
                  id: "side-thinking",
                  parentId: "later-thinking",
                  appendMode: "side",
                  timestamp,
                  thinkingLevel: "low",
                });
                add("later-thinking", { type: "thinking_level_change", thinkingLevel: "medium" });
                parentId = "side-thinking";
              }
              if (malformed && turn === 40) {
                add("malformed", {
                  type: "custom",
                  customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                  data: { afterEntryId: null, resultEntryIds: [] },
                });
              }
              if (turn === 20 && kind === "prior-reset") {
                add("old-reset", { type: "reset", reason: "new", firstKeptEntryId: "old-reset" });
              }
              if (turn === 40 && (kind === "prefix-rewrite" || kind === "unscoped-write")) {
                for (let marker = 0; marker < MODEL_CONTEXT_PAGE_SIZE; marker++) {
                  add(`marker-${marker}`, { type: "label", targetId: "user-0", label: "history" });
                }
              }
              if (turn === 40 && kind === "prior-reset") {
                add("old-compaction", {
                  type: "compaction",
                  firstKeptEntryId: "user-40",
                  summary: "Older summary",
                  tokensBefore: 1000,
                });
              }
            }
            if (kind === "fence-order") {
              append({
                type: "compaction",
                id: "c1",
                parentId: "c2",
                appendMode: "side",
                timestamp,
                summary: "Side summary",
                firstKeptEntryId: "user-70",
                tokensBefore: 10000,
              });
              add("c2", {
                type: "compaction",
                summary: "Later summary",
                firstKeptEntryId: "user-78",
                tokensBefore: 10000,
              });
              parentId = "c1";
              message("after-c1", {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: "After summary",
                timestamp: 99,
              });
            } else if (kind === "reset-order") {
              message("order-user", { role: "user", content: "Kept question", timestamp: 98 });
              append({
                type: "compaction",
                id: "order-compaction",
                parentId: "order-reset",
                appendMode: "side",
                timestamp,
                summary: "Later summary",
                firstKeptEntryId: "order-user",
                tokensBefore: 10000,
              });
              append({
                type: "message",
                id: "order-abandoned",
                parentId: "order-user",
                timestamp,
                message: { role: "user", content: "Abandoned", timestamp: 98 },
              });
              parentId = "order-compaction";
              message("order-reply", {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: "After summary",
                timestamp: 99,
              });
              append({
                type: "reset",
                id: "order-reset",
                parentId: "order-user",
                appendMode: "side",
                timestamp,
                reason: "new",
              });
            } else if (kind !== "no-boundary") {
              add("boundary", {
                type:
                  kind.startsWith("reset") || kind === "fence-reset" || forward
                    ? "reset"
                    : "compaction",
                firstKeptEntryId:
                  kind === "reset-in-place"
                    ? undefined
                    : kind === "prefix-model"
                      ? "boundary"
                      : "user-78",
                summary: "Earlier conversation",
                reason: "new",
                tokensBefore: 10000,
              });
            }
            if (kind.endsWith("placed")) {
              add("placement", {
                type: "custom",
                customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                data: { afterEntryId: parentId, resultEntryIds: ["pending-result"] },
              });
            }
            if (kind === "legacy-artifact-model") {
              message("legacy-result", {
                role: "assistant",
                provider: "openclaw",
                model: "automation-result",
                content: [{ type: "text", text: "A completed local task" }],
                timestamp: 99,
              });
            }
            if (kind === "reset-in-place") {
              message("after-reset", {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: "Reply after reset",
                timestamp: 99,
              });
            }
            message("latest", { role: "user", content: "Continue", timestamp: 100 });
            if (forward) {
              append({
                type: "thinking_level_change",
                id: "forward-p",
                parentId: "result-77",
                appendMode: "side",
                timestamp,
                thinkingLevel: "low",
              });
            }
            if (kind === "forward-thinking-leaf") {
              append({
                type: "leaf",
                id: "append-leaf",
                parentId: "forward-p",
                targetId: "latest",
                appendParentId: "forward-p",
                timestamp,
              });
            }
            if (kind === "fence-forward") {
              append({
                type: "message",
                id: "forward-p",
                parentId: "result-77",
                appendMode: "side",
                timestamp,
                message: { role: "assistant", content: "Forward parent", timestamp: 101 },
              });
            }
            if (kind === "fence-leaf") {
              append({
                type: "leaf",
                id: "leaf-p",
                parentId: "latest",
                targetId: "result-77",
                timestamp,
              });
            }
            if (kind === "fence" || kind === "fence-reset" || kind === "fence-leaf") {
              message("reply", { role: "assistant", content: "Working", timestamp: 101 });
            }
          },
        },
      ]);
    await seed();
    if (kind === "sibling-rewrite") {
      await seed(rewriteTarget);
    }
    if (kind === "missing-facts" || kind === "excluded-prefix" || kind === "stale") {
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          db.prepare(
            kind === "stale"
              ? "UPDATE session_transcript_index_state SET needs_rebuild=1 WHERE session_id=?"
              : "DELETE FROM session_transcript_active_event_facts WHERE session_id=? AND seq=3",
          ).run(kind);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
    }
    const fenced = kind.startsWith("fence");
    const anchor =
      fenced || kind === "anchor"
        ? await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: "latest" })
        : undefined;
    if (fenced || kind === "anchor") {
      assert(anchor);
    }
    const admission =
      fenced && anchor
        ? { ...anchor, role: "user" as const, logicalTurnId: "synthetic-turn" }
        : undefined;
    const omits = forward ? [false, false] : [false, true];
    const requests: CompactedContextWorkerInput["requests"] = omits.map((omit) => ({
      limits: {
        maxBytes: omit ? 24_000 : 100_000,
        maxEvents: kind === "legacy-artifact-model" ? 2 : 100,
        toolResultOverflow: omit ? "omit" : undefined,
      },
      through: kind === "anchor" ? anchor : undefined,
      admission,
    }));
    if (kind === "pending" || kind === "excluded-prefix") {
      requests.push({ mode: "messages" }, { limits: { ...requests[0]!.limits!, maxEvents: 200 } });
    }
    if (kind === "placed" || kind === "prefix-model" || imported) {
      requests.push({ mode: "messages" });
    }
    if (imported) {
      requests.push({
        mode: "seed",
        seed: { maxBytes: 65536, tokenBudget: 8000, beforeAdmittedUser: false },
      });
    }
    if (kind === "unscoped-write" || kind === "snapshot-rewrite" || kind === "sibling-rewrite") {
      requests.push(requests[1]!);
    }
    const read = (request: CompactedContextWorkerInput["requests"][number]) =>
      runWithSessionTranscriptReadFence(request.admission, () => {
        if (request.seed) {
          return readSessionTranscriptContextSeed(scope, request.seed);
        }
        return request.mode === "messages"
          ? readMessages(scope)
          : readSessionTranscriptModelContext(scope, request.through, request.limits);
      });
    const appendStep = (content: string) =>
      appendTranscriptMessage(scope, {
        message: {
          role: "assistant",
          provider: "openai",
          model: "synthetic",
          content,
          timestamp: 102,
        },
      });
    if (kind === "fence") {
      await appendStep("First tool step");
    }
    const fresh = (extra: number) => {
      const limits = requests[0]!.limits!;
      const reference = readSessionTranscriptModelContext(scope, undefined, {
        ...limits,
        maxEvents: 1000 + extra,
      });
      expect(reference.events.length).toBeLessThan(limits.maxEvents);
      return reference;
    };
    if (malformed) {
      const invalid = /resultEntryIds is not a non-empty list of ids/;
      expect(() => read(requests[0]!)).toThrow(invalid);
      for (const request of [requests[0]!, { mode: "fork" as const }]) {
        await expect(readWorker({ scope, requests: [request] })).rejects.toThrow(invalid);
      }
      return;
    }
    const cold = forward ? fresh(0) : undefined;
    const expected = cold ? [cold, cold] : requests.map(read);
    if (kind === "anchor") {
      const request = requests[0]!;
      requests.push(request, { ...request, through: undefined });
    }
    const testFork = kind.startsWith("reset") && kind !== "reset-order";
    if (testFork) {
      requests.push({ mode: "fork" });
    }
    const rewritePinnedTranscript = () => {
      const resolved = resolveSqliteTranscriptScope(rewriteTarget);
      runOpenClawAgentWriteTransaction((database) => {
        const { db } = database;
        const latest = executeSqliteQueryTakeFirstSync(
          db,
          getSessionKysely(db)
            .selectFrom("transcript_events")
            .select(["seq", transcriptEventJsonSql(db).as("event_json")])
            .where("session_id", "=", rewriteTarget.sessionId)
            .orderBy("seq", "desc")
            .limit(1),
        );
        assert(latest);
        const event: unknown = JSON.parse(latest.event_json);
        assert(
          isRecord(event) &&
            event.type === "message" &&
            isRecord(event.message) &&
            event.message.role === "user",
        );
        // Steering metadata changes persisted bytes without rotating the transcript generation.
        const generation = rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
          {
            seq: latest.seq,
            expectedEventJson: latest.event_json,
            event: {
              ...event,
              message: {
                ...event.message,
                __openclaw: { steerTargetRunId: "synthetic-rewrite-run" },
              },
            },
          },
        ]);
        expect(generation).toBeUndefined();
      }, toDatabaseOptions(resolved));
      expected[1] = read(requests[1]!);
      expected[2] = expected[1]!;
    };
    const actual = await readWorker(
      { scope, requests },
      async (index) => {
        if (forward && kind !== "forward-thinking-warm" && index === 0) {
          await appendStep("Reply");
          expected[1] = fresh(1);
        }
        if (kind === "unscoped-write" && index === 0) {
          runOpenClawAgentWriteTransaction(
            ({ db }) => {
              executeSqliteQuerySync(
                db,
                getSessionKysely(db)
                  .updateTable("session_windows")
                  .set({ updated_at: 2 })
                  .where("session_id", "=", scope.sessionId),
              );
            },
            toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
          );
        }
        if (kind === "prefix-rewrite" && index === 0) {
          rewritePrefix = true;
          await seed();
          expected[1] = read(requests[1]!);
        }
        if (kind === "fence" && index === 0) {
          await appendStep("Second tool step");
          expected[1] = read(requests[1]!);
        }
        if (kind === "anchor" && index === 1) {
          await appendTranscriptMessage(scope, {
            eventId: "after-anchor",
            message: { role: "user", content: "Next turn", timestamp: 101 },
          });
          expected.push(...requests.slice(index + 1).map(read));
        }
      },
      kind === "snapshot-rewrite" || kind === "sibling-rewrite"
        ? rewritePinnedTranscript
        : undefined,
    );
    if (testFork) {
      const fork = actual.pop()!;
      const branch = (context: SessionTranscriptModelContext) =>
        new SessionManagerNavigation({ events: context.events }).getBranch();
      const bounded = branch(JSON.parse(fork.json) as SessionTranscriptModelContext);
      const full = branch(readSessionTranscriptModelContext(scope));
      expect(JSON.stringify(buildSessionContext(bounded))).toBe(
        JSON.stringify(buildSessionContext(full)),
      );
      expect(readCacheTtlCheckpoint(bounded)).toEqual(readCacheTtlCheckpoint(full));
      expect(fork.navigationRows).toBeLessThan(20);
    }
    expect(actual.map((result) => result.json)).toEqual(
      expected.map((context) => JSON.stringify(context)),
    );
    if (kind === "legacy-artifact-model") {
      for (const result of actual) {
        const decoded = JSON.parse(result.json) as { events: Array<{ type: string }> };
        expect(decoded.events).toContainEqual(
          expect.objectContaining({
            type: "model_change",
            provider: "openai",
            modelId: "synthetic",
          }),
        );
      }
      expect(actual[1]!.navigationRows).toBe(0);
    }
    if (kind === "placed") {
      expect(actual[2]!.navigationRows).toBeLessThan(20);
    }
    if (kind === "unscoped-write") {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
      expect(actual[1]!.navigationRows).toBeLessThan(20);
      expect(actual[2]!.navigationRows).toBe(0);
    }
    if (kind === "sibling-rewrite") {
      expect(actual[0]!.navigationRows).toBeGreaterThan(0);
      expect(actual[1]!.navigationRows).toBe(0);
      expect(actual[2]!.navigationRows).toBe(0);
    }
    if (kind === "snapshot-rewrite") {
      expect(actual[0]!.json).not.toContain("synthetic-rewrite-run");
      expect(actual[1]!.json).toContain("synthetic-rewrite-run");
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
      expect(actual[2]!.navigationRows).toBe(0);
    }
    if (kind === "forward-thinking-warm") {
      expect(actual[1]!.navigationRows).toBe(0);
    }
    if (forward && kind !== "forward-thinking-warm") {
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
      expect(actual[1]!.navigationRows).toBeLessThanOrEqual(2);
    }
    if (kind === "compaction" || kind === "prefix-rewrite") {
      expect(actual[0]!.temporaryActiveGroupSorts).toBe(0);
    }
    if (kind === "compaction") {
      expect(actual[0]!.dependencyChecks).toBe(0);
    }
    if (kind === "pending") {
      expect(actual[0]!.json).toContain("Accepted background result");
      expect(actual[0]!.dependencyChecks).toBe(1);
      expect(actual[2]!.dependencyChecks).toBe(1);
      expect(actual[3]!.dependencyChecks).toBe(1);
      expect(actual[3]!.json).toContain("Accepted background result");
    }
    if (kind === "excluded-prefix") {
      expect(actual[0]!.dependencyChecks).toBeGreaterThan(0);
      expect(actual[2]!.dependencyChecks).toBe(0);
      expect(actual[3]!.dependencyChecks).toBe(0);
    }
    if (kind === "prefix-rewrite") {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
    }
    if (kind === "reset-order") {
      expect(actual[0]!.json).toContain("Kept question");
    }
    if (
      kind === "fence-forward" ||
      kind === "fence-leaf" ||
      kind === "fence-order" ||
      kind === "reset-order"
    ) {
      expect(actual[0]!.navigationRows).toBeGreaterThan(200);
    }
    if (
      [
        "compaction",
        "reset",
        "reset-in-place",
        "reset-placed",
        "reset-side-thinking",
        "prefix-model",
        "fence",
        "fence-reset",
        "anchor",
        "branch",
        "prior-reset",
        "pending",
        "placed",
        "restart",
        "missing-facts",
        "excluded-prefix",
      ].includes(kind)
    ) {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[0]!.rows).toBeLessThan(60);
      expect(actual[1]!.navigationRows).toBe(0);
    }
    if (kind === "anchor") {
      const appended = expect.objectContaining({ id: "after-anchor" });
      expect(expected[2]).toMatchObject({ events: expect.not.arrayContaining([appended]) });
      expect(expected[3]).toMatchObject({ events: expect.arrayContaining([appended]) });
      expect(actual[3]!.navigationRows).toBeLessThan(20);
    }
  }),
);

it.each([
  "checkpoint",
  "cyclic-ancestor",
  "page",
  "before-compaction",
  "reset",
  "reuse",
  "gap",
  "swapped",
  "forward",
  "prefix-forward",
] as const)("matches the canonical completed-turn read: %s", (kind) =>
  withOpenClawTestState({ label: `compacted-cache-${kind}` }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "cache-anchor",
      sessionKey: "agent:main:cache-anchor",
      storePath: state.statePath("transcript.sqlite"),
    };
    const cyclic = kind === "cyclic-ancestor";
    const withMiddle = kind === "gap" || kind === "forward" || kind === "swapped";
    const history = cyclic ? 1 : kind === "checkpoint" ? 4096 : MODEL_CONTEXT_PAGE_SIZE - 6;
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          const add = (id: string, event: Record<string, unknown>) => {
            append({ id, parentId, timestamp, ...event });
            parentId = id;
          };
          if (cyclic) {
            parentId = "ancestor";
          }
          for (let i = 0; i < history; i++) {
            add(cyclic ? "ancestor" : `old-${i}`, {
              type: "message",
              message: { role: "user", content: "Old", timestamp: i },
            });
          }
          add("question", {
            type: "message",
            message: { role: "user", content: "Continue", timestamp: 5000 },
          });
          if (withMiddle) {
            add("middle", {
              type: "message",
              message: { role: "user", content: "Keep", timestamp: 5000 },
            });
          }
          add("boundary", {
            type: "compaction",
            firstKeptEntryId: "question",
            summary: "Earlier turns",
            tokensBefore: 10000,
          });
          const reply = {
            type: "message",
            message: {
              role: "assistant",
              provider: "openai",
              model: "synthetic",
              content: [{ type: "text", text: "Answer" }],
              timestamp: 5001,
            },
          };
          add("reply", reply);
          add("checkpoint", {
            type: "custom",
            customType: "openclaw.cache-ttl",
            data: { timestamp: 5002 },
          });
          if (kind === "page" || kind === "prefix-forward") {
            add("marker", { type: "label", targetId: "reply", label: "saved" });
            add("next", {
              type: "message",
              message: { role: "user", content: "Next", timestamp: 5003 },
            });
            add("answer", reply);
          }
          if (kind === "reset" || kind === "reuse") {
            add("reset", { type: "reset", reason: "new", firstKeptEntryId: "reset" });
            if (kind === "reuse") {
              add("later", {
                type: "compaction",
                firstKeptEntryId: "later",
                summary: "After reset",
                tokensBefore: 100,
              });
            }
          }
        },
      },
    ]);
    if (kind === "reuse") {
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          createTranscriptEventInserter(
            db,
            scope.sessionId,
          )({
            seq: history + 10,
            createdAt: 5004,
            eventJson: JSON.stringify({
              type: "message",
              id: "reply",
              parentId: "later",
              timestamp,
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: [{ type: "text", text: "After reset" }],
                timestamp: 5004,
              },
            }),
          });
          reconcileSessionTranscriptIndexInTransaction(db, scope.sessionId);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
      expect(loadTranscriptEventsSync(scope).slice(-5)).toMatchObject([
        { id: "reply" },
        { id: "checkpoint" },
        { id: "reset" },
        { id: "later" },
        { id: "reply" },
      ]);
    }
    const entryId = kind === "before-compaction" ? "question" : "reply";
    const through = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId });
    assert(through);
    const limits = {
      maxBytes: 8_388_608,
      maxEvents: 20_000,
      toolResultOverflow: "omit",
    } as const;
    const prefixForward = kind === "prefix-forward";
    const damaged = withMiddle || prefixForward;
    if (damaged) {
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          if (kind === "swapped") {
            const move = db.prepare(
              "UPDATE session_transcript_active_events SET active_position=active_position+? WHERE session_id=? AND event_seq=?",
            );
            const question = through.rawSeq - 3;
            const middle = through.rawSeq - 2;
            move.run(MODEL_CONTEXT_PAGE_SIZE, scope.sessionId, question);
            move.run(-1, scope.sessionId, middle);
            move.run(1 - MODEL_CONTEXT_PAGE_SIZE, scope.sessionId, question);
            return;
          }
          db.prepare(
            "DELETE FROM session_transcript_active_events WHERE session_id=? AND event_seq=?",
          ).run(scope.sessionId, through.rawSeq - (prefixForward ? 3 : 2));
          if (kind !== "gap") {
            db.prepare(
              "UPDATE session_transcript_active_events SET active_position=active_position-? WHERE session_id=? AND event_seq=?",
            ).run(prefixForward ? 6 : 3, scope.sessionId, through.rawSeq + (prefixForward ? 3 : 1));
          }
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
    }
    using navigation = vi.spyOn(pages, "readModelContextNavigationPages");
    const canonical = readSessionTranscriptModelContext(scope, through, limits);
    if (cyclic) {
      expect(canonical.events).toEqual([{ ...header, id: scope.sessionId }]);
    }
    const total = history + (kind === "before-compaction" ? 2 : withMiddle ? 5 : 4);
    expect(navigation.mock.calls[0]![0].readCompacted).toBeUndefined();
    expect(navigation.mock.results[0]!.value.rows.size).toBe(total);
    const request = { through, limits };
    const requests: CompactedContextWorkerInput["requests"] = [request, request];
    const expected = [canonical, canonical];
    if (kind === "page") {
      const next = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: "next" });
      assert(next);
      expect(Math.floor(next.rawSeq / MODEL_CONTEXT_PAGE_SIZE)).toBeGreaterThan(
        Math.floor(through.rawSeq / MODEL_CONTEXT_PAGE_SIZE),
      );
      requests.push({ limits });
    }
    const actual = await readWorker({ scope, requests }, async (index) => {
      if (kind === "page" && index === 1) {
        await appendTranscriptMessage(scope, {
          eventId: "after",
          message: { role: "user", content: "Later", timestamp: 5004 },
        });
        expected.push(readSessionTranscriptModelContext(scope, undefined, limits));
      }
    });
    expect(actual.map((row) => row.json)).toEqual(expected.map((value) => JSON.stringify(value)));
    expect(actual[1]!.navigationRows).toBe(0);
    // A reset after the anchor does not apply to the anchored read.
    if (["checkpoint", "page", "reset", "reuse"].includes(kind)) {
      expect(actual[0]!.navigationRows).toBe(3);
      expect(actual[0]!.dependencyChecks).toBe(0);
      if (kind === "page") {
        expect(actual[2]!.navigationRows).toBe(8);
        expect(expected[2]!.events.at(-1)).toMatchObject({ id: "after" });
      }
    } else {
      const boundaryProbe = damaged || cyclic ? 1 : 0;
      expect(actual[0]!.navigationRows).toBe(total + boundaryProbe);
    }
  }),
);

it("reuses unchanged navigation for a database opened after a standalone worker starts", () =>
  withOpenClawTestState({ label: "context-standalone" }, async (state) => {
    const target = (agentId: string) => ({
      agentId,
      sessionId: agentId,
      sessionKey: `agent:${agentId}:standalone`,
      storePath: state.statePath(agentId, "transcript.sqlite"),
    });
    const scope = target("main");
    const late = target("late");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const limits = { maxEvents: 10, maxBytes: 4096 };
    const request = { scope: late, limits };
    const [, first, repeated, changed] = await readWorker(
      { scope, standalone: true, requests: [{ limits }, request, request, request] },
      async (index) => {
        if (index === 0) {
          await upsertSessionEntryCore(late, { sessionId: late.sessionId, updatedAt: 1 });
        }
        if (index === 0 || index === 2) {
          await appendTranscriptMessage(late, {
            message: { role: "user", content: `message-${index}`, timestamp: index + 1 },
          });
        }
      },
    );
    expect(first!.json).toContain("message-0");
    expect(repeated!.json).toBe(first!.json);
    expect(repeated!.navigationRows).toBe(0);
    expect(changed!.navigationRows).toBeGreaterThan(0);
    expect(changed!.json).toContain("message-2");
  }));

it("keeps discarded-prefix projected costs when there is no semantic boundary", () =>
  withOpenClawTestState({ label: "compacted-cost-counterexample" }, async (state) => {
    const outputs: string[] = [];
    for (const size of [2000, 10000]) {
      const scope = {
        agentId: "main",
        sessionId: `cost-${size}`,
        sessionKey: `agent:main:cost-${size}`,
        storePath: state.statePath("cost.sqlite"),
      };
      await importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: scope.sessionId, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: "same-header" });
            let parentId: string | null = null;
            let seq = 0;
            for (let turn = 0; turn < 20; turn++) {
              for (const message of [
                { role: "user", content: `question ${turn}`, timestamp: 1 },
                {
                  role: "assistant",
                  content: [{ type: "toolCall", id: `call${turn}`, name: "read", arguments: {} }],
                  provider: "openai",
                  model: "synthetic",
                  stopReason: "toolUse",
                  timestamp: 1,
                },
                {
                  role: "toolResult",
                  toolCallId: `call${turn}`,
                  toolName: "read",
                  content: [{ type: "text", text: "x".repeat(turn === 0 ? size : 5000) + "\0" }],
                  details: { private: "x".repeat(turn === 0 ? 20000 - size : 100) },
                  isError: false,
                  timestamp: 1,
                },
              ]) {
                const id = `e${++seq}`;
                append({ type: "message", id, parentId, timestamp, message });
                parentId = id;
              }
            }
          },
        },
      ]);
      const request = { limits: { maxBytes: 12127, maxEvents: 10000 } };
      const small = { limits: { ...request.limits, maxEvents: 6 } };
      const [cold, warm, actual] = await readWorker({ scope, requests: [small, small, request] });
      expect(cold!.json).toBe(
        JSON.stringify(readSessionTranscriptModelContext(scope, undefined, small.limits)),
      );
      expect(warm!.json).toBe(cold!.json);
      expect(warm!.navigationRows).toBe(0);
      expect(actual!.json).toBe(
        JSON.stringify(readSessionTranscriptModelContext(scope, undefined, request.limits)),
      );
      const events = (JSON.parse(actual!.json) as { events: Array<{ id: string }> }).events;
      expect(events.some((event) => event.id === "e3")).toBe(false);
      outputs.push(events.map((event) => event.id).join(","));
    }
    expect(outputs).toEqual(["same-header,e58,e59,e60", "same-header,e55,e56,e57,e58,e59,e60"]);
  }));

it("skips compacted history for messages and admitted-key seed reads while preserving unbounded model context", () =>
  withOpenClawTestState({ label: "compacted-unbounded-readers" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "unbounded-compacted",
      sessionKey: "agent:main:unbounded-compacted",
      storePath: state.statePath("transcript.sqlite"),
    };
    const other = { ...scope, sessionId: "other", sessionKey: "agent:main:other" };
    await importSqliteSessionRowsBatch(
      [scope, other].map((target) => ({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        storePath: target.storePath,
        entry: { sessionId: target.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: target.sessionId });
          let parentId: string | null = null;
          const add = (id: string, event: Record<string, unknown>) => {
            append({ id, parentId, timestamp, ...event });
            parentId = id;
          };
          for (let turn = 0; turn < 80; turn++) {
            add(`thinking-${turn}`, {
              type: "thinking_level_change",
              thinkingLevel: turn % 2 ? "high" : "low",
            });
            add(`user-${turn}`, {
              type: "message",
              message: {
                role: "user",
                content: `Question ${turn}`,
                idempotencyKey: `key-${turn}`,
                timestamp: turn,
              },
            });
            add(`assistant-${turn}`, {
              type: "message",
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: [{ type: "text", text: `Answer ${turn}` }],
                timestamp: turn,
              },
            });
          }
          add("compaction", {
            type: "compaction",
            summary: "Compacted earlier turns",
            firstKeptEntryId: "user-79",
            tokensBefore: 1000,
          });
          add("restart", {
            type: "custom",
            customType: "openclaw.system-prompt",
            data: { restart: true },
          });
          add("user-admitted", {
            type: "message",
            message: {
              role: "user",
              content: `Current turn for ${target.sessionId}`,
              idempotencyKey: "admitted-current",
              timestamp: 80,
            },
          });
          add("assistant-tail", {
            type: "message",
            message: {
              role: "assistant",
              provider: "openai",
              model: "synthetic",
              content: [{ type: "text", text: "Tail reply" }],
              timestamp: 81,
            },
          });
        },
      })),
    );
    const seedRequest = {
      maxBytes: 64 * 1024,
      tokenBudget: 8000,
      admittedKey: "admitted-current",
      beforeAdmittedUser: true,
    };
    const expected = JSON.stringify(readMessages(scope));
    const expectedSeed = JSON.stringify(readSessionTranscriptContextSeed(scope, seedRequest));
    const expectedFull = JSON.stringify(readSessionTranscriptModelContext(scope));
    let expectedUpdated: string | undefined;
    const limits = { maxBytes: 64 * 1024, maxEvents: 32 };
    const [
      unbounded,
      cold,
      otherCold,
      messages,
      seed,
      otherWarm,
      updated,
      repeated,
      compacted,
      warm,
      unchanged,
      bounded,
      wider,
      fork,
    ] = await readWorker(
      {
        scope,
        requests: [
          { mode: "model-context" },
          { mode: "messages" },
          { mode: "messages", scope: other },
          { mode: "messages" },
          { mode: "seed", seed: seedRequest },
          { mode: "messages", scope: other },
          { mode: "messages" },
          { mode: "messages" },
          { mode: "messages" },
          { mode: "messages" },
          { mode: "messages", scope: other },
          { scope: other, limits },
          { scope: other, limits: { ...limits, maxEvents: 128 } },
          { scope: other, mode: "fork" },
        ],
      },
      async (index) => {
        if (index === 5) {
          await appendTranscriptMessage(scope, {
            eventId: "follow-up",
            message: { role: "user", content: "Follow-up", timestamp: 82 },
          });
          await waitForSessionTranscriptProjection(scope);
          expectedUpdated = JSON.stringify(readMessages(scope));
        }
        if (index === 7) {
          await appendTranscriptEvent(scope, {
            type: "compaction",
            id: "second-compaction",
            parentId: "follow-up",
            timestamp,
            summary: "Updated summary",
            firstKeptEntryId: "user-admitted",
            tokensBefore: 1100,
          });
          await waitForSessionTranscriptProjection(scope);
        }
      },
    );
    expect(unbounded!.json).toBe(expectedFull);
    expect(cold!.json).toBe(expected);
    expect(messages!.json).toBe(expected);
    expect(seed!.json).toBe(expectedSeed);
    expect(otherCold!.json).toBe(JSON.stringify(readMessages(other)));
    expect(otherWarm!.json).toBe(otherCold!.json);
    expect(otherCold!.json).toContain("Current turn for other");
    expect(messages!.json).toContain(`Current turn for ${scope.sessionId}`);
    expect(updated!.json).toBe(expectedUpdated);
    expect(updated!.json).toContain("Follow-up");
    expect(repeated!.json).toBe(expectedUpdated);
    expect(repeated!.rows).toBeLessThan(30);
    expect(compacted!.json).toBe(JSON.stringify(readMessages(scope)));
    expect(compacted!.json).toContain("Updated summary");
    expect(compacted!.rows).toBeGreaterThan(80);
    expect(warm!.json).toBe(compacted!.json);
    expect(warm!.rows).toBeLessThan(30);
    expect(unchanged!.json).toBe(otherCold!.json);
    const expectedModel = JSON.stringify(
      readSessionTranscriptModelContext(other, undefined, limits),
    );
    expect(bounded!.json).toBe(expectedModel);
    expect(wider!.json).toBe(expectedModel);
    const replayed = (json: string) => buildSessionContext(JSON.parse(json).events).messages;
    expect(replayed(fork!.json)).toEqual(replayed(expectedModel));
    expect(fork!.navigationRows).toBeLessThan(20);
    expect(bounded!.rows).toBeLessThan(30);
    expect(wider!.rows).toBeLessThan(30);
    expect(cold!.rows).toBeGreaterThan(80);
    expect(otherCold!.rows).toBeGreaterThan(80);
    expect(otherWarm!.rows).toBeLessThan(30);
    expect(updated!.rows).toBeLessThan(30);
    expect(unbounded!.navigationRows).toBeGreaterThan(150);
    expect(messages!.navigationRows).toBeLessThan(20);
    expect(seed!.navigationRows).toBeLessThan(20);
    expect(messages!.rows).toBeLessThan(30);
    expect(seed!.rows).toBeLessThan(30);
    expect(seed!.admittedKeyQueries).toBeGreaterThan(0);
    expect(seed!.unboundedAdmittedKeyQueries).toBe(0);
  }));

it.each([
  { name: "a reply 200 notices before", notices: 200, hasReply: true, maxRows: 400 },
  { name: "1000 notices before", notices: 1000, maxRows: 1400 },
  { name: "1000 notices after", notices: 1000, resetFirst: true, maxRows: 1400 },
])("limits the model lookup around a reset: $name", (scenario) =>
  withOpenClawTestState({ label: "reset-notices" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "reset-notices",
      sessionKey: "agent:main:reset-notices",
      storePath: state.statePath("transcript.sqlite"),
    };
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          const add = (id: string, event: Record<string, unknown>) => {
            append({ id, parentId, timestamp, ...event });
            parentId = id;
          };
          const message = (id: string, value: Record<string, unknown>) =>
            add(id, { type: "message", message: { timestamp: 1, content: "Synthetic", ...value } });
          if (scenario.hasReply) {
            for (let index = 0; index < 1000; index++) {
              message(`old-${index}`, { role: "user" });
            }
            message("reply", { role: "assistant", provider: "openai", model: "latest" });
          }
          const reset = () => add("reset", { type: "reset", reason: "new" });
          if (scenario.resetFirst) {
            message("question", { role: "user" });
            reset();
          }
          for (let index = 0; index < scenario.notices; index++) {
            const model = "delivery-mirror";
            message(`notice-${index}`, { role: "assistant", provider: "openclaw", model });
          }
          if (!scenario.resetFirst) {
            reset();
          }
        },
      },
    ]);
    const limits = { maxBytes: 65_536, maxEvents: 64 };
    const actual = await readWorker({ scope, requests: [{ limits }, { mode: "fork" }] });
    const context = (json: string) => buildSessionContext(JSON.parse(json).events);
    const full = JSON.stringify(readSessionTranscriptModelContext(scope, undefined, limits));
    expect(actual[0]!.json).toBe(full);
    const unlimited = JSON.stringify(readSessionTranscriptModelContext(scope));
    expect(context(actual[1]!.json)).toEqual(context(unlimited));
    for (const { navigationRows } of actual) {
      expect(navigationRows).toBeLessThan(scenario.maxRows);
    }
  }),
);

it.each(["compaction", "reset"])("skips old history until the first reply after %s", (boundary) =>
  withOpenClawTestState({ label: `${boundary}-before-reply` }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "before-reply",
      sessionKey: "agent:main:before-reply",
      storePath: state.statePath("transcript.sqlite"),
    };
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          const add = (id: string, event: Record<string, unknown>) => {
            append({ id, parentId, timestamp, ...event });
            parentId = id;
          };
          const message = (id: string, value: Record<string, unknown>) =>
            add(id, { type: "message", message: { timestamp: 1, ...value } });
          const compact = (id: string, firstKeptEntryId: string) =>
            add(id, { type: "compaction", summary: id, firstKeptEntryId, tokensBefore: 1000 });
          const source = { role: "assistant", provider: "openai" };
          add("thinking", { type: "thinking_level_change", thinkingLevel: "high" });
          for (let turn = 0; turn < 80; turn++) {
            message(`user-${turn}`, { role: "user", content: `Question ${turn}` });
            message(`assistant-${turn}`, { ...source, model: "earlier", content: "Answer" });
          }
          message("kept-user", { role: "user", content: "Read the file" });
          message("kept-call", {
            ...source,
            model: "latest",
            content: [{ type: "toolCall", id: "kept", name: "read", arguments: {} }],
          });
          message("kept-result", {
            role: "toolResult",
            toolCallId: "kept",
            toolName: "read",
            content: [{ type: "text", text: "Kept output" }],
          });
          compact("first-compaction", "kept-user");
          message("parallel-calls", {
            ...source,
            model: "latest",
            content: ["a", "b"].map((id) => ({
              type: "toolCall",
              id,
              name: "read",
              arguments: {},
            })),
          });
          for (const toolCallId of ["a", "b"]) {
            message(`result-${toolCallId}`, {
              role: "toolResult",
              toolCallId,
              toolName: "read",
              content: [{ type: "text", text: "Output" }],
            });
          }
          message("mirror", {
            role: "assistant",
            provider: "openclaw",
            model: "delivery-mirror",
            content: "Done",
          });
          if (boundary === "reset") {
            add("reset", { type: "reset", reason: "new" });
            message("notice", {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              content: "New session",
            });
          } else {
            compact("second-compaction", "second-compaction");
          }
          add("wake", { type: "custom_message", customType: "wake", content: "Wake" });
        },
      },
    ]);
    const through = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: "mirror" });
    assert(through);
    const limits = { maxBytes: 65_536, maxEvents: 64 };
    const requests: CompactedContextWorkerInput["requests"] = [
      { limits },
      { mode: "fork" },
      { mode: "fork", through },
      { through, limits },
      { mode: "messages" },
    ];
    const actual = await readWorker({ scope, requests });
    const replay = (json: string) => {
      const { events } = JSON.parse(json);
      const messages = events.filter((event: { type: string }) => event.type === "message");
      const reply = messages.findLastIndex(
        (event: { message: { model?: string } }) => event.message.model === "latest",
      );
      return {
        context: buildSessionContext(events),
        tail: messages.slice(reply).map((event: { id: string }) => event.id),
      };
    };
    const full = (request: (typeof requests)[number]) =>
      JSON.stringify(readSessionTranscriptModelContext(scope, request.through, request.limits));
    expect(actual[0]!.json).toBe(full(requests[0]!));
    expect(replay(actual[1]!.json)).toEqual(replay(full(requests[1]!)));
    expect(replay(actual[1]!.json)).toMatchObject({
      context: { thinkingLevel: "high", model: { provider: "openai", modelId: "latest" } },
      tail: [
        "parallel-calls",
        "result-a",
        "result-b",
        "mirror",
        ...(boundary === "reset" ? ["notice"] : []),
      ],
    });
    expect(replay(actual[2]!.json)).toEqual(replay(full(requests[2]!)));
    expect(actual[2]!.json).toContain("Kept output");
    expect(actual[3]!.json).toBe(full(requests[3]!));
    expect(actual[4]!.json).toBe(JSON.stringify(readMessages(scope)));
    for (const result of actual) {
      expect(result.navigationRows).toBeLessThan(20);
    }
  }),
);

it("does not carry a used background result as pending into a fork", () =>
  withOpenClawTestState({ label: "compacted-used-result" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "used-result",
      sessionKey: "agent:main:used-result",
      storePath: state.statePath("transcript.sqlite"),
    };
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          const add = (id: string, event: Record<string, unknown>) => {
            append({ id, parentId, timestamp, ...event });
            parentId = id;
          };
          const message = (id: string, value: Record<string, unknown>) =>
            add(id, { type: "message", message: { role: "assistant", timestamp: 1, ...value } });
          message("question", { role: "user", content: "Question" });
          message("reply", { provider: "openai", model: "latest", content: "Answer" });
          add("thinking", { type: "thinking_level_change", thinkingLevel: "high" });
          message("result", {
            provider: "openclaw",
            model: "automation-result",
            content: [{ type: "text", text: "Used result" }],
            excludeFromContext: true,
            openclawModelPlacement: "pending",
          });
          add("placement", {
            type: "custom",
            customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
            data: { afterEntryId: "reply", resultEntryIds: ["result"] },
          });
          add("compaction", {
            type: "compaction",
            summary: "Summary",
            firstKeptEntryId: "compaction",
            tokensBefore: 1000,
          });
        },
      },
    ]);
    const [actual] = await readWorker({ scope, requests: [{ mode: "fork" }] });
    const { events } = JSON.parse(actual!.json);
    const ids = events.map((event: { id: string }) => event.id);
    expect(ids).toEqual([...new Set(ids)]);
    expect(ids).toContain("result");
    expect(collectSessionPendingBackgroundResultRequests(events)).toEqual([]);
    expect(actual!.json).not.toContain("Used result");
    expect(buildSessionContext(events).thinkingLevel).toBe("high");
  }));

it("keeps the inference source when a delivery mirror displaces the reply from the page", () =>
  withOpenClawTestState({ label: "mirror-model-source" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "page-model",
      sessionKey: "agent:main:page-model",
      storePath: state.statePath("transcript.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const appendReply = (provider: string, model: string, time: number) =>
      appendTranscriptMessage(scope, {
        message: { role: "assistant", provider, model, timestamp: time, content: "Reply" },
      });
    await appendReply("openai", "model-a", 1);
    const request = { limits: { maxEvents: 2, maxBytes: 4096 } };
    const [, appended] = await readWorker(
      { scope, requests: [request, request] },
      async (index) => {
        if (index === 0) {
          await appendReply("openclaw", "delivery-mirror", 2);
          await appendTranscriptMessage(scope, {
            message: { role: "user", content: "Next", timestamp: 3 },
          });
        }
      },
    );
    const [cold, repeated] = await readWorker({ scope, requests: [request, request] });
    expect(cold!.json).toContain('"modelId":"model-a"');
    expect(repeated!.navigationRows).toBe(0);
    expect(appended!.navigationRows).toBeLessThanOrEqual(2);
    expect.soft(appended!.json).toBe(cold!.json);
    expect(repeated!.json).toBe(cold!.json);
  }));

it("reuses verified pre-compaction prefix across appends, connection reopens, and metadata edits while invalidating on structural prefix changes", () =>
  withOpenClawTestState({ label: "verified-prefix-append-and-invalidation" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "shared-session-id",
      sessionKey: "agent:main:shared-session-id",
      storePath: state.statePath("agent-a.sqlite"),
    };
    const otherAgent = {
      agentId: "other",
      sessionId: "shared-session-id",
      sessionKey: "agent:other:shared-session-id",
      storePath: state.statePath("agent-b.sqlite"),
    };
    const seedCompacted = async (
      target: typeof scope,
      thinkingLevel: "low" | "high",
      pendingBeforeCompaction = false,
    ) => {
      await importSqliteSessionRowsBatch([
        {
          ...target,
          entry: { sessionId: target.sessionId, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: target.sessionId });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            add("u-0", {
              type: "message",
              message: { role: "user", content: "Pre question 0", timestamp: 1 },
            });
            add("a-0", {
              type: "message",
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: [{ type: "text", text: "Pre answer 0" }],
                timestamp: 2,
              },
            });
            // Non-message custom row forces dependency_navigation_json check on prefix scan.
            add("pre-note", { type: "custom", customType: "synthetic-note", data: { ok: true } });
            if (pendingBeforeCompaction) {
              add("pending-bg", {
                type: "message",
                message: {
                  role: "assistant",
                  provider: "openclaw",
                  model: "automation-result",
                  content: [{ type: "text", text: "Pending background result" }],
                  excludeFromContext: true,
                  openclawModelPlacement: "pending",
                  timestamp: 3,
                },
              });
            }
            add("thinking-pre", { type: "thinking_level_change", thinkingLevel });
            add("compaction", {
              type: "compaction",
              summary: `Summary (${thinkingLevel})`,
              firstKeptEntryId: "compaction",
              tokensBefore: 1000,
            });
            add("u-post-0", {
              type: "message",
              message: { role: "user", content: "Post question 0", timestamp: 10 },
            });
            add("a-post-0", {
              type: "message",
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: [{ type: "text", text: "Post answer 0" }],
                timestamp: 11,
              },
            });
          },
        },
      ]);
    };

    await seedCompacted(scope, "high");
    await seedCompacted(otherAgent, "low");

    const limits = { maxBytes: 128 * 1024, maxEvents: 128 };
    const freshModel = (target: typeof scope) =>
      JSON.stringify(readSessionTranscriptModelContext(target, undefined, limits));
    const freshMessages = (target: typeof scope) => JSON.stringify(readMessages(target));

    // 1. Multiple appends + connection close/reopen + metadata edit before compaction +
    //    post-compaction thinking-level change & rewind + two agents with same sessionId.
    const expectedAfter: string[] = [];
    const results = await readWorker(
      {
        scope,
        requests: [
          { mode: "messages" }, // 0: cold
          { mode: "messages" }, // 1: after append 1
          { mode: "messages" }, // 2: after append 2
          { mode: "messages", closeBefore: true }, // 3: after idle close + reopen + append 3
          { mode: "messages" }, // 4: after metadata edit before compaction (generation unchanged)
          { limits }, // 5: after post-compaction thinking change (model context)
          { limits }, // 6: after rewind removing post-compaction thinking change (old "high" returns!)
          { limits, scope: otherAgent }, // 7: other agent with same sessionId ("low", no collision!)
        ],
      },
      async (index) => {
        if (index === 0) {
          await appendTranscriptMessage(scope, {
            message: { role: "user", content: "Post question 1", timestamp: 12 },
          });
          await appendTranscriptMessage(scope, {
            message: {
              role: "assistant",
              provider: "openai",
              model: "synthetic",
              content: [{ type: "text", text: "Post answer 1" }],
              timestamp: 13,
            },
          });
          expectedAfter[1] = freshMessages(scope);
        } else if (index === 1) {
          await appendTranscriptMessage(scope, {
            message: { role: "user", content: "Post question 2", timestamp: 14 },
          });
          expectedAfter[2] = freshMessages(scope);
        } else if (index === 2) {
          await appendTranscriptMessage(scope, {
            message: { role: "user", content: "Post question 3", timestamp: 15 },
          });
          expectedAfter[3] = freshMessages(scope);
        } else if (index === 3) {
          // Metadata-only edit on u-0 before compaction (keeps generation, clears facts row).
          const resolved = resolveSqliteTranscriptScope(scope);
          runOpenClawAgentWriteTransaction((database) => {
            const row = executeSqliteQueryTakeFirstSync(
              database.db,
              getSessionKysely(database.db)
                .selectFrom("transcript_events")
                .select(["seq", transcriptEventJsonSql(database.db).as("event_json")])
                .where("session_id", "=", resolved.sessionId)
                .where("seq", "=", 1),
            );
            assert(row && typeof row.event_json === "string");
            const parsed = JSON.parse(row.event_json) as Record<string, unknown>;
            assert(parsed.id === "u-0");
            const afterEvent = {
              ...parsed,
              message: {
                ...(parsed.message as Record<string, unknown>),
                __openclaw: { steerTargetRunId: "run-meta-edit" },
              },
            };
            rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
              {
                seq: row.seq,
                expectedEventJson: row.event_json,
                event: afterEvent,
              },
            ]);
          }, toDatabaseOptions(resolved));
          expectedAfter[4] = freshMessages(scope);
        } else if (index === 4) {
          await appendTranscriptMessage(scope, {
            eventId: "u-post-thinking",
            message: { role: "user", content: "Before thinking change", timestamp: 16 },
          });
          await appendTranscriptEvent(scope, {
            type: "thinking_level_change",
            id: "thinking-post",
            thinkingLevel: "low",
            timestamp,
          });
          await appendTranscriptMessage(scope, {
            eventId: "a-post-thinking",
            message: {
              role: "assistant",
              provider: "openai",
              model: "synthetic",
              content: [{ type: "text", text: "After thinking change" }],
              timestamp: 17,
            },
          });
          expectedAfter[5] = freshModel(scope);
        } else if (index === 5) {
          const rewound = await mutateSqliteSessionAtMessage(
            {
              agentId: scope.agentId,
              sessionKey: scope.sessionKey,
              storePath: scope.storePath,
              entryId: "u-post-thinking",
            },
            "rewind",
          );
          expect(rewound.status).toBe("created");
          expectedAfter[6] = freshModel(scope);
        } else if (index === 6) {
          expectedAfter[7] = freshModel(otherAgent);
        }
      },
    );

    expect(results[0]!.dependencyChecks).toBeGreaterThan(0);
    expect(results[1]!.dependencyChecks).toBe(0);
    expect(results[1]!.json).toBe(expectedAfter[1]);
    expect(results[2]!.dependencyChecks).toBe(0);
    expect(results[2]!.json).toBe(expectedAfter[2]);
    expect(results[3]!.dependencyChecks).toBe(0);
    expect(results[3]!.json).toBe(expectedAfter[3]);
    expect(results[4]!.dependencyChecks).toBe(0);
    expect(results[4]!.json).toBe(expectedAfter[4]);
    expect(buildSessionContext(JSON.parse(results[5]!.json).events).thinkingLevel).toBe("low");
    expect(results[5]!.json).toBe(expectedAfter[5]);
    expect(buildSessionContext(JSON.parse(results[6]!.json).events).thinkingLevel).toBe("high");
    expect(results[6]!.json).toBe(expectedAfter[6]);
    expect(buildSessionContext(JSON.parse(results[7]!.json).events).thinkingLevel).toBe("low");
    expect(results[7]!.json).toBe(expectedAfter[7]);

    // 2. Real rewrite before compaction, second compaction, rewind before compaction, and branch switch.
    const expectedInvalidation: string[] = [];
    const inv = await readWorker(
      {
        scope,
        requests: [
          { mode: "messages" }, // 0: cold
          { mode: "messages" }, // 1: after real rewrite before compaction (generation rotated)
          { mode: "messages" }, // 2: after second compaction (pivot/start changed)
          { mode: "messages" }, // 3: after rewind before compaction (branch changed)
          { mode: "messages" }, // 4: after switch back to previous branch
        ],
      },
      async (index) => {
        if (index === 0) {
          const resolved = resolveSqliteTranscriptScope(scope);
          runOpenClawAgentWriteTransaction((database) => {
            const row = executeSqliteQueryTakeFirstSync(
              database.db,
              getSessionKysely(database.db)
                .selectFrom("transcript_events")
                .select(["seq", transcriptEventJsonSql(database.db).as("event_json")])
                .where("session_id", "=", resolved.sessionId)
                .where("seq", "=", 1),
            );
            assert(row && typeof row.event_json === "string");
            const parsed = JSON.parse(row.event_json) as Record<string, unknown>;
            assert(parsed.id === "u-0");
            const afterEvent = {
              ...parsed,
              message: { ...(parsed.message as Record<string, unknown>), content: "Rewritten Q0" },
            };
            rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
              {
                seq: row.seq,
                expectedEventJson: row.event_json,
                event: afterEvent,
              },
            ]);
          }, toDatabaseOptions(resolved));
          await waitForSessionTranscriptProjection(scope);
          expectedInvalidation[1] = freshMessages(scope);
        } else if (index === 1) {
          await appendTranscriptEvent(scope, {
            type: "compaction",
            id: "compaction-2",
            summary: "Second summary",
            firstKeptEntryId: "compaction-2",
            tokensBefore: 2000,
            timestamp,
          });
          await appendTranscriptMessage(scope, {
            eventId: "u-after-c2",
            message: { role: "user", content: "After compaction 2", timestamp: 20 },
          });
          expectedInvalidation[2] = freshMessages(scope);
        } else if (index === 2) {
          const rewound = await mutateSqliteSessionAtMessage(
            {
              agentId: scope.agentId,
              sessionKey: scope.sessionKey,
              storePath: scope.storePath,
              entryId: "u-post-0",
            },
            "rewind",
          );
          expect(rewound.status).toBe("created");
          await appendTranscriptMessage(scope, {
            eventId: "u-alt-branch",
            message: { role: "user", content: "Alt branch message", timestamp: 21 },
          });
          expectedInvalidation[3] = freshMessages(scope);
        } else if (index === 3) {
          const switched = await mutateSqliteSessionAtMessage(
            {
              agentId: scope.agentId,
              sessionKey: scope.sessionKey,
              storePath: scope.storePath,
              entryId: "u-after-c2",
            },
            "switch",
          );
          expect(switched.status).toBe("created");
          expectedInvalidation[4] = freshMessages(scope);
        }
      },
    );
    expect(inv[1]!.dependencyChecks).toBeGreaterThan(0);
    expect(inv[1]!.json).toBe(expectedInvalidation[1]);
    expect(inv[2]!.dependencyChecks).toBeGreaterThan(0);
    expect(inv[2]!.json).toBe(expectedInvalidation[2]);
    expect(inv[3]!.json).toBe(expectedInvalidation[3]);
    expect(inv[4]!.json).toBe(expectedInvalidation[4]);

    // 3. Pending background result before compaction must still NOT be cached.
    const pendingScope = {
      agentId: "main",
      sessionId: "pending-prefix",
      sessionKey: "agent:main:pending-prefix",
      storePath: state.statePath("pending.sqlite"),
    };
    await seedCompacted(pendingScope, "high", true);
    const [pCold, pRepeat] = await readWorker({
      scope: pendingScope,
      requests: [{ mode: "messages" }, { mode: "messages" }],
    });
    expect(pCold!.dependencyChecks).toBeGreaterThan(0);
    expect(pRepeat!.dependencyChecks).toBeGreaterThan(0);
    expect(pRepeat!.json).toBe(freshMessages(pendingScope));

    // 4. Database file replaced by an older backup at the same path.
    const backupScope = {
      agentId: "main",
      sessionId: "backup-session",
      sessionKey: "agent:main:backup-session",
      storePath: state.statePath("backup-target.sqlite"),
    };
    await seedCompacted(backupScope, "low");
    const dbFile = toDatabaseOptions(resolveSqliteTranscriptScope(backupScope)).path;
    assert(typeof dbFile === "string");
    const backupFile = `${dbFile}.bak`;
    await closeOpenClawAgentDatabasesAsync();
    await fs.copyFile(dbFile, backupFile);
    // Warm cache on current DB, then append a new compaction ("high"), then replace file with older backup.
    await appendTranscriptEvent(backupScope, {
      type: "thinking_level_change",
      id: "thinking-new",
      thinkingLevel: "high",
      timestamp,
    });
    await appendTranscriptEvent(backupScope, {
      type: "compaction",
      id: "compaction-new",
      summary: "Newer summary",
      firstKeptEntryId: "compaction-new",
      tokensBefore: 2000,
      timestamp,
    });
    const [beforeRestore, afterRestore] = await readWorker(
      {
        scope: backupScope,
        standalone: true,
        requests: [{ limits }, { limits, closeBefore: true }],
      },
      async (index) => {
        if (index === 0) {
          await closeOpenClawAgentDatabasesAsync();
          await fs.rm(`${dbFile}-wal`, { force: true });
          await fs.rm(`${dbFile}-shm`, { force: true });
          await fs.rename(backupFile, dbFile);
        }
      },
    );
    expect(buildSessionContext(JSON.parse(beforeRestore!.json).events).thinkingLevel).toBe("high");
    expect(afterRestore!.json).toBe(freshModel(backupScope));
    expect(buildSessionContext(JSON.parse(afterRestore!.json).events).thinkingLevel).toBe("low");
  }));
