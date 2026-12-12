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
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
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
  exited.catch(() => {});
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
  "fence",
  "fenced-reset",
  "fenced-branch",
  "fenced-sibling",
  "reset-placed",
  "reset-malformed-prefix",
  "reset-malformed-window",
  "reset-unknown-keep",
  "reset-opaque-active",
  "reset-opaque-message",
  "reset-opaque-timestamp",
  "reset-identity-gap",
  "reset-side-thinking",
  "fenced-forward-side",
  "fenced-prefix-forward",
  "fenced-reset-leaf-forward",
  "fenced-reset-side-replay",
  "fenced-reset-opaque-parent",
  "compaction-order",
  "anchor",
  "no-boundary",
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
                // Long sessions accumulate excluded rows and settled placements before compaction.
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
              if (
                turn === 77 &&
                (kind === "fenced-prefix-forward" || kind === "fenced-reset-leaf-forward")
              ) {
                append({
                  type: "message",
                  id: "side-p",
                  parentId: kind === "fenced-reset-leaf-forward" ? "leaf-p" : "forward-p",
                  appendMode: "side",
                  timestamp,
                  message: { role: "assistant", content: "Side note", timestamp: 77 },
                });
                message("ordinary-p", { role: "user", content: "Ordinary", timestamp: 77 });
                parentId = "side-p";
              }
              if (
                turn === (kind === "reset-malformed-prefix" ? 40 : 78) &&
                kind.startsWith("reset-malformed")
              ) {
                add("malformed", {
                  type: "custom",
                  customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                  data: { afterEntryId: null, resultEntryIds: [] },
                });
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
            if (kind === "compaction-order") {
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
            } else if (kind.startsWith("reset-opaque-")) {
              message("kept", { role: "user", content: "Kept", timestamp: 98 });
              append(
                kind === "reset-opaque-timestamp"
                  ? {
                      type: "message",
                      id: "opaque-o",
                      parentId: "kept",
                      timestamp: 98,
                      message: { role: "user", content: "Opaque", timestamp: 98 },
                    }
                  : kind === "reset-opaque-message"
                    ? {
                        type: "message",
                        id: "opaque-o",
                        parentId: "kept",
                        timestamp,
                        message: { role: "mystery", content: "Opaque", timestamp: 98 },
                      }
                    : { type: "opaque-synthetic", id: "opaque-o", parentId: "kept", timestamp },
              );
              append({
                type: "message",
                id: "side-s",
                parentId: "opaque-o",
                appendMode: "side",
                timestamp,
                message: {
                  role: "assistant",
                  provider: "openai",
                  model: "synthetic",
                  content: "Side reply",
                  timestamp: 98,
                },
              });
              message("sibling", { role: "user", content: "Sibling", timestamp: 98 });
              parentId = "side-s";
              add("boundary", { type: "reset", reason: "new", firstKeptEntryId: "opaque-o" });
            } else if (kind !== "no-boundary") {
              add("boundary", {
                type:
                  kind.startsWith("reset") || kind.startsWith("fenced-") ? "reset" : "compaction",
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
              const before = parentId;
              message("leaf", { role: "assistant", content: "Newest reply", timestamp: 99 });
              parentId = before;
            }
            if (kind === "fenced-forward-side") {
              message("before-latest", { role: "assistant", content: "Reply", timestamp: 99 });
            }
            if (kind === "fenced-reset-side-replay" || kind === "fenced-reset-opaque-parent") {
              message("m-reply", {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: "Ordinary reply",
                timestamp: 99,
              });
              const side = (id: string, parent: string, value: Record<string, unknown>) =>
                append({
                  type: "message",
                  id,
                  parentId: parent,
                  appendMode: "side",
                  timestamp,
                  message: value,
                });
              if (kind === "fenced-reset-opaque-parent") {
                append({ type: "opaque-synthetic", id: "side-s", parentId: "m-reply", timestamp });
              } else {
                side("side-s", "m-reply", {
                  role: "assistant",
                  provider: "openai",
                  model: "synthetic",
                  content: "Side reply",
                  timestamp: 99,
                });
              }
              side("latest", "side-s", { role: "user", content: "Continue", timestamp: 100 });
              side("side-q", "m-reply", { role: "user", content: "Other side", timestamp: 100 });
              append({
                type: "message",
                id: "after-latest",
                parentId: "latest",
                timestamp,
                message: { role: "assistant", content: "Working", timestamp: 101 },
              });
            } else {
              message("latest", { role: "user", content: "Continue", timestamp: 100 });
            }
            if (kind === "fenced-forward-side") {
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
            if (kind === "fenced-reset-leaf-forward") {
              append({
                type: "leaf",
                id: "leaf-p",
                parentId: "result-77",
                targetId: "latest",
                appendParentId: "missing-append",
                timestamp,
              });
            }
            if (
              kind === "fence" ||
              kind === "fenced-reset" ||
              kind === "fenced-reset-leaf-forward"
            ) {
              message("reply", { role: "assistant", content: "Working", timestamp: 101 });
            }
            if (branched) {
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
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          db.prepare(
            "DELETE FROM transcript_event_identities WHERE session_id=? AND event_id='assistant-10'",
          ).run(kind);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
    }
    if (kind.startsWith("reset-opaque-")) {
      const active = runOpenClawAgentWriteTransaction(
        ({ db }) =>
          db
            .prepare(
              `SELECT a.active_position AS position FROM transcript_event_identities i
               JOIN session_transcript_active_events a ON a.session_id = i.session_id AND a.event_seq = i.seq
               WHERE i.session_id = ? AND i.event_id = 'opaque-o'`,
            )
            .get(kind) as { position: number } | undefined,
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
      expect(active?.position).toBeTypeOf("number");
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
    const requests: CompactedContextWorkerInput["requests"] = [false, true].map((omit) => ({
      limits: {
        maxBytes: omit ? 24_000 : 100_000,
        maxEvents: 100,
        toolResultOverflow: omit ? "omit" : undefined,
      },
      through: kind === "anchor" ? anchor : undefined,
      admission,
    }));
    // The supported synchronous caller retains the original full-navigation implementation.
    const read = (request: CompactedContextWorkerInput["requests"][number]) =>
      JSON.stringify(
        runWithSessionTranscriptReadFence(request.admission, () =>
          readSessionTranscriptModelContext(scope, request.through, request.limits),
        ),
      );
    if (kind.startsWith("reset-malformed")) {
      const invalid = /marker: resultEntryIds is not a non-empty list of ids \(entry malformed\)/;
      expect(() => read(requests[0]!)).toThrow(invalid);
      const worker = readWorker({ scope, requests: [requests[0]!] });
      if (kind === "reset-malformed-window") {
        await expect(worker).rejects.toThrow(invalid);
        return;
      }
      const [result] = await worker;
      expect(result!.navigationRows).toBeLessThan(20);
      const { events } = JSON.parse(result!.json) as { events: Array<{ id: string }> };
      expect(events.slice(1).map((event) => event.id)).toEqual(
        ["thinking", "user-78", "assistant-78", "result-78", "user-79", "assistant-79"].concat([
          "result-79",
          "boundary",
          "latest",
        ]),
      );
      return;
    }
    const expected = requests.map(read);
    const actual = await readWorker({ scope, requests }, async (index) => {
      if (kind === "prefix-rewrite" && index === 0) {
        rewritePrefix = true;
        await seed();
        expected[1] = read(requests[1]!);
      }
    });
    expect(actual.map((result) => result.json)).toEqual(expected);
    if (
      [
        "fence",
        "fenced-branch",
        "fenced-forward-side",
        "fenced-prefix-forward",
        "fenced-reset-leaf-forward",
        "fenced-reset-side-replay",
        "fenced-reset-opaque-parent",
        "compaction-order",
        "reset-identity-gap",
        "reset-opaque-active",
        "reset-opaque-message",
        "reset-opaque-timestamp",
      ].includes(kind)
    ) {
      expect(actual[0]!.navigationRows).toBeGreaterThan(200);
    }
    if (kind === "compaction" || kind === "prefix-rewrite") {
      expect(actual[0]!.temporaryActiveGroupSorts).toBe(0);
    }
    if (kind === "prefix-rewrite") {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
    }
    if (
      [
        "compaction",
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
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[0]!.rows).toBeLessThan(60);
      expect(actual[1]!.navigationRows).toBe(0);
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
    expect(work[1]).toEqual(work[0]);
  }));
