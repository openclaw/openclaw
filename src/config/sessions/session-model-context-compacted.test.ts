import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  captureSqliteDatabaseAdmissions,
  trackSqliteDatabaseAdmissionWorker,
} from "../../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../../infra/sqlite-worker-operation-admission.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptContextSeed,
  readSessionTranscriptModelContext,
} from "./session-accessor.sqlite-model-context.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import type {
  CompactedContextWorkerInput,
  CompactedContextWorkerResult,
} from "./session-model-context-compacted.test-support.js";
import { MODEL_CONTEXT_PAGE_SIZE } from "./session-model-context-pages.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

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
  const register = `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register();`;
  const worker = new Worker(
    new URL("./session-model-context-compacted.test-support.ts", import.meta.url),
    {
      workerData: { ...input, admissionPort: relay.port },
      transferList: [relay.port],
      execArgv: ["--import", `data:text/javascript,${encodeURIComponent(register)}`],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const exited = once(worker, "exit");
  try {
    const results: CompactedContextWorkerResult = [];
    for (let index = 0; index < input.requests.length; index++) {
      const [result] = await once(worker, "message");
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
  "prior-reset",
  "reset",
  "branch",
  "pending",
  "placed",
  "restart",
  "missing-facts",
  "excluded-prefix",
  "stale",
  "prefix-model",
  ...importedCases,
  "fence",
  "fenced-reset",
  "fenced-branch",
  "fenced-sibling",
  "reset-placed",
  "reset-unknown-keep",
  "reset-identity-gap",
  "reset-side-thinking",
  "fenced-forward-side",
  "fenced-prefix-forward",
  "anchor",
  "no-boundary",
  "forward-thinking-warm",
  "forward-thinking-append",
] as const;
it.each(cases)("preserves exact model bytes for %s and bounds eligible navigation", (kind) =>
  withOpenClawTestState({ label: `compacted-model-${kind}` }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: kind,
      sessionKey: `agent:main:${kind}`,
      storePath: state.statePath("transcript.sqlite"),
    };
    let rewritePrefix = false;
    const forward = kind.startsWith("forward-thinking");
    const imported = importedCases.some((scenario) => scenario === kind);
    let branched = false;
    const seed = () =>
      importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: kind, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: kind });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            const message = (id: string, value: Record<string, unknown>) =>
              add(id, { type: "message", message: value });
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
              if (
                turn === 1 &&
                (kind === "pending" ||
                  kind === "placed" ||
                  kind === "reset-placed" ||
                  rewritePrefix)
              ) {
                message("pending", {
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
              if (turn === 77 && forward) {
                append({
                  type: "message",
                  id: "side-p",
                  parentId: "forward-p",
                  appendMode: "side",
                  timestamp,
                  message: { role: "assistant", content: "Side note", timestamp: 77 },
                });
                message("ordinary-p", { role: "user", content: "Ordinary", timestamp: 77 });
                parentId = "side-p";
              }
              if (turn === 30 && kind === "reset-side-thinking") {
                // A side thinking change names a parent written after it, so the active path
                // visits the later-written change first and raw order disagrees with path order.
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
              if (turn === 77 && kind === "fenced-prefix-forward") {
                // Before the kept line, a side entry names a parent written only after admission:
                // the canonical fenced tree stops there and never reaches the older thinking change.
                append({
                  type: "message",
                  id: "side-p",
                  parentId: "forward-p",
                  appendMode: "side",
                  timestamp,
                  message: { role: "assistant", content: "Side note", timestamp: 77 },
                });
                // An off-path row moves the append parent, so the kept line really hangs off side-p.
                message("ordinary-p", { role: "user", content: "Ordinary", timestamp: 77 });
                parentId = "side-p";
              }
              if (turn === 20 && kind === "prior-reset") {
                add("old-reset", { type: "reset", reason: "new", firstKeptEntryId: "old-reset" });
              }
              if (turn === 40 && kind === "prefix-rewrite") {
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
            if (kind === "fenced-forward-side") {
              // A side entry names a parent written only after admission; the reset hangs off it.
              append({
                type: "message",
                id: "side-s",
                parentId: "forward-f",
                appendMode: "side",
                timestamp,
                message: { role: "assistant", content: "Side note", timestamp: 98 },
              });
              message("ordinary", { role: "user", content: "Ordinary", timestamp: 98 });
              parentId = "side-s";
            }
            if (kind !== "no-boundary") {
              add("boundary", {
                type:
                  forward ||
                  [
                    "reset",
                    "fenced-reset",
                    "fenced-branch",
                    "fenced-sibling",
                    "reset-placed",
                    "reset-unknown-keep",
                    "reset-identity-gap",
                    "reset-side-thinking",
                    "fenced-forward-side",
                    "fenced-prefix-forward",
                  ].includes(kind)
                    ? "reset"
                    : "compaction",
                firstKeptEntryId:
                  kind === "prefix-model"
                    ? "boundary"
                    : kind === "reset-unknown-keep"
                      ? "missing"
                      : "user-78",
                summary: "Earlier conversation",
                reason: "new",
                tokensBefore: 10000,
              });
            }
            if (kind === "placed" || kind === "reset-placed") {
              add("placement", {
                type: "custom",
                customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                data: { afterEntryId: parentId, resultEntryIds: ["pending"] },
              });
            }
            if (kind === "fenced-sibling") {
              // The admitted user attaches beside the newest reply, which stays the fenced leaf.
              const before = parentId;
              message("leaf", { role: "assistant", content: "Newest reply", timestamp: 99 });
              parentId = before;
            }
            if (kind === "fenced-forward-side") {
              message("before-latest", { role: "assistant", content: "Reply", timestamp: 99 });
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
            if (kind === "fenced-forward-side") {
              // Written after the admitted user, yet an ancestor of the kept window.
              append({
                type: "message",
                id: "forward-f",
                parentId: "assistant-78",
                appendMode: "side",
                timestamp,
                message: { role: "assistant", content: "Forward parent", timestamp: 101 },
              });
            }
            if (kind === "fenced-prefix-forward") {
              append({
                type: "message",
                id: "forward-p",
                parentId: "result-77",
                appendMode: "side",
                timestamp,
                message: { role: "assistant", content: "Forward parent", timestamp: 101 },
              });
            }
            if (kind === "fence" || kind === "fenced-reset") {
              // The running turn appends after its admitted entry; fenced reads exclude it.
              message("reply", { role: "assistant", content: "Working", timestamp: 101 });
            }
            if (branched) {
              // A branch after admission moves the current path off the admitted entry.
              append({
                type: "message",
                id: "branched",
                parentId: "boundary",
                timestamp,
                message: { role: "user", content: "Branched", timestamp: 102 },
              });
            }
          },
        },
      ]);
    await seed();
    if (kind === "reset-identity-gap") {
      // An older row without an identity, behind which the inherited thinking change sits.
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          db.prepare(
            "DELETE FROM transcript_event_identities WHERE session_id=? AND event_id='assistant-10'",
          ).run(kind);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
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
    if (kind === "fenced-branch") {
      branched = true;
      await seed();
      // The branch, not a moved admitted row, must be what the fenced read rejects.
      const latest = runOpenClawAgentWriteTransaction(
        ({ db }) =>
          db
            .prepare(
              "SELECT seq FROM transcript_event_identities WHERE session_id=? AND event_id=?",
            )
            .get(kind, "latest") as { seq: number } | undefined,
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
      expect(latest?.seq).toBe(anchor!.rawSeq);
    }
    const admission =
      fenced && anchor
        ? { ...anchor, role: "user" as const, logicalTurnId: "synthetic-turn" }
        : undefined;
    const omits = forward ? [false, false] : [false, true];
    const requests: CompactedContextWorkerInput["requests"] = omits.map((omit) => ({
      limits: {
        maxBytes: omit ? 24_000 : 100_000,
        maxEvents: 100,
        toolResultOverflow: omit ? "omit" : undefined,
      },
      through: kind === "anchor" ? anchor : undefined,
      admission,
    }));
    if (kind === "placed" || kind === "prefix-model" || imported) {
      requests.push({ mode: "messages" });
    }
    if (imported) {
      requests.push({
        mode: "seed",
        seed: { maxBytes: 65536, tokenBudget: 8000, beforeAdmittedUser: false },
      });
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
    const fresh = (extra: number) => {
      const limits = requests[0]!.limits!;
      const reference = readSessionTranscriptModelContext(scope, undefined, {
        ...limits,
        maxEvents: 1000 + extra,
      });
      expect(reference.events.length).toBeLessThan(limits.maxEvents);
      return reference;
    };
    const cold = forward ? fresh(0) : undefined;
    const expected = cold ? [cold, cold] : requests.map(read);
    if (kind === "anchor") {
      const request = requests[0]!;
      requests.push(request, { ...request, through: undefined });
    }
    const actual = await readWorker({ scope, requests }, async (index) => {
      if (kind === "forward-thinking-append" && index === 0) {
        await appendStep("Reply");
        expected[1] = fresh(1);
      }
      if (kind === "prefix-rewrite" && index === 0) {
        rewritePrefix = true;
        await seed();
        expected[1] = read(requests[1]!);
      }
      if (kind === "anchor" && index === 1) {
        await appendTranscriptMessage(scope, {
          eventId: "after-anchor",
          message: { role: "user", content: "Next turn", timestamp: 101 },
        });
        expected.push(...requests.slice(index + 1).map(read));
      }
    });
    expect(actual.map((result) => result.json)).toEqual(
      expected.map((context) => JSON.stringify(context)),
    );
    if (kind === "placed") {
      expect(actual[2]!.navigationRows).toBeLessThan(20);
    }
    if (kind === "forward-thinking-warm") {
      expect(actual[1]!.navigationRows).toBe(0);
    }
    if (kind === "forward-thinking-append") {
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
      expect(actual[1]!.navigationRows).toBeLessThanOrEqual(2);
    }
    if (kind === "compaction" || kind === "prefix-rewrite") {
      expect(actual[0]!.temporaryActiveGroupSorts).toBe(0);
    }
    if (
      [
        "fence",
        "fenced-branch",
        "fenced-forward-side",
        "fenced-prefix-forward",
        "reset-identity-gap",
      ].includes(kind)
    ) {
      expect(actual[0]!.navigationRows).toBeGreaterThan(200);
    }
    if (kind === "prefix-rewrite") {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
    }
    if (
      [
        "compaction",
        "anchor",
        "branch",
        "prior-reset",
        "pending",
        "placed",
        "restart",
        "missing-facts",
        "excluded-prefix",
        "reset",
        "fenced-reset",
        "reset-side-thinking",
      ].includes(kind)
    ) {
      // The cold read follows the window after the boundary, not the 240+ row prefix.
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
      const [actual] = await readWorker({ scope, requests: [request] });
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
    expect(cold!.rows).toBeGreaterThan(80);
    expect(otherCold!.rows).toBeGreaterThan(80);
    expect(otherWarm!.rows).toBeLessThan(30);
    expect(updated!.rows).toBeGreaterThan(80);
    expect(unbounded!.navigationRows).toBeGreaterThan(150);
    expect(messages!.navigationRows).toBeLessThan(20);
    expect(seed!.navigationRows).toBeLessThan(20);
    expect(messages!.rows).toBeLessThan(30);
    expect(seed!.rows).toBeLessThan(30);
    expect(seed!.admittedKeyQueries).toBeGreaterThan(0);
    expect(seed!.unboundedAdmittedKeyQueries).toBe(0);
  }));

it("reads a reset window without yielded rows growing with older history", () =>
  withOpenClawTestState({ label: "reset-window-flat" }, async (state) => {
    const work: number[][] = [];
    for (const oldTurns of [80, 800]) {
      const scope = {
        agentId: "main",
        sessionId: `reset-${oldTurns}`,
        sessionKey: `agent:main:reset-${oldTurns}`,
        storePath: state.statePath("reset.sqlite"),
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
            add("thinking", { type: "thinking_level_change", thinkingLevel: "high" });
            const turn = (id: string, index: number) => {
              add(`user-${id}`, {
                type: "message",
                message: { role: "user", content: `Question ${index}`, timestamp: index },
              });
              add(`assistant-${id}`, {
                type: "message",
                message: {
                  role: "assistant",
                  provider: "openai",
                  model: "synthetic",
                  content: [{ type: "text", text: `Answer ${index}` }],
                  timestamp: index,
                },
              });
            };
            for (let index = 0; index < oldTurns; index++) {
              turn(`old-${index}`, index);
            }
            // A daily reset keeps the previous turn's user/assistant lines.
            add("reset", {
              type: "reset",
              reason: "daily",
              firstKeptEntryId: `user-old-${oldTurns - 1}`,
            });
            for (let index = 0; index < 3; index++) {
              turn(`new-${index}`, oldTurns + index);
            }
            add("latest", {
              type: "message",
              message: { role: "user", content: "Continue", timestamp: oldTurns + 3 },
            });
          },
        },
      ]);
      const anchor = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: "latest" });
      assert(anchor);
      const limits = { maxBytes: 100_000, maxEvents: 100 };
      const requests: CompactedContextWorkerInput["requests"] = [
        { limits },
        { limits, admission: { ...anchor, role: "user", logicalTurnId: "synthetic-turn" } },
      ];
      const actual = await readWorker({ scope, requests });
      expect(actual.map((result) => result.json)).toEqual(
        requests.map((request) =>
          JSON.stringify(
            runWithSessionTranscriptReadFence(request.admission, () =>
              readSessionTranscriptModelContext(scope, undefined, request.limits),
            ),
          ),
        ),
      );
      work.push(actual.map((result) => result.rows));
    }
    // Ten times the older history must not add a single yielded row to either read; the
    // index-only coverage query yields one row, so its index work is measured separately.
    expect(work[1]).toEqual(work[0]);
  }));

const anchoredCases = ["cache-ttl", "cache-ttl-reset", "next-turn", "boundary-after"] as const;
it.each(anchoredCases)(
  "bounds a completed-turn anchor behind the leaf for %s with canonical bytes",
  (kind) =>
    withOpenClawTestState({ label: `anchored-model-${kind}` }, async (state) => {
      const scope = {
        agentId: "main",
        sessionId: kind,
        sessionKey: `agent:main:${kind}`,
        storePath: state.statePath("anchored.sqlite"),
      };
      await importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: kind, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: kind });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            const message = (id: string, value: Record<string, unknown>) =>
              add(id, { type: "message", message: value });
            const reply = (id: string, turn: number) =>
              message(id, {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                stopReason: "stop",
                content: [{ type: "text", text: `Answer ${turn} `.repeat(64) }],
                timestamp: turn,
              });
            // Every completed turn ends with the prompt-cache bookkeeping row the runner writes.
            const cacheTtl = (turn: number) =>
              add(`cache-ttl-${turn}`, {
                type: "custom",
                customType: "openclaw.cache-ttl",
                data: { timestamp: turn },
              });
            add("thinking", {
              type: "thinking_level_change",
              thinkingLevel: "high",
            });
            for (let turn = 0; turn < 80; turn++) {
              message(`user-${turn}`, {
                role: "user",
                content: `Question ${turn}`,
                timestamp: turn,
              });
              reply(`assistant-${turn}`, turn);
              cacheTtl(turn);
            }
            add("boundary", {
              type: kind === "cache-ttl-reset" ? "reset" : "compaction",
              firstKeptEntryId: "user-78",
              summary: "Earlier conversation",
              reason: "new",
              tokensBefore: 10000,
            });
            message("latest", {
              role: "user",
              content: "Continue",
              timestamp: 100,
            });
            reply("reply", 100);
            cacheTtl(100);
            if (kind === "next-turn") {
              message("next", {
                role: "user",
                content: "Next",
                timestamp: 102,
              });
              reply("next-reply", 102);
              cacheTtl(102);
            }
            if (kind === "boundary-after") {
              add("later-boundary", {
                type: "compaction",
                firstKeptEntryId: "latest",
                summary: "Later summary",
                tokensBefore: 10000,
              });
            }
          },
        },
      ]);
      const anchor = await readActiveTranscriptEntryAnchorAsync({
        ...scope,
        entryId: "reply",
      });
      assert(anchor);
      const requests: CompactedContextWorkerInput["requests"] = [false, true].map((omit) => ({
        limits: {
          maxBytes: omit ? 24_000 : 100_000,
          maxEvents: 100,
          toolResultOverflow: omit ? "omit" : undefined,
        },
        through: anchor,
      }));
      // The synchronous caller keeps the canonical full-tree read.
      const expected = requests.map((request) =>
        JSON.stringify(readSessionTranscriptModelContext(scope, request.through, request.limits)),
      );
      const actual = await readWorker({ scope, requests });
      expect(actual.map((result) => result.json)).toEqual(expected);
      const events = (JSON.parse(actual[0]!.json) as { events: Array<{ id: string }> }).events;
      expect(events.at(-1)?.id).toBe("reply");
      if (kind === "boundary-after") {
        // Rows the anchored context cannot certify keep the full tree's branch selection.
        expect(actual[0]!.navigationRows).toBeGreaterThan(200);
      } else {
        // The cold read follows the window after the boundary, not the 240+ row prefix.
        expect(actual[0]!.navigationRows).toBeLessThan(20);
        expect(actual[0]!.rows).toBeLessThan(60);
      }
    }),
);
